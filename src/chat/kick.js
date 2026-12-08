'use strict';

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');

/**
 * Kick chat, read-only, over the realtime socket that kick.com's own web player
 * uses (a Centrifugo server). A guest token from web.kick.com is enough, so no
 * Kick account is needed. Carries chat, deletions, bans, subs, gifted subs,
 * hosts, Kicks and channel reward redemptions. Follows are not sent to guests.
 *
 * Kick's channel API sits behind bot protection, so the app doesn't look up
 * channel ids itself: the user opens kick.com/api/v2/channels/<name> in their
 * own browser and pastes the result (see parseChannelInfo).
 */

const REALTIME_API = 'https://web.kick.com/api/v1/realtime';
const EMOTE_CDN = 'https://files.kick.com/emotes';

const CONNECT_TIMEOUT_MS = 15_000;
const DEAD_AFTER_IDLE_MS = 70_000; // the server pings every 25 s
const REFRESH_BEFORE_EXPIRY_S = 120;
const MAX_BACKOFF_MS = 30_000;
const DEDUPE_MS = 60_000;

// ---- channel names and ids -------------------------------------------------------

/** Accepts "name", "@name" or a kick.com link; returns the lower-case channel slug. */
function parseChannel(input) {
  let s = String(input || '').trim();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?kick\.com\/([^/?#\s]+)/i);
  if (m) s = m[1];
  s = s.replace(/^@/, '').toLowerCase();
  if (!/^[a-z0-9_-]{1,40}$/.test(s)) throw new Error('Enter a Kick channel name, for example "yourname" or kick.com/yourname');
  return s;
}

function channelInfoUrl(channel) {
  return `https://kick.com/api/v2/channels/${encodeURIComponent(channel)}`;
}

const digits = (v) => (/^\d{1,20}$/.test(String(v ?? '')) ? String(v) : '');

/**
 * Reads the ids out of what the user copied from kick.com/api/v2/channels/<name>:
 * the JSON itself, a fragment of it, or just the chatroom id.
 * @returns {{ chatroomId: string, channelId: string, userId: string, slug: string }}
 */
function parseChannelInfo(text) {
  const s = String(text || '').trim();
  if (/^\d{1,20}$/.test(s)) return { chatroomId: s, channelId: '', userId: '', slug: '' };
  if (/request blocked|security policy|just a moment|access denied/i.test(s) && !/"chatroom"/.test(s)) {
    throw new Error('Kick showed a security check instead of the channel info. Open the link in your normal browser (where you are signed in to Kick), wait for the text page, then copy it.');
  }
  let obj = null;
  try {
    obj = JSON.parse(s);
  } catch {
    obj = null;
  }
  if (obj && typeof obj === 'object' && obj.chatroom && digits(obj.chatroom.id)) {
    return {
      chatroomId: digits(obj.chatroom.id),
      channelId: digits(obj.id) || digits(obj.chatroom.channel_id),
      userId: digits(obj.user_id) || digits(obj.user && obj.user.id),
      slug: typeof obj.slug === 'string' ? obj.slug : '',
    };
  }
  // A partial copy: pick the fields out with patterns.
  const chatroom = s.match(/"chatroom"\s*:\s*\{[^{}]*?"id"\s*:\s*(\d+)/);
  if (!chatroom) throw new Error('Could not find the chatroom in what you pasted. Copy the whole page (Ctrl+A, then Ctrl+C) and paste it here.');
  const channelId = s.match(/^\s*\{\s*"id"\s*:\s*(\d+)/) || s.match(/"channel_id"\s*:\s*(\d+)/);
  const userId = s.match(/"user_id"\s*:\s*(\d+)/);
  const slug = s.match(/"slug"\s*:\s*"([^"]+)"/);
  return { chatroomId: chatroom[1], channelId: channelId ? channelId[1] : '', userId: userId ? userId[1] : '', slug: slug ? slug[1] : '' };
}

const sameSlug = (a, b) => a.toLowerCase().replace(/_/g, '-') === b.toLowerCase().replace(/_/g, '-');

/**
 * Validates a source from the add/edit form.
 * @param {{ channel?: string, info?: string }} input
 * @param {{ channel: string, options: object } | null} prev  the saved source, when editing
 */
function normalizeSource(input, prev) {
  let channel = parseChannel(input.channel);
  const text = String(input.info || '').trim();
  if (!text) {
    if (prev && sameSlug(prev.channel, channel) && prev.options && digits(prev.options.chatroomId)) return { channel: prev.channel, options: { ...prev.options } };
    throw new Error(`Paste the channel info from ${channelInfoUrl(channel)}`);
  }
  const info = parseChannelInfo(text);
  if (info.slug) {
    if (!sameSlug(info.slug, channel)) throw new Error(`That info is for kick.com/${info.slug}, not kick.com/${channel}`);
    channel = info.slug.toLowerCase();
  }
  return { channel, options: { chatroomId: info.chatroomId, channelId: info.channelId, userId: info.userId } };
}

// ---- normalisation ---------------------------------------------------------------

function plural(n, word) {
  return `${n} ${word}${Number(n) === 1 ? '' : 's'}`;
}

/** Splits Kick message text into text and emote parts; emotes are written as [emote:ID:NAME]. */
function messageParts(content) {
  const text = String(content || '');
  if (!text) return [];
  const parts = [];
  const re = /\[emote:(\d{1,20}):([^\]\s]{0,100})\]/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push({ text: text.slice(last, m.index) });
    parts.push({ emote: m[2] || 'emote', url: `${EMOTE_CDN}/${m[1]}/fullsize` });
    last = re.lastIndex;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

/** Message text with emote codes replaced by their names (for reply previews). */
function plainText(content) {
  return String(content || '').replace(/\[emote:\d+:([^\]\s]*)\]/g, '$1');
}

const BADGES = {
  broadcaster: 'broadcaster',
  moderator: 'moderator',
  vip: 'vip',
  og: 'og',
  founder: 'founder',
  subscriber: 'subscriber',
  verified: 'partner',
  staff: 'staff',
};

function userOf(sender) {
  const s = sender || {};
  const identity = s.identity || {};
  const name = String(s.username || s.slug || 'someone');
  return {
    id: s.id != null ? String(s.id) : '',
    login: String(s.slug || name).toLowerCase(),
    name,
    color: /^#[0-9a-f]{6}$/i.test(identity.color || '') ? identity.color : '',
    badges: (Array.isArray(identity.badges) ? identity.badges : []).map((b) => BADGES[b && b.type]).filter(Boolean),
  };
}

function nameOnly(name) {
  const n = String(name || 'Someone');
  return { id: '', login: n.toLowerCase(), name: n, color: '', badges: [] };
}

/** Turns Kick realtime events (name without the "App\Events\" prefix, parsed payload) into chat events. */
class KickNormalizer {
  toEvents(name, data) {
    const alert = (type, who, text, amount = '', parts = [], user = nameOnly(who)) => [{ kind: 'alert', user, parts, alert: { type, name: user.name, text, amount } }];
    switch (name) {
      case 'ChatMessageEvent':
        return [this.chat(data)];
      case 'MessageDeletedEvent':
        return data.message && data.message.id != null ? [{ kind: 'delete', msgId: String(data.message.id) }] : [];
      case 'UserBannedEvent': {
        const u = data.user || {};
        const userId = u.id != null ? String(u.id) : '';
        const login = String(u.slug || u.username || '').toLowerCase();
        return userId || login ? [{ kind: 'clear', userId, login }] : [];
      }
      case 'ChatroomClearEvent':
        return [
          { kind: 'clear', userId: '' },
          { kind: 'notice', text: 'A moderator cleared the chat' },
        ];
      case 'SubscriptionEvent': {
        const months = Number(data.months) || 1;
        return months > 1 ? alert('resub', data.username, 'resubscribed', `${months} mo`) : alert('sub', data.username, 'subscribed');
      }
      case 'GiftedSubscriptionsEvent': {
        const to = Array.isArray(data.gifted_usernames) ? data.gifted_usernames.filter(Boolean) : [];
        const n = to.length || 1;
        const gifter = data.gifter_username || 'An anonymous gifter';
        if (n === 1 && to[0]) return alert('giftsub', gifter, `gifted a sub to ${to[0]}`);
        return alert('giftsub', gifter, `gifted ${plural(n, 'sub')} to the community`, `×${n}`);
      }
      case 'StreamHostEvent': {
        const viewers = Number(data.number_viewers) || 0;
        return alert('raid', data.host_username, `is hosting with ${plural(viewers, 'viewer')}`, String(viewers), data.optional_message ? messageParts(data.optional_message) : []);
      }
      case 'KicksGifted': {
        const sender = data.sender || {};
        const gift = data.gift || {};
        const amount = Number(gift.amount) || 0;
        const user = userOf(sender);
        const text = gift.name ? `sent ${gift.name}` : `sent ${plural(amount, 'Kick')}`;
        return alert('kicks', user.name, text, amount ? `${amount} Kicks` : '', messageParts(data.message), user);
      }
      case 'RewardRedeemedEvent':
        return alert('reward', data.username, `redeemed ${data.reward_title || 'a reward'}`, '', data.user_input ? [{ text: String(data.user_input) }] : []);
      case 'FollowersUpdated':
        // Only sent with a name to signed-in viewers; guests get counts only.
        return data.followed && data.username ? alert('follow', data.username, 'followed') : [];
      default:
        return [];
    }
  }

  chat(data) {
    const time = Date.parse(data.created_at) || Date.now();
    const ev = { kind: 'chat', msgId: data.id != null ? String(data.id) : '', time, user: userOf(data.sender), parts: messageParts(data.content), action: false };
    const meta = data.metadata || {};
    if (data.type === 'reply' && meta.original_sender && meta.original_message) {
      ev.reply = { name: String(meta.original_sender.username || ''), text: plainText(meta.original_message.content) };
    }
    return ev;
  }
}

// ---- connection --------------------------------------------------------------------

function isKickSocketUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'wss:' && (u.hostname === 'kick.com' || u.hostname.endsWith('.kick.com'));
  } catch {
    return false;
  }
}

/**
 * One Kick channel. Emits 'event', 'status' and 'channel' ({ id: Kick user id },
 * used for 7TV) like the Twitch connector.
 */
class KickChat extends EventEmitter {
  /**
   * @param {{ channel: string, options?: { chatroomId?: string, channelId?: string, userId?: string } }} source
   * @param {{ fetch?: typeof fetch, WebSocketImpl?: typeof WebSocket, api?: string }} [opts]
   */
  constructor(source, opts = {}) {
    super();
    this.channel = parseChannel(source.channel);
    const o = source.options || {};
    this.chatroomId = digits(o.chatroomId);
    this.channelId = digits(o.channelId);
    this.userId = digits(o.userId);
    if (!this.chatroomId) throw new Error(`Paste the channel info for kick.com/${this.channel} (Sources → Edit)`);
    this.fetch = opts.fetch || globalThis.fetch;
    this.WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket;
    this.api = opts.api || REALTIME_API;
    this.normalizer = new KickNormalizer();
    this.ws = null;
    this.stopped = true;
    this.gen = 0;
    this.attempt = 0;
    this.cmdId = 0;
    this.replies = new Map();
    this.connected = false;
    this.clientId = '';
    this.lastRx = 0;
    this.seen = new Map();
    this.channelAnnounced = false;
    this.retryTimer = null;
    this.connectTimer = null;
    this.refreshTimer = null;
    this.aliveTimer = null;
    this.status = { state: 'connecting', error: '', retryAt: 0 };
  }

  /** The realtime channels to follow: chat, plus channel events (Kicks, rewards) when the channel id is known. */
  channels() {
    const list = [`chatrooms.${this.chatroomId}.v2`];
    if (this.channelId) list.push(`channel.${this.channelId}`, `channel_${this.channelId}`);
    return list;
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
    this.gen++;
    clearInterval(this.aliveTimer);
    this.clearTimers();
    this.closeSocket();
  }

  setStatus(state, error = '', retryAt = 0) {
    this.status = { state, error, retryAt };
    this.emit('status', this.status);
  }

  clearTimers() {
    clearTimeout(this.retryTimer);
    clearTimeout(this.connectTimer);
    clearTimeout(this.refreshTimer);
  }

  async connect() {
    if (this.stopped) return;
    const gen = ++this.gen;
    this.connected = false;
    this.setStatus(this.attempt ? 'reconnecting' : 'connecting', this.status.error);
    const clientId = crypto.randomUUID();
    let url;
    let token;
    try {
      url = await this.socketUrl(clientId);
      token = await this.guestToken(clientId);
    } catch (err) {
      if (gen === this.gen) this.fail(err.message);
      return;
    }
    if (gen !== this.gen || this.stopped) return;
    this.clientId = clientId;
    this.open(url, token, gen);
  }

  async post(path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CONNECT_TIMEOUT_MS);
    try {
      const res = await this.fetch(`${this.api}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`Kick chat login failed (HTTP ${res.status})`);
      return await res.json();
    } catch (err) {
      if (err.name === 'AbortError') throw new Error("Kick didn't answer");
      if (/^Kick /.test(err.message)) throw err;
      throw new Error(`Can't reach Kick: ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async socketUrl(clientId) {
    const json = await this.post('/connection', { client: { id: clientId, type: 'web' }, capabilities: { accepted_providers: [{ provider: 'centrifugo' }] } });
    const list = json && json.data && Array.isArray(json.data.connections) ? json.data.connections : [];
    const c = list.find((x) => x && x.provider === 'centrifugo');
    const url = c && c.credentials && c.credentials.url;
    if (!isKickSocketUrl(url)) throw new Error("Kick didn't offer a chat server this app understands");
    return url;
  }

  async guestToken(clientId) {
    const json = await this.post('/auth/connection', { client_id: clientId });
    const token = json && json.data && json.data.token;
    if (typeof token !== 'string' || !token) throw new Error("Kick didn't issue a chat token");
    return token;
  }

  open(url, token, gen) {
    let ws;
    try {
      ws = new this.WebSocketImpl(url);
    } catch (err) {
      this.fail(`Can't open Kick chat: ${err.message}`);
      return;
    }
    this.ws = ws;
    this.cmdId = 0;
    this.replies = new Map();
    this.lastRx = Date.now();
    this.connectTimer = setTimeout(() => this.fail("Kick chat didn't respond"), CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.command({ connect: { token, name: 'js' } }, (reply) => this.onConnectReply(reply, gen));
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.lastRx = Date.now();
      this.onFrame(String(e.data));
    };
    ws.onerror = () => {}; // followed by close
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      const reason = e && e.reason ? ` (${e.reason})` : '';
      this.fail(this.connected ? `Disconnected from Kick chat${reason}` : `Could not connect to Kick chat${reason}`);
    };
  }

  command(body, onReply) {
    const id = ++this.cmdId;
    if (onReply) this.replies.set(id, onReply);
    this.send({ ...body, id });
  }

  onFrame(text) {
    // One frame can hold several JSON messages, one per line.
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== 'object') continue;
      if (Object.keys(msg).length === 0) {
        this.send({}); // ping -> pong
        continue;
      }
      if (msg.id) {
        const fn = this.replies.get(msg.id);
        this.replies.delete(msg.id);
        if (fn) fn(msg);
        continue;
      }
      if (msg.push) this.onPush(msg.push);
    }
  }

  onConnectReply(reply, gen) {
    if (reply.error) {
      this.fail(`Kick chat refused the connection (${reply.error.message || reply.error.code})`);
      return;
    }
    for (const ch of this.channels()) this.command({ subscribe: { channel: ch } }, (r) => this.onSubscribeReply(ch, r));
    const info = reply.connect || {};
    if (info.expires && Number(info.ttl) > 0) this.scheduleRefresh(Number(info.ttl), gen);
  }

  onSubscribeReply(ch, reply) {
    const isChat = ch.startsWith('chatrooms.');
    if (reply.error) {
      // Channel-event subscriptions are extras; chat is the one that matters.
      if (isChat) this.fail(`Kick refused chatroom ${this.chatroomId} (${reply.error.message || reply.error.code}). Paste the channel info again.`, { fatal: true });
      return;
    }
    if (!isChat || this.connected) return;
    this.connected = true;
    clearTimeout(this.connectTimer);
    this.attempt = 0;
    this.setStatus('connected');
    if (this.userId && !this.channelAnnounced) {
      this.channelAnnounced = true;
      this.emit('channel', { id: this.userId });
    }
  }

  scheduleRefresh(ttlSec, gen) {
    clearTimeout(this.refreshTimer);
    const delay = Math.max(30, ttlSec - REFRESH_BEFORE_EXPIRY_S) * 1000;
    this.refreshTimer = setTimeout(() => this.refresh(gen), delay);
    this.refreshTimer.unref?.();
  }

  /** Swaps in a new guest token before the current one expires. */
  async refresh(gen) {
    let token;
    try {
      token = await this.guestToken(this.clientId);
    } catch (err) {
      if (gen === this.gen) this.fail(`Couldn't renew the Kick chat token: ${err.message}`, { immediate: true });
      return;
    }
    if (gen !== this.gen || !this.ws) return;
    this.command({ refresh: { token } }, (r) => {
      if (gen !== this.gen) return;
      if (r.error) {
        this.fail('The Kick chat token expired', { immediate: true });
        return;
      }
      const ttl = r.refresh && Number(r.refresh.ttl);
      if (r.refresh && r.refresh.expires && ttl > 0) this.scheduleRefresh(ttl, gen);
    });
  }

  onPush(push) {
    if (push.unsubscribe && String(push.channel || '').startsWith('chatrooms.')) {
      this.fail('Kick stopped sending this chat', { immediate: true });
      return;
    }
    const pub = push.pub;
    if (!pub || pub.data == null) return;
    let d = pub.data;
    if (typeof d === 'string') {
      try {
        d = JSON.parse(d);
      } catch {
        return;
      }
    }
    if (!d || typeof d !== 'object') return;
    let payload = d.data;
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload ?? null);
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        return;
      }
    }
    const name = String(d.event || d.name || '').split('\\').pop();
    if (!name || !payload || typeof payload !== 'object') return;
    if (this.isDuplicate(name, payload, raw)) return;
    let events;
    try {
      events = this.normalizer.toEvents(name, payload);
    } catch {
      return;
    }
    for (const ev of events) this.emit('event', ev);
  }

  /** The same event can arrive on more than one subscribed channel. */
  isDuplicate(name, payload, raw) {
    const key = name === 'ChatMessageEvent' && payload.id != null ? `m:${payload.id}` : `${name}:${raw}`;
    const now = Date.now();
    for (const [k, until] of this.seen) {
      if (until > now) break;
      this.seen.delete(k);
    }
    if (this.seen.has(key)) return true;
    this.seen.set(key, now + DEDUPE_MS);
    if (this.seen.size > 500) this.seen.delete(this.seen.keys().next().value);
    return false;
  }

  checkAlive() {
    if (this.stopped || !this.ws) return;
    if (Date.now() - this.lastRx > DEAD_AFTER_IDLE_MS) this.fail('Kick chat stopped responding');
  }

  send(obj) {
    try {
      if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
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
    this.gen++;
    this.connected = false;
    this.clearTimers();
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

module.exports = { KickChat, KickNormalizer, parseChannel, parseChannelInfo, normalizeSource, messageParts, channelInfoUrl, REALTIME_API };
