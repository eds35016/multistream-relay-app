'use strict';

/**
 * 7TV emotes (https://7tv.app). Loads the global emote set and each channel's
 * set from 7TV's public API, and swaps emote names in chat text for images.
 */

const API = 'https://7tv.io/v3';
const CDN = 'https://cdn.7tv.app/emote/';
const GLOBAL_TTL_MS = 60 * 60_000;
const CHANNEL_TTL_MS = 10 * 60_000;
const RETRY_AFTER_FAILURE_MS = 60_000;
const ZERO_WIDTH = 256; // emote data flag: drawn on top of the previous emote

/** Converts a 7TV emote set into Map(name -> { url, url2x, zeroWidth }). */
function emoteMap(set) {
  const map = new Map();
  for (const e of (set && Array.isArray(set.emotes) && set.emotes) || []) {
    if (!e || typeof e.name !== 'string' || !e.name || /\s/.test(e.name)) continue;
    const id = e.data && typeof e.data.id === 'string' ? e.data.id : e.id;
    if (typeof id !== 'string' || !/^[0-9A-Za-z]+$/.test(id)) continue;
    const flags = (e.data && Number(e.data.flags)) || 0;
    map.set(e.name, { url: `${CDN}${id}/1x.webp`, url2x: `${CDN}${id}/2x.webp`, zeroWidth: (flags & ZERO_WIDTH) !== 0 });
  }
  return map;
}

/**
 * Replaces 7TV emote names in the text parts of a message. Twitch's own emotes
 * are already separate parts, so they always win over a 7TV emote of the same name.
 * @param {object[]} parts
 * @param {Map[]} maps looked up in order (channel first, then global)
 */
function applyEmotes(parts, maps) {
  const active = maps.filter((m) => m && m.size);
  if (!active.length || !Array.isArray(parts)) return parts;
  const out = [];
  let changed = false;
  for (const part of parts) {
    if (part.emote || !part.text) {
      out.push(part);
      continue;
    }
    let buf = '';
    for (const token of part.text.split(/(\s+)/)) {
      let emote = null;
      if (token && !/^\s/.test(token)) {
        for (const m of active) {
          emote = m.get(token);
          if (emote) break;
        }
      }
      if (!emote) {
        buf += token;
        continue;
      }
      changed = true;
      if (buf) out.push({ text: buf });
      buf = '';
      out.push({ emote: token, url: emote.url, url2x: emote.url2x, zeroWidth: emote.zeroWidth || undefined, provider: '7tv' });
    }
    if (buf) out.push({ text: buf });
  }
  return changed ? out : parts;
}

class SevenTv {
  /** @param {{ fetch?: typeof fetch, now?: () => number }} [opts] */
  constructor({ fetch = globalThis.fetch, now = Date.now } = {}) {
    this.fetch = fetch;
    this.now = now;
    this.cache = new Map(); // key -> { at, map, pending }
  }

  async get(key, url, ttl) {
    const hit = this.cache.get(key);
    if (hit && hit.pending) return hit.pending;
    if (hit && this.now() < hit.expires) return hit.map;
    const previous = hit ? hit.map : new Map();
    const pending = (async () => {
      try {
        const res = await this.fetch(url, { headers: { accept: 'application/json' } });
        if (res.status === 404) return { map: new Map(), ok: true }; // channel has no 7TV account
        if (!res.ok) throw new Error(`7TV returned HTTP ${res.status}`);
        const body = await res.json();
        return { map: emoteMap(body && body.emote_set !== undefined ? body.emote_set : body), ok: true };
      } catch {
        return { map: previous, ok: false }; // keep what we had
      }
    })();
    const entry = { expires: 0, map: previous, pending: pending.then((r) => r.map) };
    this.cache.set(key, entry);
    const { map, ok } = await pending;
    // Failures are retried after a minute instead of waiting for the full TTL.
    this.cache.set(key, { expires: this.now() + (ok ? ttl : RETRY_AFTER_FAILURE_MS), map, pending: null });
    return map;
  }

  globalEmotes() {
    return this.get('global', `${API}/emote-sets/global`, GLOBAL_TTL_MS);
  }

  /** @param {'twitch'|'kick'|'youtube'} platform @param {string} userId the platform's numeric user id */
  channelEmotes(platform, userId) {
    if (!/^[\w-]+$/.test(String(userId))) return Promise.resolve(new Map());
    return this.get(`${platform}:${userId}`, `${API}/users/${platform}/${userId}`, CHANNEL_TTL_MS);
  }
}

module.exports = { SevenTv, applyEmotes, emoteMap };
