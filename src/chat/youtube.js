'use strict';

const { EventEmitter } = require('node:events');

/**
 * YouTube live chat, read through the same internal web API ("InnerTube") that
 * youtube.com's own chat window uses. No login or API key is needed and nothing
 * is ever sent to the chat. It isn't an official API, so YouTube changes can
 * break it.
 *
 * A channel only has a live chat while it is live, so while it isn't the
 * connector checks again every minute. That check is one small request; the
 * larger page with the chat details is only loaded once per stream.
 */

const ORIGIN = 'https://www.youtube.com';
const API = `${ORIGIN}/youtubei/v1`;
// The web client YouTube expects. Older versions keep working for a long time.
const CLIENT = { clientName: 'WEB', clientVersion: '2.20261206.00.00', hl: 'en', gl: 'US' };
// SOCS=CAI answers the EU cookie-consent page with "reject all", so requests get data instead of that page.
const HEADERS = { 'content-type': 'application/json', 'accept-language': 'en-US,en;q=0.9', cookie: 'SOCS=CAI' };
const OFFLINE_RETRY_MS = 60_000;
const MAX_BACKOFF_MS = 60_000;
const POLL_MS = 2000; // between chat requests
const MAX_POLL_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const SEEN_LIMIT = 2000;

// ---- channel input -------------------------------------------------------------------

/**
 * Accepts @handle, a channel ID (UC…), or a link to a channel, a live stream or a
 * video. Returns "@handle", "UC…", or "youtu.be/VIDEOID" for a single stream.
 */
function parseChannel(input) {
  let s = String(input || '').trim();
  const link = s.match(/^(?:https?:\/\/)?(?:(?:www|m|music)\.)?(youtube\.com|youtu\.be)(\/[^\s?#]*)?(\?[^\s#]*)?/i);
  if (link) {
    const host = link[1].toLowerCase();
    const path = link[2] || '/';
    const v = new URLSearchParams(link[3] || '').get('v');
    let m;
    if (host === 'youtu.be' && (m = path.match(/^\/([\w-]{11})(?:\/|$)/))) return `youtu.be/${m[1]}`;
    if (v && /^[\w-]{11}$/.test(v)) return `youtu.be/${v}`;
    if ((m = path.match(/^\/(?:live|shorts|embed)\/([\w-]{11})(?:\/|$)/))) return `youtu.be/${m[1]}`;
    if ((m = path.match(/^\/channel\/(UC[\w-]{22})(?:\/|$)/))) return m[1];
    if ((m = path.match(/^\/(@[^/]+)/))) {
      try {
        s = decodeURIComponent(m[1]);
      } catch {
        s = m[1];
      }
    } else {
      throw new Error('Paste a link to a YouTube channel (youtube.com/@yourname) or to a live stream');
    }
  }
  if (/^UC[\w-]{22}$/.test(s)) return s;
  if (!s.startsWith('@')) s = `@${s}`;
  if (/^@[\p{L}\p{N}_.·-]{3,30}$/u.test(s)) return s;
  throw new Error('Enter a YouTube handle (@yourname), a channel link, or a live stream link');
}

function normalizeSource(input) {
  return { channel: parseChannel(input.channel), options: {} };
}

/** The page whose live stream is wanted, for navigation/resolve_url. */
function liveUrl(channel) {
  if (channel.startsWith('@')) return `${ORIGIN}/@${encodeURIComponent(channel.slice(1))}/live`;
  return `${ORIGIN}/channel/${channel}/live`;
}

/**
 * The chat's first continuation shows "Top chat", which hides messages YouTube
 * guesses are spam. Flip it to "Live chat" (everything): field 1 of the
 * continuation's options message is 4 for Top chat and 1 for Live chat.
 * Returns the token unchanged if it doesn't have the expected shape.
 */
function liveChatMode(token) {
  try {
    const raw = decodeURIComponent(token);
    const buf = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const at = buf.indexOf(Buffer.from([0x82, 0x01, 0x0c, 0x08, 0x04]));
    if (at < 0) return token;
    buf[at + 4] = 0x01;
    let out = buf.toString('base64');
    if (/[-_]/.test(raw) || !/[+/]/.test(raw)) out = out.replace(/\+/g, '-').replace(/\//g, '_');
    return encodeURIComponent(out);
  } catch {
    return token;
  }
}

// ---- normalisation ---------------------------------------------------------------

function textOf(t) {
  if (!t) return '';
  if (typeof t.simpleText === 'string') return t.simpleText;
  if (Array.isArray(t.runs)) return t.runs.map((r) => r.text || (r.emoji && r.emoji.emojiId) || '').join('');
  if (typeof t.content === 'string') return t.content;
  return '';
}

function imageUrl(u) {
  if (typeof u !== 'string') return '';
  const url = u.startsWith('//') ? `https:${u}` : u;
  try {
    const host = new URL(url).hostname;
    return /^https:/.test(url) && (host === 'yt3.ggpht.com' || host.endsWith('.ggpht.com')) ? url : '';
  } catch {
    return '';
  }
}

/** Message runs as parts: text, and channel emotes as images. Standard emoji stay text. */
function messageParts(message) {
  const parts = [];
  for (const run of (message && Array.isArray(message.runs) && message.runs) || []) {
    if (typeof run.text === 'string') {
      parts.push({ text: run.text });
      continue;
    }
    const e = run.emoji;
    if (!e) continue;
    const thumbs = (e.image && Array.isArray(e.image.thumbnails) && e.image.thumbnails) || [];
    const url = e.isCustomEmoji ? imageUrl(thumbs[0] && thumbs[0].url) : '';
    const name = (Array.isArray(e.shortcuts) && e.shortcuts[0]) || (e.image && e.image.accessibility && e.image.accessibility.accessibilityData && e.image.accessibility.accessibilityData.label) || e.emojiId || '';
    if (url) parts.push({ emote: String(name), url, url2x: imageUrl(thumbs[1] && thumbs[1].url) || undefined });
    else parts.push({ text: e.isCustomEmoji ? String(name) : String(e.emojiId || name) });
  }
  return parts;
}

function badgesOf(list) {
  const badges = [];
  for (const b of Array.isArray(list) ? list : []) {
    const r = b && b.liveChatAuthorBadgeRenderer;
    if (!r) continue;
    const icon = r.icon && r.icon.iconType;
    if (icon === 'OWNER') badges.push('broadcaster');
    else if (icon === 'MODERATOR') badges.push('moderator');
    else if (icon === 'VERIFIED') badges.push('partner');
    else if (r.customThumbnail) badges.push('member');
  }
  return badges;
}

function userOf(r, name = textOf(r.authorName)) {
  const display = String(name || 'YouTube user').trim();
  return { id: String(r.authorExternalChannelId || ''), login: display.replace(/^@/, '').toLowerCase(), name: display, color: '', badges: badgesOf(r.authorBadges) };
}

function timeOf(r) {
  const us = Number(r && r.timestampUsec);
  return us > 1e15 ? Math.round(us / 1000) : Date.now();
}

class YouTubeNormalizer {
  /** One chat item (a renderer) as zero or more events. */
  item(item) {
    if (!item || typeof item !== 'object') return [];
    const type = Object.keys(item)[0];
    const r = item[type] || {};
    const id = String(r.id || '');
    switch (type) {
      case 'liveChatTextMessageRenderer':
        return [{ kind: 'chat', msgId: id, time: timeOf(r), user: userOf(r), parts: messageParts(r.message), action: false }];
      case 'liveChatPaidMessageRenderer': {
        const user = userOf(r);
        return [this.alert(r, user, 'superchat', 'sent a Super Chat', textOf(r.purchaseAmountText), messageParts(r.message))];
      }
      case 'liveChatPaidStickerRenderer': {
        const user = userOf(r);
        return [this.alert(r, user, 'superchat', 'sent a Super Sticker', textOf(r.purchaseAmountText))];
      }
      case 'liveChatMembershipItemRenderer': {
        const user = userOf(r);
        const header = textOf(r.headerPrimaryText);
        const months = Number((header.match(/(\d+)/) || [])[1]) || 0;
        if (header && months > 1) return [this.alert(r, user, 'resub', `has been a member for ${months} months`, `${months} mo`, messageParts(r.message))];
        return [this.alert(r, user, 'sub', 'became a member', '', messageParts(r.message))];
      }
      case 'liveChatSponsorshipsGiftPurchaseAnnouncementRenderer': {
        const h = (r.header && r.header.liveChatSponsorshipsHeaderRenderer) || {};
        const user = userOf({ ...h, authorExternalChannelId: r.authorExternalChannelId });
        const n = Number((textOf(h.primaryText).match(/(\d+)/) || [])[1]) || 1;
        return [this.alert(r, user, 'giftsub', `gifted ${n} membership${n === 1 ? '' : 's'}`, `×${n}`)];
      }
      case 'giftMessageViewModel': {
        // YouTube gifts (bought with Jewels): "sent Star".
        const user = { id: '', login: '', name: textOf(r.authorName).trim() || 'YouTube user', color: '', badges: [] };
        user.login = user.name.replace(/^@/, '').toLowerCase();
        return [this.alert(r, user, 'gift', textOf(r.text) || 'sent a gift', '')];
      }
      default:
        // Gift membership recipients (the purchase is already one alert), system messages, placeholders.
        return [];
    }
  }

  alert(r, user, type, text, amount, parts = []) {
    return { kind: 'alert', msgId: String(r.id || ''), time: timeOf(r), user, parts, alert: { type, name: user.name, text, amount } };
  }

  /** The actions of one get_live_chat response as events. */
  actions(list) {
    const out = [];
    for (const a of Array.isArray(list) ? list : []) {
      if (!a || typeof a !== 'object') continue;
      try {
        if (a.addChatItemAction) out.push(...this.item(a.addChatItemAction.item));
        else if (a.replaceChatItemAction) out.push(...this.item(a.replaceChatItemAction.replacementItem));
        else if (a.removeChatItemAction) out.push({ kind: 'delete', msgId: String(a.removeChatItemAction.targetItemId || '') });
        else if (a.markChatItemAsDeletedAction) out.push({ kind: 'delete', msgId: String(a.markChatItemAsDeletedAction.targetItemId || '') });
        else if (a.removeChatItemByAuthorAction) out.push({ kind: 'clear', userId: String(a.removeChatItemByAuthorAction.externalChannelId || '') });
        else if (a.markChatItemsByAuthorAsDeletedAction) out.push({ kind: 'clear', userId: String(a.markChatItemsByAuthorAsDeletedAction.externalChannelId || '') });
      } catch {
        // skip an item with an unexpected shape
      }
    }
    return out.filter((ev) => (ev.kind === 'delete' ? ev.msgId : ev.kind === 'clear' ? ev.userId : true));
  }
}

/** The chat continuation and channel of a /next response, or why there isn't one. */
function watchInfo(json) {
  const w = (json && json.contents && json.contents.twoColumnWatchNextResults) || {};
  const lcr = w.conversationBar && w.conversationBar.liveChatRenderer;
  const results = (w.results && w.results.results && w.results.results.contents) || [];
  const secondary = results.find((c) => c && c.videoSecondaryInfoRenderer);
  const owner = secondary && secondary.videoSecondaryInfoRenderer.owner && secondary.videoSecondaryInfoRenderer.owner.videoOwnerRenderer;
  const channelId = (owner && owner.navigationEndpoint && owner.navigationEndpoint.browseEndpoint && owner.navigationEndpoint.browseEndpoint.browseId) || '';
  const cont = lcr && Array.isArray(lcr.continuations) && lcr.continuations[0] && lcr.continuations[0].reloadContinuationData;
  if (!lcr || lcr.isReplay || !cont || !cont.continuation) return { channelId, continuation: '' };
  return { channelId, continuation: String(cont.continuation) };
}

/** The next continuation of a get_live_chat response and how long to wait for it. */
function nextContinuation(lc) {
  const c = lc && Array.isArray(lc.continuations) && lc.continuations[0];
  const d = c && (c.invalidationContinuationData || c.timedContinuationData || c.reloadContinuationData);
  if (!d || !d.continuation) return null;
  const timed = !!c.timedContinuationData;
  const wait = timed ? Math.min(MAX_POLL_MS, Math.max(1000, Number(d.timeoutMs) || POLL_MS)) : POLL_MS;
  return { continuation: String(d.continuation), wait };
}

// ---- connection --------------------------------------------------------------------

/**
 * One YouTube channel (or one stream, for a video link). Emits 'event', 'status'
 * and 'channel' like the other connectors; while the channel isn't live the state
 * is 'waiting' with retryAt set to the next check.
 */
class YouTubeChat extends EventEmitter {
  /**
   * @param {{ channel: string }} source
   * @param {{ fetch?: typeof fetch }} [opts]
   */
  constructor(source, opts = {}) {
    super();
    this.channel = parseChannel(source.channel);
    this.fetch = opts.fetch || ((...args) => fetch(...args));
    this.normalizer = new YouTubeNormalizer();
    this.stopped = true;
    this.gen = 0;
    this.attempt = 0;
    this.timer = null;
    this.connected = false;
    this.seen = new Set();
    this.status = { state: 'connecting', error: '', retryAt: 0 };
  }

  get videoId() {
    return this.channel.startsWith('youtu.be/') ? this.channel.slice(9) : '';
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.gen++;
    clearTimeout(this.timer);
    this.connected = false;
  }

  setStatus(state, error = '', retryAt = 0) {
    this.status = { state, error, retryAt };
    this.emit('status', this.status);
  }

  async post(endpoint, body) {
    const res = await this.fetch(`${API}/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ context: { client: CLIENT }, ...body }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const err = new Error(`YouTube answered ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  /** The video ID of the channel's current live stream, or '' if it isn't live. */
  async findStream() {
    if (this.videoId) return this.videoId;
    const json = await this.post('navigation/resolve_url', { url: liveUrl(this.channel) });
    const ep = (json && json.endpoint) || {};
    if (ep.watchEndpoint && /^[\w-]{11}$/.test(ep.watchEndpoint.videoId || '')) return ep.watchEndpoint.videoId;
    if (ep.browseEndpoint) return '';
    throw new Error(`YouTube channel ${this.channel} wasn't found`);
  }

  async connect() {
    if (this.stopped) return;
    const gen = ++this.gen;
    clearTimeout(this.timer);
    this.connected = false;
    this.setStatus(this.attempt ? 'reconnecting' : 'connecting', this.status.state === 'waiting' ? '' : this.status.error);
    let continuation;
    try {
      const videoId = await this.findStream();
      if (gen !== this.gen) return;
      if (!videoId) {
        this.waitForLive();
        return;
      }
      const info = watchInfo(await this.post('next', { videoId }));
      if (gen !== this.gen) return;
      if (info.channelId) this.emit('channel', { id: info.channelId });
      if (!info.continuation) {
        this.waitForLive();
        return;
      }
      continuation = info.continuation;
    } catch (err) {
      if (gen !== this.gen) return;
      if (/wasn't found/.test(err.message)) this.fail(err.message, { fatal: true });
      else this.fail(`YouTube: ${err.message}`);
      return;
    }
    // The first request returns recent messages, which are skipped: like the other platforms, chat starts now.
    let first;
    let token = liveChatMode(continuation);
    try {
      first = await this.post('live_chat/get_live_chat', { continuation: token });
    } catch (err) {
      if (gen !== this.gen) return;
      if (err.status !== 400 || token === continuation) {
        this.fail(`YouTube: ${err.message}`);
        return;
      }
      // The Live chat switch didn't work: use Top chat.
      token = continuation;
      try {
        first = await this.post('live_chat/get_live_chat', { continuation: token });
      } catch (err2) {
        if (gen === this.gen) this.fail(`YouTube: ${err2.message}`);
        return;
      }
    }
    if (gen !== this.gen) return;
    const lc = first && first.continuationContents && first.continuationContents.liveChatContinuation;
    const next = nextContinuation(lc);
    if (!next) {
      this.waitForLive();
      return;
    }
    for (const ev of this.normalizer.actions(lc.actions)) if (ev.msgId) this.remember(ev.msgId);
    this.connected = true;
    this.attempt = 0;
    this.setStatus('connected');
    this.schedule(gen, next);
  }

  schedule(gen, next) {
    this.timer = setTimeout(() => this.poll(gen, next.continuation), next.wait);
  }

  async poll(gen, continuation) {
    if (gen !== this.gen || this.stopped) return;
    let json;
    try {
      json = await this.post('live_chat/get_live_chat', { continuation });
    } catch (err) {
      if (gen === this.gen) this.fail(`YouTube: ${err.message}`);
      return;
    }
    if (gen !== this.gen) return;
    const lc = json && json.continuationContents && json.continuationContents.liveChatContinuation;
    const next = nextContinuation(lc);
    for (const ev of this.normalizer.actions(lc && lc.actions)) {
      if (ev.msgId && (ev.kind === 'chat' || ev.kind === 'alert')) {
        if (this.seen.has(ev.msgId)) continue;
        this.remember(ev.msgId);
      }
      this.emit('event', ev);
    }
    if (!next) {
      // No continuation: the stream (and its chat) ended.
      this.emit('event', { kind: 'notice', text: `${this.channel.startsWith('youtu.be/') ? 'The' : `${this.channel}'s`} YouTube live stream ended` });
      this.waitForLive();
      return;
    }
    this.schedule(gen, next);
  }

  remember(id) {
    this.seen.add(id);
    if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.values().next().value);
  }

  waitForLive() {
    this.gen++;
    clearTimeout(this.timer);
    this.connected = false;
    if (this.stopped) return;
    this.attempt = 0;
    const at = Date.now() + OFFLINE_RETRY_MS;
    this.setStatus('waiting', this.videoId ? "This stream isn't live" : `${this.channel} isn't live on YouTube`, at);
    this.timer = setTimeout(() => this.connect(), OFFLINE_RETRY_MS);
  }

  fail(error, { fatal = false } = {}) {
    this.gen++;
    clearTimeout(this.timer);
    this.connected = false;
    if (this.stopped) return;
    if (fatal) {
      this.setStatus('error', error);
      return;
    }
    const base = Math.min(MAX_BACKOFF_MS, 2000 * 2 ** this.attempt);
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this.attempt++;
    this.setStatus('reconnecting', error, Date.now() + delay);
    this.timer = setTimeout(() => this.connect(), delay);
  }
}

module.exports = { YouTubeChat, YouTubeNormalizer, parseChannel, normalizeSource, liveChatMode, liveUrl, watchInfo, messageParts };
