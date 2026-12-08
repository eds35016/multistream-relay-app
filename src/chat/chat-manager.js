'use strict';

const { EventEmitter } = require('node:events');
const { CHAT_PLATFORMS } = require('./platforms');
const { SevenTv, applyEmotes } = require('./seventv');

const EMOTE_REFRESH_MS = 10 * 60_000;

/**
 * Runs one connector per enabled chat source and merges their output.
 *
 * Emits:
 *   'events' (batched array of events, at most every flushMs)
 *   'status' (array of per-source statuses, whenever one changes)
 *
 * Every event carries id, sourceId, platform, channel, time and kind (plus via, the
 * source's platform, when a source reports another platform's events, like StreamElements):
 *   chat   { msgId, user, parts, action, first?, highlighted?, announcement?, reply?, bits?, deleted? }
 *   alert  { user, parts, alert: { type, name, text, amount } }
 *   notice { text }
 *   delete { msgId }              a moderator removed one message
 *   clear  { userId, login? }     a user's messages (or, without userId, the whole chat) were cleared
 */
class ChatManager extends EventEmitter {
  /**
   * @param {{ platforms?: object[], connectorOptions?: object, sevenTv?: SevenTv|null,
   *   maxChat?: number, maxAlerts?: number, flushMs?: number }} [opts]
   */
  constructor({ platforms = CHAT_PLATFORMS, connectorOptions = {}, sevenTv, maxChat = 300, maxAlerts = 100, flushMs = 100 } = {}) {
    super();
    this.platforms = platforms;
    this.connectorOptions = connectorOptions;
    this.seventv = sevenTv === undefined ? new SevenTv() : sevenTv;
    this.settings = { sevenTv: true };
    this.globalEmotes = new Map();
    this.emoteTimer = null;
    this.maxChat = maxChat;
    this.maxAlerts = maxAlerts;
    this.flushMs = flushMs;
    this.sources = [];
    this.conns = new Map(); // sourceId -> { platform, channel, key, conn, status, channelId, emotes }
    this.replaced = new Map(); // platform -> alert types another source (StreamElements) delivers instead
    this.chat = []; // recent chat + notice events
    this.alerts = []; // recent alerts
    this.pending = [];
    this.flushTimer = null;
    this.seq = 0;
  }

  /**
   * @param {{ id: string, platform: string, channel: string, enabled: boolean, options?: object, secret?: string }[]} sources
   * @param {{ sevenTv?: boolean }} [settings]
   */
  configure(sources, settings = {}) {
    const wasSevenTv = this.settings.sevenTv;
    this.settings = { sevenTv: settings.sevenTv !== false };
    this.sources = sources.map(({ id, platform, channel, enabled, options, secret }) => ({ id, platform, channel, enabled: !!enabled, options: options || {}, secret: secret || '' }));
    const wanted = new Map(this.sources.filter((s) => s.enabled).map((s) => [s.id, s]));
    for (const [id, entry] of this.conns) {
      const s = wanted.get(id);
      if (!s || sourceKey(s) !== entry.key) this.stopSource(id);
    }
    this.replaced = new Map();
    for (const s of wanted.values()) {
      const p = this.platforms.find((x) => x.id === s.platform);
      if (!p || !p.covers) continue;
      for (const id of p.covers(s)) {
        const types = this.replaced.get(id) || new Set();
        for (const t of p.replacesAlerts || []) types.add(t);
        this.replaced.set(id, types);
      }
    }
    for (const s of wanted.values()) if (!this.conns.has(s.id)) this.startSource(s);
    if (this.settings.sevenTv && !wasSevenTv) this.refreshEmotes();
    this.scheduleEmoteRefresh();
    this.emitStatus();
  }

  // ---- 7TV --------------------------------------------------------------------

  sevenTvActive() {
    return !!(this.seventv && this.settings.sevenTv);
  }

  scheduleEmoteRefresh() {
    const want = this.sevenTvActive() && this.conns.size > 0;
    if (want && !this.emoteTimer) {
      this.emoteTimer = setInterval(() => this.refreshEmotes(), EMOTE_REFRESH_MS);
      this.emoteTimer.unref?.();
    } else if (!want && this.emoteTimer) {
      clearInterval(this.emoteTimer);
      this.emoteTimer = null;
    }
  }

  /** (Re)loads the global set and the set of every connected channel; the cache skips fresh ones. */
  refreshEmotes() {
    if (!this.sevenTvActive() || this.conns.size === 0) return;
    this.seventv.globalEmotes().then((map) => {
      this.globalEmotes = map;
    });
    for (const entry of this.conns.values()) this.loadChannelEmotes(entry);
  }

  loadChannelEmotes(entry) {
    if (!this.sevenTvActive() || !entry.channelId) return;
    this.seventv.channelEmotes(entry.platform, entry.channelId).then((map) => {
      entry.emotes = map;
    });
  }

  // ---- sources -------------------------------------------------------------------

  startSource(source) {
    const platform = this.platforms.find((p) => p.id === source.platform);
    const entry = { platform: source.platform, channel: source.channel, key: sourceKey(source), conn: null, status: { state: 'connecting', error: '', retryAt: 0 }, channelId: '', emotes: null };
    this.conns.set(source.id, entry);
    if (!platform) {
      entry.status = { state: 'error', error: `Unsupported platform "${source.platform}"`, retryAt: 0 };
      return;
    }
    try {
      entry.conn = new platform.Connector(source, this.connectorOptions[source.platform] || {});
    } catch (err) {
      entry.status = { state: 'error', error: err.message, retryAt: 0 };
      return;
    }
    entry.conn.on('status', (status) => {
      if (this.conns.get(source.id) !== entry) return;
      entry.status = { ...status };
      this.emitStatus();
    });
    entry.conn.on('event', (ev) => {
      if (this.conns.get(source.id) === entry) this.onEvent(source, ev);
    });
    entry.conn.on('channel', ({ id }) => {
      if (this.conns.get(source.id) !== entry) return;
      entry.channelId = String(id);
      if (this.globalEmotes.size === 0) this.refreshEmotes();
      else this.loadChannelEmotes(entry);
    });
    entry.conn.start();
  }

  stopSource(id) {
    const entry = this.conns.get(id);
    this.conns.delete(id);
    if (entry && entry.conn) {
      entry.conn.removeAllListeners();
      entry.conn.stop();
    }
  }

  onEvent(source, ev) {
    const platform = ev.platform || source.platform;
    if (ev.kind === 'alert' && platform === source.platform && ev.alert && (this.replaced.get(platform) || new Set()).has(ev.alert.type)) {
      return; // StreamElements delivers this alert for this platform
    }
    const event = { ...ev, id: `e${++this.seq}`, sourceId: source.id, platform, channel: source.channel, time: ev.time || Date.now() };
    if (platform !== source.platform) event.via = source.platform;
    if (event.parts && this.sevenTvActive()) {
      const entry = this.conns.get(source.id);
      event.parts = applyEmotes(event.parts, [entry && entry.emotes, this.globalEmotes]);
    }
    switch (event.kind) {
      case 'chat':
      case 'notice':
        this.chat.push(event);
        if (this.chat.length > this.maxChat) this.chat.splice(0, this.chat.length - this.maxChat);
        break;
      case 'alert':
        this.alerts.push(event);
        if (this.alerts.length > this.maxAlerts) this.alerts.splice(0, this.alerts.length - this.maxAlerts);
        break;
      case 'delete':
        for (const m of this.chat) if (m.sourceId === source.id && m.kind === 'chat' && m.msgId === event.msgId) m.deleted = true;
        break;
      case 'clear':
        for (const m of this.chat) {
          if (m.sourceId !== source.id || m.kind !== 'chat') continue;
          if (!event.userId && !event.login) m.deleted = true;
          else if ((event.userId && m.user.id === event.userId) || (event.login && m.user.login === event.login)) m.deleted = true;
        }
        break;
      default:
        return;
    }
    this.pending.push(event);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), this.flushMs);
  }

  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (!this.pending.length) return;
    const batch = this.pending;
    this.pending = [];
    this.emit('events', batch);
  }

  statuses() {
    return this.sources.map((s) => {
      const entry = this.conns.get(s.id);
      const st = s.enabled ? (entry ? entry.status : { state: 'connecting', error: '', retryAt: 0 }) : { state: 'off', error: '', retryAt: 0 };
      return { id: s.id, platform: s.platform, channel: s.channel, state: st.state, error: st.error || '', retryAt: st.retryAt || 0 };
    });
  }

  emitStatus() {
    this.emit('status', this.statuses());
  }

  snapshot() {
    return { statuses: this.statuses(), chat: this.chat.slice(), alerts: this.alerts.slice() };
  }

  shutdown() {
    for (const id of [...this.conns.keys()]) this.stopSource(id);
    clearInterval(this.emoteTimer);
    this.emoteTimer = null;
    this.flush();
  }
}

/** Changes when anything that needs a new connection changes. */
function sourceKey(s) {
  return JSON.stringify([s.platform, s.channel, s.options || {}, s.secret || '']);
}

module.exports = { ChatManager };
