'use strict';

const { EventEmitter } = require('node:events');

/**
 * Twitch chat, read-only, over Twitch's IRC WebSocket with an anonymous
 * ("justinfan") login. That needs no account or token, and it carries chat
 * messages plus subs, resubs, gifted subs, bits and raids. (Follows are not
 * sent over chat; they need an authenticated EventSub connection.)
 */

const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';
const EMOTE_CDN = 'https://static-cdn.jtvnw.net/emoticons/v2';

const JOIN_TIMEOUT_MS = 15_000;
const PING_AFTER_IDLE_MS = 60_000; // Twitch also pings us about every 5 minutes
const DEAD_AFTER_IDLE_MS = 100_000;
const MAX_BACKOFF_MS = 30_000;

// ---- channel names -------------------------------------------------------------

/** Accepts "name", "@name", "#name" or a twitch.tv link; returns the lower-case login. */
function parseChannel(input) {
  let s = String(input || '').trim();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/([^/?#\s]+)/i);
  if (m) s = m[1];
  s = s.replace(/^[@#]/, '').toLowerCase();
  if (!/^[a-z0-9_]{1,25}$/.test(s)) throw new Error('Enter a Twitch channel name, for example "yourname" or twitch.tv/yourname');
  return s;
}

// ---- IRC parsing -----------------------------------------------------------------

/** IRCv3 tag value unescaping. */
function unescapeTag(v) {
  return v.replace(/\\(.?)/g, (_, c) => {
    switch (c) {
      case 's':
        return ' ';
      case ':':
        return ';';
      case 'r':
        return '\r';
      case 'n':
        return '\n';
      default:
        return c; // "\\" -> "\", unknown "\x" -> "x", trailing "\" -> ""
    }
  });
}

/** Parses one IRC line into { tags, prefix, nick, command, params }. The trailing parameter is the last param. */
function parseIrc(line) {
  const msg = { tags: {}, prefix: '', nick: '', command: '', params: [] };
  let i = 0;
  const next = () => {
    const sp = line.indexOf(' ', i);
    const word = sp === -1 ? line.slice(i) : line.slice(i, sp);
    i = sp === -1 ? line.length : sp + 1;
    while (line[i] === ' ') i++;
    return word;
  };
  if (line[0] === '@') {
    for (const kv of next().slice(1).split(';')) {
      if (!kv) continue;
      const eq = kv.indexOf('=');
      if (eq === -1) msg.tags[kv] = '';
      else msg.tags[kv.slice(0, eq)] = unescapeTag(kv.slice(eq + 1));
    }
  }
  if (line[i] === ':') {
    msg.prefix = next().slice(1);
    const bang = msg.prefix.indexOf('!');
    msg.nick = bang === -1 ? '' : msg.prefix.slice(0, bang);
  }
  msg.command = next();
  while (i < line.length) {
    if (line[i] === ':') {
      msg.params.push(line.slice(i + 1));
      break;
    }
    msg.params.push(next());
  }
  return msg;
}

// ---- normalisation ---------------------------------------------------------------

function tierName(plan) {
  if (plan === 'Prime') return 'Prime';
  if (plan === '2000') return 'Tier 2';
  if (plan === '3000') return 'Tier 3';
  return 'Tier 1';
}

function plural(n, word) {
  return `${n} ${word}${Number(n) === 1 ? '' : 's'}`;
}

function badgesOf(tags) {
  return (tags.badges || '')
    .split(',')
    .map((b) => b.split('/')[0])
    .filter(Boolean);
}

function userOf(msg) {
  const t = msg.tags;
  const login = t.login || msg.nick || '';
  return {
    id: t['user-id'] || '',
    login,
    name: t['display-name'] || login,
    color: /^#[0-9a-f]{6}$/i.test(t.color || '') ? t.color : '',
    badges: badgesOf(t),
  };
}

/** Splits text into text and emote parts using the emotes tag ("id:0-4,6-10/id2:12-15", positions in code points). */
function messageParts(text, emotesTag) {
  if (!text) return [];
  const chars = Array.from(text);
  const ranges = [];
  for (const group of (emotesTag || '').split('/')) {
    const colon = group.indexOf(':');
    if (colon === -1) continue;
    const id = group.slice(0, colon);
    if (!/^[\w-]+$/.test(id)) continue;
    for (const pos of group.slice(colon + 1).split(',')) {
      const [a, b] = pos.split('-').map(Number);
      if (Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b >= a && b < chars.length) ranges.push({ a, b, id });
    }
  }
  ranges.sort((x, y) => x.a - y.a);
  const parts = [];
  let cur = 0;
  for (const r of ranges) {
    if (r.a < cur) continue;
    if (r.a > cur) parts.push({ text: chars.slice(cur, r.a).join('') });
    parts.push({
      emote: chars.slice(r.a, r.b + 1).join(''),
      url: `${EMOTE_CDN}/${r.id}/default/dark/1.0`,
      url2x: `${EMOTE_CDN}/${r.id}/default/dark/2.0`,
    });
    cur = r.b + 1;
  }
  if (cur < chars.length) parts.push({ text: chars.slice(cur).join('') });
  return parts;
}

const ANON_GIFTERS = new Set(['ananonymousgifter', 'anonymous']);

/**
 * Turns parsed IRC messages into chat events. Stateful only to merge gift bombs:
 * "X gifted 10 subs" arrives as one submysterygift notice followed by ten
 * subgift notices, and only the first should become an alert.
 */
class TwitchNormalizer {
  constructor() {
    this.giftBombs = new Map(); // community-gift-id -> expiry
  }

  /** @returns {object[]} zero or more events */
  toEvents(msg) {
    switch (msg.command) {
      case 'PRIVMSG':
        return this.privmsg(msg);
      case 'USERNOTICE':
        return this.usernotice(msg);
      case 'CLEARMSG':
        return msg.tags['target-msg-id'] ? [{ kind: 'delete', msgId: msg.tags['target-msg-id'] }] : [];
      case 'CLEARCHAT':
        return msg.params[1]
          ? [{ kind: 'clear', userId: msg.tags['target-user-id'] || '', login: msg.params[1] }]
          : [
              { kind: 'clear', userId: '' },
              { kind: 'notice', time: Number(msg.tags['tmi-sent-ts']) || Date.now(), text: 'A moderator cleared the chat' },
            ];
      default:
        return [];
    }
  }

  privmsg(msg) {
    const t = msg.tags;
    let text = msg.params[1] || '';
    let action = false;
    if (text.startsWith('\x01ACTION ') && text.endsWith('\x01')) {
      text = text.slice(8, -1);
      action = true;
    }
    const user = userOf(msg);
    const parts = messageParts(text, t.emotes);
    const time = Number(t['tmi-sent-ts']) || Date.now();
    const chat = { kind: 'chat', msgId: t.id || '', time, user, parts, action };
    if (t['first-msg'] === '1') chat.first = true;
    if (t['msg-id'] === 'highlighted-message') chat.highlighted = true;
    if (t['reply-parent-display-name'] && t['reply-parent-msg-body']) {
      chat.reply = { name: t['reply-parent-display-name'], text: t['reply-parent-msg-body'] };
    }
    const bits = Number(t.bits) || 0;
    if (bits > 0) chat.bits = bits;
    const out = [chat];
    if (bits > 0) {
      out.push({ kind: 'alert', time, user, parts, alert: { type: 'bits', name: user.name, text: `cheered ${plural(bits, 'bit')}`, amount: String(bits) } });
    }
    return out;
  }

  usernotice(msg) {
    const t = msg.tags;
    const user = userOf(msg);
    const time = Number(t['tmi-sent-ts']) || Date.now();
    const parts = messageParts(msg.params[1] || '', t.emotes);
    const alert = (type, name, text, amount) => [{ kind: 'alert', time, user, parts, alert: { type, name, text, amount: amount || '' } }];
    const p = (k) => t[`msg-param-${k}`] || '';
    const gifter = ANON_GIFTERS.has(user.login.toLowerCase()) ? 'An anonymous gifter' : user.name;
    this.expireGiftBombs(time);

    switch (t['msg-id']) {
      case 'sub':
        return alert('sub', user.name, p('sub-plan') === 'Prime' ? 'subscribed with Prime' : `subscribed at ${tierName(p('sub-plan'))}`);
      case 'resub': {
        const months = Number(p('cumulative-months')) || 0;
        const how = p('sub-plan') === 'Prime' ? 'with Prime' : `at ${tierName(p('sub-plan'))}`;
        return alert('resub', user.name, `resubscribed ${how}`, months ? `${months} mo` : '');
      }
      case 'subgift': {
        const bomb = p('community-gift-id');
        if (bomb && this.giftBombs.has(bomb)) return []; // part of a gift bomb already announced
        const to = p('recipient-display-name') || p('recipient-user-name') || 'someone';
        return alert('giftsub', gifter, `gifted a ${tierName(p('sub-plan'))} sub to ${to}`);
      }
      case 'submysterygift': {
        const count = Number(p('mass-gift-count')) || 1;
        const bomb = p('community-gift-id');
        if (bomb) this.giftBombs.set(bomb, time + 10 * 60_000);
        return alert('giftsub', gifter, `gifted ${plural(count, `${tierName(p('sub-plan'))} sub`)} to the community`, `×${count}`);
      }
      case 'giftpaidupgrade':
      case 'anongiftpaidupgrade':
        return alert('sub', user.name, 'is continuing the gift sub they got');
      case 'primepaidupgrade':
        return alert('sub', user.name, `upgraded from Prime to ${tierName(p('sub-plan'))}`);
      case 'raid': {
        const viewers = Number(p('viewerCount')) || 0;
        return alert('raid', p('displayName') || p('login') || user.name, `is raiding with ${plural(viewers, 'viewer')}`, String(viewers));
      }
      case 'bitsbadgetier':
        return alert('bits', user.name, `unlocked the ${p('threshold')} bits badge`);
      case 'viewermilestone':
        if (p('category') === 'watch-streak') return alert('milestone', user.name, `is on a ${p('value')}-stream watch streak`);
        return [];
      case 'announcement':
        return [{ kind: 'chat', msgId: t.id || '', time, user, parts, action: false, announcement: true }];
      case 'sharedchatnotice':
        return []; // an event in another channel of a shared chat session
      default:
        return t['system-msg'] ? [{ kind: 'notice', time, text: t['system-msg'] }] : [];
    }
  }

  expireGiftBombs(now) {
    for (const [id, until] of this.giftBombs) if (until < now) this.giftBombs.delete(id);
  }
}

// ---- connection --------------------------------------------------------------------

/**
 * One Twitch channel. Emits:
 *   'event'  (chat event without id/source fields; the ChatManager adds those)
 *   'status' ({ state: 'connecting'|'connected'|'reconnecting'|'error', error, retryAt })
 */
class TwitchChat extends EventEmitter {
  /**
   * @param {{ channel: string }} source
   * @param {{ WebSocketImpl?: typeof WebSocket, url?: string }} [opts]
   */
  constructor(source, opts = {}) {
    super();
    this.channel = parseChannel(source.channel);
    this.WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket;
    this.url = opts.url || IRC_URL;
    this.normalizer = new TwitchNormalizer();
    this.ws = null;
    this.stopped = true;
    this.attempt = 0;
    this.lastRx = 0;
    this.pingSent = false;
    this.joined = false;
    this.retryTimer = null;
    this.joinTimer = null;
    this.aliveTimer = null;
    this.status = { state: 'connecting', error: '', retryAt: 0 };
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.aliveTimer = setInterval(() => this.checkAlive(), 10_000);
    this.aliveTimer.unref?.();
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.aliveTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.joinTimer);
    this.closeSocket();
  }

  setStatus(state, error = '', retryAt = 0) {
    this.status = { state, error, retryAt };
    this.emit('status', this.status);
  }

  connect() {
    if (this.stopped) return;
    this.joined = false;
    this.pingSent = false;
    this.lastRx = Date.now();
    this.setStatus(this.attempt ? 'reconnecting' : 'connecting', this.status.error);
    let ws;
    try {
      ws = new this.WebSocketImpl(this.url);
    } catch (err) {
      this.fail(`Can't open Twitch chat: ${err.message}`);
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send('PASS SCHMOOPIIE'); // ignored for anonymous logins
      ws.send(`NICK justinfan${10000 + Math.floor(Math.random() * 89999)}`);
      ws.send(`JOIN #${this.channel}`);
      // Twitch stays silent for channels that don't exist, so a missing confirmation usually means a wrong name.
      this.joinTimer = setTimeout(() => this.fail(`Twitch didn't confirm the channel "${this.channel}". Check the name: it may not exist or may be suspended.`), JOIN_TIMEOUT_MS);
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.lastRx = Date.now();
      this.pingSent = false;
      for (const line of String(e.data).split('\r\n')) if (line) this.onLine(line);
    };
    ws.onerror = () => {}; // followed by close
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.fail(this.joined ? 'Disconnected from Twitch chat' : 'Could not connect to Twitch chat');
    };
  }

  onLine(line) {
    let msg;
    try {
      msg = parseIrc(line);
    } catch {
      return;
    }
    switch (msg.command) {
      case 'PING':
        this.send(`PONG :${msg.params[0] || 'tmi.twitch.tv'}`);
        return;
      case 'RECONNECT':
        this.fail('Twitch asked to reconnect', { immediate: true });
        return;
      case 'ROOMSTATE':
      case '366':
        if (!this.joined) {
          this.joined = true;
          clearTimeout(this.joinTimer);
          this.attempt = 0;
          this.setStatus('connected');
        }
        // The channel's Twitch user id, used to load its 7TV emotes.
        if (msg.tags['room-id'] && msg.tags['room-id'] !== this.roomId) {
          this.roomId = msg.tags['room-id'];
          this.emit('channel', { id: this.roomId });
        }
        return;
      case 'NOTICE':
        if (/suspended|does not exist|banned/i.test(msg.params[1] || '') || /channel_suspended/.test(msg.tags['msg-id'] || '')) {
          this.fail(msg.params[1] || 'Twitch refused to join this channel', { fatal: true });
        }
        return;
      default:
        break;
    }
    let events;
    try {
      events = this.normalizer.toEvents(msg);
    } catch {
      return;
    }
    for (const ev of events) this.emit('event', ev);
  }

  checkAlive() {
    if (this.stopped || !this.ws) return;
    const idle = Date.now() - this.lastRx;
    if (idle > DEAD_AFTER_IDLE_MS) this.fail('Twitch chat stopped responding');
    else if (idle > PING_AFTER_IDLE_MS && !this.pingSent) {
      this.pingSent = true;
      this.send('PING :keepalive');
    }
  }

  send(line) {
    try {
      if (this.ws && this.ws.readyState === 1) this.ws.send(line);
    } catch {
      // the close handler deals with it
    }
  }

  closeSocket() {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }

  /** Drops the connection and schedules the next attempt (unless fatal or stopped). */
  fail(error, { immediate = false, fatal = false } = {}) {
    clearTimeout(this.joinTimer);
    clearTimeout(this.retryTimer);
    this.closeSocket();
    if (this.stopped) return;
    if (fatal) {
      this.setStatus('error', error);
      return;
    }
    const base = immediate ? 500 : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.attempt);
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this.attempt++;
    this.setStatus('reconnecting', error, Date.now() + delay);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }
}

module.exports = { TwitchChat, TwitchNormalizer, parseIrc, unescapeTag, messageParts, parseChannel, IRC_URL };
