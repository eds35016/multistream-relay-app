'use strict';

// Kick, TikTok and StreamElements sources, and how the manager and config store handle them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const kick = require('../src/chat/kick');
const se = require('../src/chat/streamelements');
const tiktok = require('../src/chat/tiktok');
const { ChatManager } = require('../src/chat/chat-manager');
const { ConfigStore } = require('../src/main/config-store');

const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 5) => {
  for (let i = 0; i < n; i++) await tick();
};

/** A WebSocket whose server side speaks JSON. */
class JsonSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.readyState = 0;
    JsonSocket.all.push(this);
    setImmediate(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      if (this.onopen) this.onopen();
    });
  }

  send(s) {
    this.sent.push(JSON.parse(s));
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setImmediate(() => this.onclose && this.onclose({ code: 1000, reason: '' }));
  }

  /** Server -> client; several messages in one frame are newline-separated. */
  push(...msgs) {
    this.onmessage({ data: msgs.map((m) => (typeof m === 'string' ? m : JSON.stringify(m))).join('\n') });
  }

  drop() {
    this.readyState = 3;
    this.onclose({ code: 1006, reason: '' });
  }
}
JsonSocket.all = [];

// ---- Kick: channel info -------------------------------------------------------------------

const KICK_CHANNEL_JSON = JSON.stringify({
  id: 668,
  user_id: 676,
  slug: 'some-streamer',
  playback_url: 'https://example.invalid',
  chatroom: { id: 668001, chatable_type: 'App\\Models\\Channel', channel_id: 668, chat_mode: 'public' },
  user: { id: 676, username: 'Some_Streamer' },
});

test('Kick channel names and pasted channel info are understood', () => {
  assert.equal(kick.parseChannel('https://kick.com/Some-Streamer'), 'some-streamer');
  assert.equal(kick.parseChannel('@name'), 'name');
  assert.throws(() => kick.parseChannel('two words'), /Kick channel name/);

  assert.deepEqual(kick.parseChannelInfo(KICK_CHANNEL_JSON), { chatroomId: '668001', channelId: '668', userId: '676', slug: 'some-streamer' });
  // A partial copy still works, and a bare number is taken as the chatroom id.
  const partial = KICK_CHANNEL_JSON.slice(0, KICK_CHANNEL_JSON.indexOf('"user":'));
  assert.equal(kick.parseChannelInfo(partial).chatroomId, '668001');
  assert.deepEqual(kick.parseChannelInfo(' 4242 '), { chatroomId: '4242', channelId: '', userId: '', slug: '' });
  assert.throws(() => kick.parseChannelInfo('Request blocked by security policy.'), /security check/);
  assert.throws(() => kick.parseChannelInfo('{"hello":1}'), /Could not find the chatroom/);
});

test('Kick sources need channel info that matches the channel, and keep it when editing', () => {
  const src = kick.normalizeSource({ channel: 'some_streamer', info: KICK_CHANNEL_JSON }, null);
  assert.deepEqual(src, { channel: 'some-streamer', options: { chatroomId: '668001', channelId: '668', userId: '676' } });
  assert.throws(() => kick.normalizeSource({ channel: 'someoneelse', info: KICK_CHANNEL_JSON }, null), /kick\.com\/some-streamer, not kick\.com\/someoneelse/);
  assert.throws(() => kick.normalizeSource({ channel: 'x', info: '' }, null), /kick\.com\/api\/v2\/channels\/x/);
  assert.deepEqual(kick.normalizeSource({ channel: 'some-streamer', info: '' }, src), src);
});

// ---- Kick: events ----------------------------------------------------------------------------

test('Kick chat messages keep emotes, badges, colour and replies', () => {
  const n = new kick.KickNormalizer();
  const [ev] = n.toEvents('ChatMessageEvent', {
    id: 'abc-1',
    type: 'reply',
    content: 'hi [emote:37226:KEKW] there',
    created_at: '2026-12-01T10:00:00Z',
    sender: { id: 9, username: 'Viewer_1', slug: 'viewer-1', identity: { color: '#E9113C', badges: [{ type: 'moderator', text: 'Moderator' }, { type: 'og' }, { type: 'mystery' }] } },
    metadata: { original_sender: { username: 'Other' }, original_message: { content: 'look [emote:1:Wave]' } },
  });
  assert.equal(ev.kind, 'chat');
  assert.equal(ev.msgId, 'abc-1');
  assert.equal(ev.time, Date.parse('2026-12-01T10:00:00Z'));
  assert.deepEqual(ev.user, { id: '9', login: 'viewer-1', name: 'Viewer_1', color: '#E9113C', badges: ['moderator', 'og'] });
  assert.deepEqual(ev.parts, [{ text: 'hi ' }, { emote: 'KEKW', url: 'https://files.kick.com/emotes/37226/fullsize' }, { text: ' there' }]);
  assert.deepEqual(ev.reply, { name: 'Other', text: 'look Wave' });
});

test('Kick subs, gifts, hosts, Kicks, rewards and moderation become the right events', () => {
  const n = new kick.KickNormalizer();
  const a = (name, data) => n.toEvents(name, data).map((e) => (e.kind === 'alert' ? [e.alert.type, e.alert.name, e.alert.text, e.alert.amount] : e));
  assert.deepEqual(a('SubscriptionEvent', { username: 'A', months: 1 }), [['sub', 'A', 'subscribed', '']]);
  assert.deepEqual(a('SubscriptionEvent', { username: 'A', months: 7 }), [['resub', 'A', 'resubscribed', '7 mo']]);
  assert.deepEqual(a('GiftedSubscriptionsEvent', { gifter_username: 'G', gifted_usernames: ['x', 'y', 'z'] }), [['giftsub', 'G', 'gifted 3 subs to the community', '×3']]);
  assert.deepEqual(a('GiftedSubscriptionsEvent', { gifter_username: 'G', gifted_usernames: ['x'] }), [['giftsub', 'G', 'gifted a sub to x', '']]);
  assert.deepEqual(a('StreamHostEvent', { host_username: 'H', number_viewers: 12 }), [['raid', 'H', 'is hosting with 12 viewers', '12']]);
  assert.deepEqual(a('KicksGifted', { message: 'gg', sender: { id: 5, username: 'K' }, gift: { name: 'Rage Quit', amount: 100 } }), [['kicks', 'K', 'sent Rage Quit', '100 Kicks']]);
  assert.deepEqual(a('RewardRedeemedEvent', { username: 'R', reward_title: 'Hydrate', user_input: '' }), [['reward', 'R', 'redeemed Hydrate', '']]);
  assert.deepEqual(a('FollowersUpdated', { followersCount: 10, followed: true, username: null }), [], 'guests get no follower names');
  assert.deepEqual(n.toEvents('MessageDeletedEvent', { message: { id: 'abc-1' } }), [{ kind: 'delete', msgId: 'abc-1' }]);
  assert.deepEqual(n.toEvents('UserBannedEvent', { user: { id: 9, slug: 'viewer-1' }, permanent: false }), [{ kind: 'clear', userId: '9', login: 'viewer-1' }]);
  assert.deepEqual(n.toEvents('UserBannedEvent', { user: {} }), [], 'a ban without a user never clears the whole chat');
  assert.deepEqual(n.toEvents('PinnedMessageCreatedEvent', {}), []);
});

// ---- Kick: connection -------------------------------------------------------------------------

function kickFetch(calls, { url = 'wss://realtime.us-west-2.platform.kick.com/connection/websocket', status = 200 } = {}) {
  let n = 0;
  return async (u, init) => {
    calls.push({ url: u, body: JSON.parse(init.body) });
    if (status !== 200) return { ok: false, status, json: async () => ({}) };
    if (u.endsWith('/realtime/connection')) return { ok: true, status, json: async () => ({ data: { connections: [{ provider: 'centrifugo', credentials: { url } }], mode: 'websocket' } }) };
    if (u.endsWith('/realtime/auth/connection')) return { ok: true, status, json: async () => ({ data: { token: `jwt-${++n}` } }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

function kickConn(calls, fetchOpts) {
  JsonSocket.all = [];
  const conn = new kick.KickChat({ channel: 'some-streamer', options: { chatroomId: '668001', channelId: '668', userId: '676' } }, { fetch: kickFetch(calls, fetchOpts), WebSocketImpl: JsonSocket });
  const statuses = [];
  const events = [];
  const channels = [];
  conn.on('status', (s) => statuses.push(s));
  conn.on('event', (e) => events.push(e));
  conn.on('channel', (c) => channels.push(c));
  return { conn, statuses, events, channels };
}

const kickPush = (channel, event, data) => ({ push: { channel, pub: { data: { event: `App\\Events\\${event}`, data: JSON.stringify(data) } } } });

test('Kick connector gets a guest token, subscribes, answers pings and emits each event once', async (t) => {
  const calls = [];
  const { conn, statuses, events, channels } = kickConn(calls);
  t.after(() => conn.stop());
  conn.start();
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.client.type, 'web');
  assert.equal(calls[1].body.client_id, calls[0].body.client.id, 'the token is for the same client id');
  const ws = JsonSocket.all[0];
  assert.equal(ws.url, 'wss://realtime.us-west-2.platform.kick.com/connection/websocket');
  await settle();
  assert.deepEqual(ws.sent[0], { connect: { token: 'jwt-1', name: 'js' }, id: 1 });

  ws.push({ id: 1, connect: { client: 'c', version: '6', expires: true, ttl: 2700, ping: 25, pong: true } });
  assert.deepEqual(
    ws.sent.slice(1).map((m) => m.subscribe.channel),
    ['chatrooms.668001.v2', 'channel.668', 'channel_668'],
  );
  ws.push({ id: 2, subscribe: {} }, { id: 3, subscribe: {} }, { id: 4, error: { code: 103, message: 'permission denied' } });
  assert.equal(statuses.at(-1).state, 'connected', 'an optional channel failing does not matter');
  assert.deepEqual(channels, [{ id: '676' }], 'the Kick user id is announced for 7TV');

  ws.push({});
  assert.deepEqual(ws.sent.at(-1), {}, 'ping answered with pong');

  const msg = { id: 'm1', type: 'message', content: 'hello', sender: { id: 1, username: 'A', slug: 'a', identity: { badges: [] } } };
  const kicks = { message: '', sender: { id: 2, username: 'B' }, gift: { name: 'Hype', amount: 50 } };
  ws.push(kickPush('chatrooms.668001.v2', 'ChatMessageEvent', msg), kickPush('channel.668', 'KicksGifted', kicks));
  ws.push(kickPush('channel_668', 'KicksGifted', kicks)); // the same gift on a second channel
  assert.deepEqual(
    events.map((e) => (e.kind === 'chat' ? `chat:${e.msgId}` : `${e.alert.type}:${e.alert.name}`)),
    ['chat:m1', 'kicks:B'],
  );
});

test('Kick connector reconnects after a drop and treats a refused chatroom as an error', async (t) => {
  const calls = [];
  const { conn, statuses } = kickConn(calls);
  t.after(() => conn.stop());
  conn.start();
  await settle(8);
  const ws = JsonSocket.all[0];
  ws.push({ id: 1, connect: {} });
  ws.push({ id: 2, subscribe: {} });
  assert.equal(statuses.at(-1).state, 'connected');
  ws.drop();
  assert.equal(statuses.at(-1).state, 'reconnecting');
  assert.match(statuses.at(-1).error, /Disconnected from Kick chat/);
  assert.ok(statuses.at(-1).retryAt > Date.now());

  const refused = kickConn([]);
  t.after(() => refused.conn.stop());
  refused.conn.start();
  await settle(8);
  const ws2 = JsonSocket.all[0];
  ws2.push({ id: 1, connect: {} });
  ws2.push({ id: 2, error: { code: 102, message: 'unknown channel' } });
  assert.equal(refused.statuses.at(-1).state, 'error');
  assert.match(refused.statuses.at(-1).error, /chatroom 668001/);
});

test('Kick connector only connects to kick.com servers and reports HTTP failures', async (t) => {
  const odd = kickConn([], { url: 'wss://evil.example.com/socket' });
  t.after(() => odd.conn.stop());
  odd.conn.start();
  await settle();
  assert.equal(JsonSocket.all.length, 0);
  assert.equal(odd.statuses.at(-1).state, 'reconnecting');
  assert.match(odd.statuses.at(-1).error, /chat server/);

  const down = kickConn([], { status: 503 });
  t.after(() => down.conn.stop());
  down.conn.start();
  await settle();
  assert.match(down.statuses.at(-1).error, /HTTP 503/);
});

// ---- StreamElements -----------------------------------------------------------------------------

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJjaGFubmVsIjoiYWJjIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ';

test('StreamElements sources need a token and at least one covered platform', () => {
  assert.deepEqual(se.normalizeSource({ token: JWT, covers: ['twitch', 'kick', 'myspace'] }, null), {
    channel: 'StreamElements',
    options: { covers: ['twitch', 'kick'], tokenType: 'jwt' },
    secret: JWT,
  });
  const single = se.normalizeSource({ token: 'abcdefghijklmnopqrstu', covers: ['kick'] }, null);
  assert.equal(single.options.tokenType, 'apikey');
  assert.equal(single.channel, 'StreamElements Kick', 'a one-platform source is named after it, so a second one fits');
  assert.throws(() => se.normalizeSource({ token: JWT, covers: [] }, null), /Choose which platforms/);
  assert.throws(() => se.normalizeSource({ covers: ['twitch'] }, null), /Paste your StreamElements JWT/);
  assert.throws(() => se.normalizeSource({ token: 'short', covers: ['twitch'] }, null), /doesn't look like/);
  // Editing without a new token keeps the saved one (secret undefined).
  const kept = se.normalizeSource({ channel: 'Main', covers: ['kick'] }, { options: { tokenType: 'jwt' }, hasSecret: true });
  assert.deepEqual(kept, { channel: 'Main', options: { covers: ['kick'], tokenType: 'jwt' } });
});

test('StreamElements activities become alerts on the platform they happened on', () => {
  const act = (type, data, provider = 'twitch') => se.activityToEvent({ id: 'x', data: { type, provider, data } }, ['twitch', 'kick']);
  const show = (ev) => ev && [ev.platform, ev.alert.type, ev.alert.name, ev.alert.text, ev.alert.amount];
  assert.deepEqual(show(act('follow', { displayName: 'Fan' })), ['twitch', 'follow', 'Fan', 'followed', '']);
  assert.deepEqual(show(act('subscriber', { displayName: 'S', amount: 1, tier: '1000' })), ['twitch', 'sub', 'S', 'subscribed at Tier 1', '']);
  assert.deepEqual(show(act('subscriber', { displayName: 'S', amount: 14, tier: 'prime' })), ['twitch', 'resub', 'S', 'resubscribed with Prime', '14 mo']);
  assert.deepEqual(show(act('subscriber', { displayName: 'Lucky', gifted: true, sender: 'Santa', tier: '2000' })), ['twitch', 'giftsub', 'Santa', 'gifted a Tier 2 sub to Lucky', '']);
  assert.equal(act('subscriber', { displayName: 'Lucky', gifted: true, sender: 'Santa', isCommunityGift: true }), null, 'announced by the community gift');
  assert.deepEqual(show(act('communityGiftPurchase', { displayName: 'Santa', amount: 5, tier: '1000' })), ['twitch', 'giftsub', 'Santa', 'gifted 5 Tier 1 subs to the community', '×5']);
  assert.deepEqual(show(act('cheer', { displayName: 'B', amount: 500, message: 'Cheer500 nice' })), ['twitch', 'bits', 'B', 'cheered 500 bits', '500']);
  assert.deepEqual(show(act('tip', { displayName: 'T', amount: 5, currency: 'EUR' })), ['twitch', 'tip', 'T', 'tipped €5.00', '€5.00']);
  assert.deepEqual(show(act('raid', { displayName: 'R', amount: 42 })), ['twitch', 'raid', 'R', 'is raiding with 42 viewers', '42']);
  assert.deepEqual(show(act('subscriber', { displayName: 'K', amount: 1 }, 'kick')), ['kick', 'sub', 'K', 'subscribed', '']);
  assert.equal(act('follow', { displayName: 'Y' }, 'youtube'), null, 'platforms the source does not cover are ignored');
  assert.equal(act('somethingNew', { displayName: 'Z' }), null);
  assert.deepEqual(act('cheer', { displayName: 'B', amount: 1, message: 'hi' }).parts, [{ text: 'hi' }]);
  assert.deepEqual(show(act('follower', { displayName: 'F' }, 'kick')), ['kick', 'follow', 'F', 'followed', '']);
});

test('StreamElements YouTube and X activities, and activities from services', () => {
  const act = (type, data, provider) => se.activityToEvent({ id: 'x', data: { type, provider, data } }, ['youtube', 'x']);
  const show = (ev) => ev && [ev.platform, ev.alert.type, ev.alert.name, ev.alert.text, ev.alert.amount];
  assert.deepEqual(show(act('subscriber', { displayName: 'Viewer' }, 'youtube')), ['youtube', 'follow', 'Viewer', 'subscribed', ''], 'a YouTube subscriber is a follow');
  assert.deepEqual(show(act('sponsor', { displayName: 'M', amount: 1 }, 'youtube')), ['youtube', 'sub', 'M', 'became a member', '']);
  assert.deepEqual(show(act('superchat', { displayName: 'SC', amount: 10, currency: 'USD' }, 'youtube')), ['youtube', 'superchat', 'SC', 'sent a Super Chat of $10.00', '$10.00']);
  assert.deepEqual(show(act('follow', { displayName: 'XFan' }, 'x')), ['x', 'follow', 'XFan', 'followed', '']);
  // Tips through StreamElements and merch orders come from services, not platforms: they belong to the source's first platform.
  assert.deepEqual(show(act('tip', { displayName: 'T', amount: 3, currency: 'USD' }, 'StreamElements')), ['youtube', 'tip', 'T', 'tipped $3.00', '$3.00']);
  assert.deepEqual(show(act('merch', { displayName: 'Buyer' }, 'fourthwall')), ['youtube', 'tip', 'Buyer', 'bought merch', '']);
  assert.equal(act('follow', { displayName: 'K' }, 'kick'), null, 'platforms the source does not cover are ignored');
  assert.deepEqual(se.PROVIDERS.map((p) => p.id), ['twitch', 'kick', 'youtube', 'x']);
});

function seConn(source = { channel: 'StreamElements', secret: JWT, options: { covers: ['twitch'], tokenType: 'jwt' } }) {
  JsonSocket.all = [];
  const conn = new se.StreamElementsAlerts(source, { WebSocketImpl: JsonSocket, url: 'wss://astro.test' });
  const statuses = [];
  const events = [];
  conn.on('status', (s) => statuses.push(s));
  conn.on('event', (e) => events.push(e));
  return { conn, statuses, events };
}

test('StreamElements connector subscribes with the token and emits activities once', async (t) => {
  const { conn, statuses, events } = seConn();
  t.after(() => conn.stop());
  conn.start();
  await settle();
  const ws = JsonSocket.all[0];
  ws.push({ type: 'welcome', data: { client_id: 'c1' } });
  const sub = ws.sent[0];
  assert.equal(sub.type, 'subscribe');
  assert.deepEqual(sub.data, { topic: 'channel.activities', token: JWT, token_type: 'jwt' });
  ws.push({ type: 'response', nonce: sub.nonce, data: { message: 'successfully subscribed to topic' } });
  assert.equal(statuses.at(-1).state, 'connected');
  const activity = { id: 'a1', type: 'message', topic: 'channel.activities', data: { type: 'follow', provider: 'twitch', data: { displayName: 'Fan' } } };
  ws.push(activity);
  ws.push(activity);
  assert.equal(events.length, 1);
  assert.equal(events[0].platform, 'twitch');
});

test('StreamElements connector stops on a rejected token and resumes after a server restart', async (t) => {
  const bad = seConn();
  t.after(() => bad.conn.stop());
  bad.conn.start();
  await settle();
  const ws = JsonSocket.all[0];
  ws.push({ type: 'welcome', data: {} });
  ws.push({ type: 'response', nonce: ws.sent[0].nonce, error: 'err_unauthorized', data: { message: 'invalid token' } });
  assert.equal(bad.statuses.at(-1).state, 'error');
  assert.match(bad.statuses.at(-1).error, /rejected the token/);

  const ok = seConn();
  t.after(() => ok.conn.stop());
  ok.conn.start();
  await settle();
  const first = JsonSocket.all[0];
  first.push({ type: 'welcome', data: {} });
  first.push({ type: 'response', nonce: first.sent[0].nonce, data: {} });
  first.push({ type: 'reconnect', data: { reconnect_token: 'r t' } });
  assert.equal(ok.statuses.at(-1).state, 'reconnecting');
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(JsonSocket.all.at(-1).url, 'wss://astro.test?reconnect_token=r%20t');
});

// ---- TikTok -------------------------------------------------------------------------------------

test('TikTok usernames, chat, gift streaks, subs and deletions', () => {
  assert.equal(tiktok.parseUsername('https://www.tiktok.com/@Some.User/live'), 'some.user');
  assert.equal(tiktok.parseUsername('@name_1'), 'name_1');
  assert.throws(() => tiktok.parseUsername('no spaces'), /TikTok username/);

  const n = new tiktok.TikTokNormalizer();
  const user = { id: '7', displayId: 'fan.one', nickname: 'Fan One' };
  const [chat] = n.chat({ common: { msgId: '99', createTime: '1764000000000' }, user, userIdentity: { isModeratorOfAnchor: true }, content: 'hi there', emotes: [] });
  assert.deepEqual(chat, { kind: 'chat', msgId: '99', time: 1764000000000, user: { id: '7', login: 'fan.one', name: 'Fan One', color: '', badges: ['moderator'] }, parts: [{ text: 'hi there' }], action: false });

  const rose = { name: 'Rose', type: 1, diamondCount: 1 };
  assert.deepEqual(n.gift({ user, gift: rose, repeatCount: 3, repeatEnd: 0 }), [], 'streak still running');
  const [gift] = n.gift({ user, gift: rose, repeatCount: 5, repeatEnd: 1 });
  assert.deepEqual(gift.alert, { type: 'gift', name: 'Fan One', text: 'sent 5 × Rose', amount: '5 💎' });
  assert.equal(n.gift({ user, gift: { name: 'Lion', type: 2, diamondCount: 29999 }, repeatCount: 1, repeatEnd: 0 })[0].alert.amount, '29999 💎');

  assert.equal(n.subscribe({ user, subMonth: '3' })[0].alert.type, 'resub');
  assert.deepEqual(n.imDelete({ deleteMsgIds: ['99'], deleteUserIds: ['7'] }), [
    { kind: 'delete', msgId: '99' },
    { kind: 'clear', userId: '7' },
  ]);

  // Sub emotes sit at a character index; only TikTok's CDN is trusted for images.
  const parts = tiktok.chatParts('ab', [
    { index: 1, emote: { image: { urlList: ['https://p16-webcast.tiktokcdn.com/emote.webp'] } } },
    { index: 0, emote: { image: { urlList: ['https://evil.example.com/x.png'] } } },
  ]);
  assert.deepEqual(parts, [{ text: 'a' }, { emote: 'emote', url: 'https://p16-webcast.tiktokcdn.com/emote.webp' }, { text: 'b' }]);
});

class OfflineError extends Error {}

function fakeTikTokLib(state) {
  class Conn extends EventEmitter {
    constructor(id, options) {
      super();
      this.id = id;
      this.options = options;
      state.conns.push(this);
    }

    async connect() {
      if (state.offline) throw new OfflineError("The requested user isn't online :(");
      return {};
    }

    async disconnect() {
      this.disconnected = true;
    }
  }
  return { TikTokLiveConnection: Conn, UserOfflineError: OfflineError };
}

test('TikTok connector waits while offline, then relays chat until the LIVE ends', async (t) => {
  const state = { offline: true, conns: [] };
  const conn = new tiktok.TikTokChat({ channel: '@creator', secret: 'euler-key-123' }, { loadLibrary: async () => fakeTikTokLib(state) });
  const statuses = [];
  const events = [];
  conn.on('status', (s) => statuses.push(s));
  conn.on('event', (e) => events.push(e));
  t.after(() => conn.stop());
  conn.start();
  await settle();
  assert.equal(statuses.at(-1).state, 'waiting');
  assert.ok(statuses.at(-1).retryAt - Date.now() > 50_000);
  assert.equal(state.conns[0].options.signApiKey, 'euler-key-123');
  assert.equal(state.conns[0].id, 'creator');

  state.offline = false;
  conn.connect(); // what the one-minute timer does
  await settle();
  assert.equal(statuses.at(-1).state, 'connected');
  const live = state.conns.at(-1);
  live.emit('chat', { common: { msgId: '1' }, user: { displayId: 'a', nickname: 'A' }, content: 'yo' });
  live.emit('streamEnd', { action: 3 });
  assert.deepEqual(
    events.map((e) => e.kind),
    ['chat', 'notice'],
  );
  assert.equal(statuses.at(-1).state, 'waiting');
  await tick();
  assert.ok(live.disconnected);
  live.emit('chat', { common: { msgId: '2' }, user: {}, content: 'late' });
  assert.equal(events.length, 2, 'a closed connection is ignored');
});

// ---- manager ------------------------------------------------------------------------------------

class FakeConnector extends EventEmitter {
  constructor(source) {
    super();
    this.source = source;
    FakeConnector.live.set(source.id || source.channel, this);
  }

  start() {
    this.emit('status', { state: 'connected', error: '', retryAt: 0 });
  }

  stop() {
    this.stopped = true;
  }
}
FakeConnector.live = new Map();

const PLATFORMS = [
  { id: 'twitch', name: 'Twitch', Connector: FakeConnector },
  { id: 'streamelements', name: 'StreamElements', Connector: FakeConnector, covers: se.coveredPlatforms, replacesAlerts: se.REPLACED_ALERTS },
];

const alertEv = (type, extra = {}) => ({ kind: 'alert', user: { id: '', login: 'x', name: 'X', color: '', badges: [] }, parts: [], alert: { type, name: 'X', text: '', amount: '' }, ...extra });

test('a StreamElements source replaces the chat-derived alerts of the platforms it covers', async () => {
  FakeConnector.live.clear();
  const m = new ChatManager({ platforms: PLATFORMS, sevenTv: null, flushMs: 1 });
  const out = [];
  m.on('events', (b) => out.push(...b));
  const twitchSrc = { id: 't', platform: 'twitch', channel: 'me', enabled: true };
  const seSrc = { id: 's', platform: 'streamelements', channel: 'StreamElements', enabled: true, options: { covers: ['twitch'] }, secret: 'tok' };
  m.configure([twitchSrc, seSrc]);
  const tw = FakeConnector.live.get('t');
  const sel = FakeConnector.live.get('s');
  tw.emit('event', alertEv('sub'));
  tw.emit('event', alertEv('milestone'));
  tw.emit('event', { kind: 'chat', msgId: 'c', user: { id: '1', login: 'a', name: 'a', color: '', badges: [] }, parts: [], action: false, bits: 100 });
  sel.emit('event', alertEv('sub', { platform: 'twitch' }));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(
    out.map((e) => [e.kind, e.alert ? e.alert.type : '', e.platform, e.via || '']),
    [
      ['alert', 'milestone', 'twitch', ''],
      ['chat', '', 'twitch', ''],
      ['alert', 'sub', 'twitch', 'streamelements'],
    ],
  );

  // Turning StreamElements off brings the chat-derived alerts back; changing its token reconnects it.
  m.configure([twitchSrc, { ...seSrc, enabled: false }]);
  FakeConnector.live.get('t').emit('event', alertEv('sub'));
  m.configure([twitchSrc, { ...seSrc, secret: 'new' }]);
  assert.notEqual(FakeConnector.live.get('s'), sel);
  assert.ok(sel.stopped);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(out.at(-1).alert.type, 'sub');
  assert.equal(out.at(-1).via, undefined);
  m.shutdown();
});

// ---- config -------------------------------------------------------------------------------------

test('source tokens are stored sealed, never sent to the UI, and kept when editing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-src-'));
  // A stand-in for the OS credential store.
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s) => Buffer.from(`sealed:${s}`).reverse(),
    decryptStringAsync: async (b) => ({ result: Buffer.from(b).reverse().toString().replace(/^sealed:/, ''), shouldReEncrypt: false }),
  };
  const store = new ConfigStore({ dir, safeStorage });
  await store.init();
  await store.load();
  await store.saveChatSource({ platform: 'streamelements', token: JWT, covers: ['twitch'] });
  await store.saveChatSource({ platform: 'kick', channel: 'some-streamer', info: KICK_CHANNEL_JSON });
  const file = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
  assert.ok(!file.includes(JWT), 'the token is not in the file in clear text');

  const [seSrc, kickSrc] = store.chatSources();
  assert.equal(seSrc.hasSecret, true);
  assert.equal('secret' in seSrc, false);
  assert.ok(!JSON.stringify(store.publicView()).includes(JWT));
  assert.deepEqual(kickSrc.options, { chatroomId: '668001', channelId: '668', userId: '676' });

  // Edit both without re-entering the token or channel info.
  await store.saveChatSource({ id: seSrc.id, channel: 'Main', covers: ['twitch', 'kick'] });
  await store.saveChatSource({ id: kickSrc.id, channel: 'some-streamer', info: '' });
  await assert.rejects(store.saveChatSource({ platform: 'kick', channel: 'some-streamer', info: KICK_CHANNEL_JSON }), /already added/);

  const again = new ConfigStore({ dir, safeStorage });
  await again.init();
  await again.load();
  const runtime = again.chatRuntimeSources();
  assert.equal(runtime[0].secret, JWT);
  assert.deepEqual(runtime[0].options, { covers: ['twitch', 'kick'], tokenType: 'jwt' });
  assert.equal(runtime[0].channel, 'Main');
  assert.equal(runtime[1].options.chatroomId, '668001');

  // On another computer the token can't be decrypted: say so, and keep the sealed copy.
  const elsewhere = new ConfigStore({ dir, safeStorage: { ...safeStorage, decryptStringAsync: async () => Promise.reject(new Error('no key')) } });
  await elsewhere.init();
  await elsewhere.load();
  assert.equal(elsewhere.chatSources()[0].secretUnreadable, true);
  await elsewhere.saveChatSettings({ sevenTv: false });
  const third = new ConfigStore({ dir, safeStorage });
  await third.init();
  await third.load();
  assert.equal(third.chatRuntimeSources()[0].secret, JWT, 'the original computer can still read it');
});
