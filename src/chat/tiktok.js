'use strict';

const { EventEmitter } = require('node:events');

/**
 * TikTok LIVE chat and gifts through the community "tiktok-live-connector"
 * library (TikTok has no public API for this). The library asks the Euler
 * Stream signing service to sign the connection; an optional Euler Stream API
 * key raises its rate limits.
 *
 * TikTok only has a chat while the account is live, so while it is offline the
 * connector checks again every minute.
 */

const OFFLINE_RETRY_MS = 60_000;
const MAX_BACKOFF_MS = 60_000;

/** Accepts "name", "@name" or a tiktok.com/@name link; returns the lower-case username. */
function parseUsername(input) {
  let s = String(input || '').trim();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.|m\.)?tiktok\.com\/@([^/?#\s]+)/i);
  if (m) s = m[1];
  s = s.replace(/^@/, '').toLowerCase();
  if (!/^[a-z0-9._]{2,24}$/.test(s)) throw new Error('Enter a TikTok username, for example "@yourname"');
  return s;
}

/**
 * Validates a source from the add/edit form.
 * @param {{ channel?: string, signKey?: string, clearSignKey?: boolean }} input
 * @param {{ hasSecret: boolean } | null} prev
 */
function normalizeSource(input, prev) {
  const channel = parseUsername(input.channel);
  const key = String(input.signKey || '').trim();
  if (key) {
    if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new Error("That doesn't look like an Euler Stream API key");
    return { channel, options: {}, secret: key };
  }
  if (input.clearSignKey) return { channel, options: {}, secret: '' };
  return { channel, options: {} }; // keep any saved key
}

// ---- normalisation ---------------------------------------------------------------

function msTime(createTime) {
  const n = Number(createTime) || 0;
  if (n > 1e12) return n;
  if (n > 1e9) return n * 1000;
  return Date.now();
}

function userOf(u, identity) {
  const user = u || {};
  const login = String(user.displayId || user.uniqueId || '').toLowerCase();
  const badges = [];
  if (identity) {
    if (identity.isAnchor) badges.push('broadcaster');
    if (identity.isModeratorOfAnchor) badges.push('moderator');
    if (identity.isSubscriberOfAnchor) badges.push('subscriber');
  }
  return { id: String(user.id || user.userId || ''), login, name: String(user.nickname || user.displayId || user.uniqueId || 'TikTok user'), color: '', badges };
}

const TIKTOK_IMAGE_HOST = /^https:\/\/[a-z0-9.-]+\.(?:tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com)\//i;

/** Chat text with subscriber emotes (placed by character index) as image parts. */
function chatParts(content, emotes) {
  const chars = Array.from(String(content || ''));
  const list = (Array.isArray(emotes) ? emotes : [])
    .map((e) => ({ index: Number(e && e.index), url: e && e.emote && e.emote.image && Array.isArray(e.emote.image.urlList) ? e.emote.image.urlList.find((x) => TIKTOK_IMAGE_HOST.test(x)) : '' }))
    .filter((e) => Number.isInteger(e.index) && e.index >= 0 && e.index <= chars.length && e.url)
    .sort((a, b) => a.index - b.index);
  const parts = [];
  let cur = 0;
  for (const e of list) {
    if (e.index > cur) parts.push({ text: chars.slice(cur, e.index).join('') });
    parts.push({ emote: 'emote', url: e.url });
    cur = Math.max(cur, e.index);
  }
  if (cur < chars.length) parts.push({ text: chars.slice(cur).join('') });
  return parts;
}

class TikTokNormalizer {
  chat(d) {
    const common = d.common || {};
    return [{ kind: 'chat', msgId: String(common.msgId || ''), time: msTime(common.createTime), user: userOf(d.user, d.userIdentity), parts: chatParts(d.content, d.emotes), action: false }];
  }

  gift(d) {
    const g = d.gift || {};
    // Streakable gifts repeat while the viewer keeps tapping; the last message carries the total.
    if (g.type === 1 && !d.repeatEnd) return [];
    const count = Number(d.repeatCount) || 1;
    const diamonds = (Number(g.diamondCount) || 0) * count;
    const user = userOf(d.user, d.userIdentity);
    const what = g.name || (d.extendedGiftInfo && d.extendedGiftInfo.name) || 'a gift';
    return [
      {
        kind: 'alert',
        time: msTime(d.common && d.common.createTime),
        user,
        parts: [],
        alert: { type: 'gift', name: user.name, text: `sent ${count > 1 ? `${count} × ` : ''}${what}`, amount: diamonds ? `${diamonds} 💎` : '' },
      },
    ];
  }

  simple(type, text) {
    return (d) => {
      const user = userOf(d.user, d.userIdentity);
      return [{ kind: 'alert', time: msTime(d.common && d.common.createTime), user, parts: [], alert: { type, name: user.name, text, amount: '' } }];
    };
  }

  subscribe(d) {
    const months = Number(d.subMonth) || 1;
    const user = userOf(d.user, d.userIdentity);
    const time = msTime(d.common && d.common.createTime);
    return [{ kind: 'alert', time, user, parts: [], alert: months > 1 ? { type: 'resub', name: user.name, text: 'resubscribed', amount: `${months} mo` } : { type: 'sub', name: user.name, text: 'subscribed', amount: '' } }];
  }

  imDelete(d) {
    const out = [];
    for (const id of Array.isArray(d.deleteMsgIds) ? d.deleteMsgIds : []) out.push({ kind: 'delete', msgId: String(id) });
    for (const id of Array.isArray(d.deleteUserIds) ? d.deleteUserIds : []) out.push({ kind: 'clear', userId: String(id) });
    return out;
  }
}

// ---- connection --------------------------------------------------------------------

/**
 * One TikTok account. Emits 'event' and 'status' like the chat connectors; while the
 * account isn't live the state is 'waiting' with retryAt set to the next check.
 */
class TikTokChat extends EventEmitter {
  /**
   * @param {{ channel: string, secret?: string }} source
   * @param {{ loadLibrary?: () => Promise<any> }} [opts]
   */
  constructor(source, opts = {}) {
    super();
    this.channel = parseUsername(source.channel);
    this.signKey = source.secret || '';
    this.loadLibrary = opts.loadLibrary || (() => import('tiktok-live-connector'));
    this.normalizer = new TikTokNormalizer();
    this.conn = null;
    this.stopped = true;
    this.gen = 0;
    this.attempt = 0;
    this.connected = false;
    this.retryTimer = null;
    this.status = { state: 'connecting', error: '', retryAt: 0 };
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.gen++;
    clearTimeout(this.retryTimer);
    this.dropConnection();
  }

  setStatus(state, error = '', retryAt = 0) {
    this.status = { state, error, retryAt };
    this.emit('status', this.status);
  }

  async connect() {
    if (this.stopped) return;
    const gen = ++this.gen;
    this.connected = false;
    this.setStatus(this.attempt ? 'reconnecting' : 'connecting', this.status.state === 'waiting' ? '' : this.status.error);
    let lib;
    try {
      lib = await this.loadLibrary();
    } catch (err) {
      if (gen === this.gen) this.fail(`Couldn't load the TikTok module: ${err.message}`, { fatal: true });
      return;
    }
    if (gen !== this.gen) return;
    const options = { processInitialData: false, fetchRoomInfoOnConnect: true, enableExtendedGiftInfo: false };
    if (this.signKey) options.signApiKey = this.signKey;
    let conn;
    try {
      conn = new lib.TikTokLiveConnection(this.channel, options);
    } catch (err) {
      this.fail(`TikTok: ${err.message}`, { fatal: true });
      return;
    }
    this.conn = conn;
    this.wire(conn, gen);
    try {
      await conn.connect();
    } catch (err) {
      if (gen !== this.gen) return;
      this.dropConnection();
      if ((lib.UserOfflineError && err instanceof lib.UserOfflineError) || /offline|isn't online|not live|LIVE has ended/i.test(err.message || '')) this.waitForLive();
      else if (/rate.?limit/i.test(err.message || '') || (lib.SignatureRateLimitError && err instanceof lib.SignatureRateLimitError)) this.fail('The TikTok signing service is rate limiting this app. An Euler Stream API key raises the limit.', { slow: true });
      else this.fail(`TikTok: ${err.message || 'could not connect'}`);
      return;
    }
    if (gen !== this.gen) {
      this.dropConnection();
      return;
    }
    this.connected = true;
    this.attempt = 0;
    this.setStatus('connected');
  }

  wire(conn, gen) {
    const on = (name, fn) =>
      conn.on(name, (data) => {
        if (gen !== this.gen) return;
        let events;
        try {
          events = fn(data || {});
        } catch {
          return;
        }
        for (const ev of events) this.emit('event', ev);
      });
    on('chat', (d) => this.normalizer.chat(d));
    on('gift', (d) => this.normalizer.gift(d));
    on('follow', this.normalizer.simple('follow', 'followed'));
    on('subNotify', (d) => this.normalizer.subscribe(d));
    on('imDelete', (d) => this.normalizer.imDelete(d));
    conn.on('error', () => {}); // reported through connect() or 'disconnected'
    conn.on('streamEnd', () => {
      if (gen !== this.gen) return;
      this.emit('event', { kind: 'notice', text: `@${this.channel}'s TikTok LIVE ended` });
      this.dropConnection();
      this.waitForLive();
    });
    conn.on('disconnected', () => {
      if (gen !== this.gen || !this.connected) return;
      this.dropConnection();
      this.fail('Disconnected from TikTok');
    });
  }

  dropConnection() {
    const conn = this.conn;
    this.conn = null;
    this.connected = false;
    if (conn) {
      conn.removeAllListeners?.();
      conn.on?.('error', () => {});
      Promise.resolve()
        .then(() => conn.disconnect())
        .catch(() => {});
    }
  }

  waitForLive() {
    this.gen++;
    clearTimeout(this.retryTimer);
    if (this.stopped) return;
    this.attempt = 0;
    const at = Date.now() + OFFLINE_RETRY_MS;
    this.setStatus('waiting', `@${this.channel} isn't live on TikTok`, at);
    this.retryTimer = setTimeout(() => this.connect(), OFFLINE_RETRY_MS);
  }

  fail(error, { fatal = false, slow = false } = {}) {
    this.gen++;
    clearTimeout(this.retryTimer);
    this.dropConnection();
    if (this.stopped) return;
    if (fatal) {
      this.setStatus('error', error);
      return;
    }
    const base = slow ? MAX_BACKOFF_MS : Math.min(MAX_BACKOFF_MS, 2000 * 2 ** this.attempt);
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this.attempt++;
    this.setStatus('reconnecting', error, Date.now() + delay);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }
}

module.exports = { TikTokChat, TikTokNormalizer, parseUsername, normalizeSource, chatParts };
