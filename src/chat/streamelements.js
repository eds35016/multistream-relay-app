'use strict';

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');

/**
 * Alerts from a StreamElements account, through StreamElements' official
 * realtime API (Astro, https://docs.streamelements.com/websockets). This is the
 * same activity feed the StreamElements overlays use, so it includes follows,
 * which the anonymous chat connections can't see.
 *
 * A StreamElements source replaces the chat-derived alerts of the platforms it
 * covers (see REPLACED_ALERTS), so the same sub doesn't show twice.
 */

const ASTRO_URL = 'wss://astro.streamelements.com';
const TOPIC = 'channel.activities';
const WELCOME_TIMEOUT_MS = 15_000;
const MAX_BACKOFF_MS = 30_000;

/**
 * Streaming platforms a StreamElements channel can belong to: the `provider`
 * values of channel.activities that are platforms. The other providers in
 * StreamElements' docs (StreamElements itself for tips, merch stores such as
 * fourthwall and represent, and other integrations) are services, and their
 * activities belong to the source's platform.
 */
const PROVIDERS = [
  { id: 'twitch', name: 'Twitch' },
  { id: 'kick', name: 'Kick' },
  { id: 'youtube', name: 'YouTube' },
  { id: 'x', name: 'X' },
];

/** Alert types that StreamElements delivers, and that are dropped from the chat connections of covered platforms. */
const REPLACED_ALERTS = ['sub', 'resub', 'giftsub', 'bits', 'raid', 'follow', 'superchat'];

function tokenType(token) {
  return /^eyJ[\w-]*\.[\w-]+\.[\w-]*$/.test(token) ? 'jwt' : 'apikey';
}

/**
 * Validates a source from the add/edit form.
 * @param {{ channel?: string, token?: string, covers?: string[] }} input
 * @param {{ options: object, hasSecret: boolean } | null} prev  the saved source, when editing
 */
function normalizeSource(input, prev) {
  const covers = [...new Set((Array.isArray(input.covers) ? input.covers : []).map(String))].filter((id) => PROVIDERS.some((p) => p.id === id));
  if (!covers.length) throw new Error('Choose which platforms’ alerts should come from StreamElements');
  // Each StreamElements channel (Twitch, Kick, ...) has its own token, so people often add one source per platform.
  const fallback = covers.length === 1 ? `StreamElements ${PROVIDERS.find((p) => p.id === covers[0]).name}` : 'StreamElements';
  const channel = String(input.channel || '').trim().replace(/\s+/g, ' ').slice(0, 40) || fallback;
  const token = String(input.token || '').trim();
  if (token) {
    if (!/^[\x21-\x7e]{16,4096}$/.test(token)) throw new Error("That doesn't look like a StreamElements token. Copy the JWT token from your StreamElements dashboard.");
    return { channel, options: { covers, tokenType: tokenType(token) }, secret: token };
  }
  if (prev && prev.hasSecret) return { channel, options: { covers, tokenType: (prev.options && prev.options.tokenType) || 'jwt' } };
  throw new Error('Paste your StreamElements JWT token');
}

/** Which platforms' alerts a saved source takes over. */
function coveredPlatforms(source) {
  return (source.options && Array.isArray(source.options.covers) ? source.options.covers : []).filter((id) => PROVIDERS.some((p) => p.id === id));
}

// ---- normalisation ---------------------------------------------------------------

function plural(n, word) {
  return `${n} ${word}${Number(n) === 1 ? '' : 's'}`;
}

function tierName(tier) {
  const t = String(tier || '').toLowerCase();
  if (t === 'prime') return 'Prime';
  if (t === '2000') return 'Tier 2';
  if (t === '3000') return 'Tier 3';
  if (t === '1000') return 'Tier 1';
  return '';
}

function money(amount, currency) {
  const cur = /^[A-Z]{3}$/.test(String(currency || '')) ? currency : 'USD';
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur }).format(amount);
  } catch {
    return `${amount} ${cur}`;
  }
}

/**
 * Turns one channel.activities message into an alert event, or null.
 * The event's platform is the provider (twitch, kick, youtube, x) the activity
 * happened on. Activities from services (a StreamElements tip, a merch order)
 * belong to the first covered platform.
 */
function activityToEvent(msg, covers) {
  const a = (msg && msg.data) || {};
  const d = a.data || {};
  const provider = String(a.provider || '').toLowerCase();
  const isPlatform = PROVIDERS.some((p) => p.id === provider);
  if (isPlatform && !covers.includes(provider)) return null;
  const platform = isPlatform ? provider : covers[0] || 'twitch';
  const name = String(d.displayName || d.username || 'Someone');
  const user = { id: d.providerId != null ? String(d.providerId) : '', login: String(d.username || name).toLowerCase(), name, color: '', badges: [] };
  const parts = d.message ? [{ text: String(d.message) }] : [];
  const amount = Number(d.amount) || 0;
  const time = Date.parse(a.createdAt || msg.ts) || Date.now();
  const alert = (type, text, amt = '', who = name) => ({
    kind: 'alert',
    platform,
    time,
    user: who === name ? user : { id: '', login: String(who).toLowerCase(), name: String(who), color: '', badges: [] },
    parts,
    alert: { type, name: String(who), text, amount: amt },
  });
  const tier = tierName(d.tier);
  switch (a.type) {
    case 'follow':
    case 'follower':
      return alert('follow', 'followed');
    case 'subscriber': {
      // On YouTube a subscriber is a (free) channel subscription, YouTube's follow; paid members are 'sponsor'.
      if (platform === 'youtube') return alert('follow', 'subscribed');
      // Each sub of a community gift also arrives on its own; the communityGiftPurchase announces them together.
      if (d.isCommunityGift || d.communityGifted || d.bulkGifted) return null;
      if (d.gifted && d.sender) return alert('giftsub', `gifted a ${tier ? `${tier} ` : ''}sub to ${name}`, '', d.sender);
      const how = tier === 'Prime' ? ' with Prime' : tier ? ` at ${tier}` : '';
      if (amount > 1) return alert('resub', `resubscribed${how}`, `${amount} mo`);
      return alert('sub', `subscribed${how}`);
    }
    case 'communityGiftPurchase': {
      const n = amount || 1;
      return alert('giftsub', `gifted ${plural(n, `${tier ? `${tier} ` : ''}sub`)} to the community`, `×${n}`, d.sender || name);
    }
    case 'cheer':
      return alert('bits', `cheered ${plural(amount, 'bit')}`, String(amount));
    case 'tip': {
      const m = money(amount, d.currency);
      return alert('tip', `tipped ${m}`, m);
    }
    case 'superchat': {
      const m = money(amount, d.currency);
      return alert('superchat', `sent a Super Chat of ${m}`, m);
    }
    case 'raid':
      return alert('raid', `is raiding with ${plural(amount, 'viewer')}`, String(amount));
    case 'host':
      return alert('raid', `is hosting with ${plural(amount, 'viewer')}`, String(amount));
    case 'sponsor':
      return alert('sub', amount > 1 ? `has been a member for ${amount} months` : 'became a member', amount > 1 ? `${amount} mo` : '');
    case 'redemption':
    case 'channelPointsRedemption': {
      const item = d.itemName || d.redemption || d.item || d.title;
      return alert('reward', item ? `redeemed ${item}` : 'redeemed a reward');
    }
    case 'merch':
    case 'purchase':
      return alert('tip', 'bought merch');
    case 'charityCampaignDonation': {
      const m = money(amount, d.currency);
      return alert('tip', `donated ${m} to charity`, m);
    }
    default:
      return null;
  }
}

// ---- connection --------------------------------------------------------------------

/**
 * One StreamElements account. Emits 'event' and 'status' like the chat connectors.
 */
class StreamElementsAlerts extends EventEmitter {
  /**
   * @param {{ channel: string, secret?: string, options?: { covers?: string[], tokenType?: string } }} source
   * @param {{ WebSocketImpl?: typeof WebSocket, url?: string }} [opts]
   */
  constructor(source, opts = {}) {
    super();
    this.channel = source.channel;
    this.token = source.secret || '';
    if (!this.token) throw new Error("The saved StreamElements token can't be read on this computer. Edit this source and paste the token again.");
    this.tokenType = (source.options && source.options.tokenType) || tokenType(this.token);
    this.covers = coveredPlatforms(source);
    if (!this.covers.length) this.covers = ['twitch'];
    this.WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket;
    this.url = opts.url || ASTRO_URL;
    this.ws = null;
    this.stopped = true;
    this.attempt = 0;
    this.nonce = '';
    this.subscribed = false;
    this.reconnectToken = '';
    this.seen = new Set();
    this.retryTimer = null;
    this.welcomeTimer = null;
    this.status = { state: 'connecting', error: '', retryAt: 0 };
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.welcomeTimer);
    this.closeSocket();
  }

  setStatus(state, error = '', retryAt = 0) {
    this.status = { state, error, retryAt };
    this.emit('status', this.status);
  }

  connect() {
    if (this.stopped) return;
    this.subscribed = false;
    this.setStatus(this.attempt ? 'reconnecting' : 'connecting', this.status.error);
    const url = this.reconnectToken ? `${this.url}?reconnect_token=${encodeURIComponent(this.reconnectToken)}` : this.url;
    this.reconnectToken = '';
    let ws;
    try {
      ws = new this.WebSocketImpl(url);
    } catch (err) {
      this.fail(`Can't connect to StreamElements: ${err.message}`);
      return;
    }
    this.ws = ws;
    this.welcomeTimer = setTimeout(() => this.fail("StreamElements didn't respond"), WELCOME_TIMEOUT_MS);
    ws.onmessage = (e) => {
      if (this.ws === ws) this.onMessage(String(e.data));
    };
    ws.onerror = () => {}; // followed by close
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.fail(this.subscribed ? 'Disconnected from StreamElements' : 'Could not connect to StreamElements');
    };
  }

  onMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'welcome':
        this.subscribe();
        return;
      case 'response':
        this.onResponse(msg);
        return;
      case 'message':
        if (msg.topic === TOPIC) this.onActivity(msg);
        return;
      case 'reconnect':
        // StreamElements is restarting a server; the token lets us resume where we were.
        this.reconnectToken = String((msg.data && msg.data.reconnect_token) || '');
        this.fail('StreamElements asked to reconnect', { immediate: true });
        return;
      default:
        return;
    }
  }

  subscribe() {
    this.nonce = crypto.randomUUID();
    this.send({ type: 'subscribe', nonce: this.nonce, data: { topic: TOPIC, token: this.token, token_type: this.tokenType } });
  }

  onResponse(msg) {
    if (msg.nonce && msg.nonce !== this.nonce) return;
    const error = msg.error || (msg.data && msg.data.error) || '';
    const detail = (msg.data && msg.data.message) || '';
    if (error && !/already/i.test(`${error} ${detail}`)) {
      if (error === 'rate_limit_exceeded') {
        this.fail('StreamElements is limiting requests');
      } else if (error === 'err_unauthorized') {
        this.fail('StreamElements rejected the token. Copy it again from your StreamElements dashboard (it changes when you reset it).', { fatal: true });
      } else {
        this.fail(`StreamElements refused the alert feed (${detail || error})`, { fatal: true });
      }
      return;
    }
    this.subscribed = true;
    clearTimeout(this.welcomeTimer);
    this.attempt = 0;
    this.setStatus('connected');
  }

  onActivity(msg) {
    if (msg.id) {
      if (this.seen.has(msg.id)) return;
      this.seen.add(msg.id);
      if (this.seen.size > 300) this.seen.delete(this.seen.values().next().value);
    }
    let ev;
    try {
      ev = activityToEvent(msg, this.covers);
    } catch {
      return;
    }
    if (ev) this.emit('event', ev);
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

  fail(error, { immediate = false, fatal = false } = {}) {
    clearTimeout(this.welcomeTimer);
    clearTimeout(this.retryTimer);
    this.subscribed = false;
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

module.exports = { StreamElementsAlerts, activityToEvent, normalizeSource, coveredPlatforms, tokenType, PROVIDERS, REPLACED_ALERTS, ASTRO_URL };
