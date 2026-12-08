'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { parseIrc, unescapeTag, messageParts, parseChannel, TwitchNormalizer, TwitchChat } = require('../src/chat/twitch');
const { ChatManager } = require('../src/chat/chat-manager');
const { SevenTv, applyEmotes, emoteMap } = require('../src/chat/seventv');
const { ConfigStore } = require('../src/main/config-store');

const tick = () => new Promise((r) => setImmediate(r));

// ---- IRC parsing ---------------------------------------------------------------------

test('IRC lines with tags, prefix and trailing parameter are parsed', () => {
  const m = parseIrc('@badge-info=;badges=moderator/1,subscriber/12;color=#1E90FF;display-name=Some\\sOne;emotes=;id=abc :someone!someone@someone.tmi.twitch.tv PRIVMSG #chan :hello: world ;)');
  assert.equal(m.command, 'PRIVMSG');
  assert.equal(m.nick, 'someone');
  assert.deepEqual(m.params, ['#chan', 'hello: world ;)']);
  assert.equal(m.tags['display-name'], 'Some One');
  assert.equal(m.tags.badges, 'moderator/1,subscriber/12');
  assert.deepEqual(parseIrc('PING :tmi.twitch.tv'), { tags: {}, prefix: '', nick: '', command: 'PING', params: ['tmi.twitch.tv'] });
  assert.equal(parseIrc(':tmi.twitch.tv 366 justinfan1 #chan :End of /NAMES list').params[1], '#chan');
});

test('tag values are unescaped per IRCv3', () => {
  assert.equal(unescapeTag('a\\sb\\:c\\\\d\\re\\nf\\xg\\'), 'a b;c\\d\re\nfxg');
});

test('emote positions are code points, so emoji before an emote do not shift it', () => {
  const parts = messageParts('😀 Kappa hi Kappa', '25:2-6,11-15');
  assert.deepEqual(
    parts.map((p) => p.emote || p.text),
    ['😀 ', 'Kappa', ' hi ', 'Kappa'],
  );
  assert.equal(parts[1].url, 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/1.0');
  // Out-of-range, malformed and unsafe ids are ignored rather than trusted.
  assert.deepEqual(messageParts('hi', '25:0-9/bad id:0-1'), [{ text: 'hi' }]);
});

test('channel names accept links and @ and reject junk', () => {
  assert.equal(parseChannel('https://www.twitch.tv/Some_Streamer?x=1'), 'some_streamer');
  assert.equal(parseChannel('@Name'), 'name');
  assert.equal(parseChannel('#name'), 'name');
  assert.throws(() => parseChannel('two words'), /Twitch channel name/);
  assert.throws(() => parseChannel(''), /Twitch channel name/);
});

// ---- normalisation ---------------------------------------------------------------------

function norm(line, n = new TwitchNormalizer()) {
  return n.toEvents(parseIrc(line));
}

test('chat messages: action, reply, first message, colour, badges', () => {
  const [ev] = norm(
    '@badges=vip/1;color=#FF0000;display-name=Alice;emotes=;first-msg=1;id=m1;reply-parent-display-name=Bob;reply-parent-msg-body=hey\\sthere;tmi-sent-ts=1700000000000;user-id=42 :alice!alice@alice.tmi.twitch.tv PRIVMSG #c :\x01ACTION waves\x01',
  );
  assert.equal(ev.kind, 'chat');
  assert.equal(ev.msgId, 'm1');
  assert.equal(ev.time, 1700000000000);
  assert.equal(ev.action, true);
  assert.deepEqual(ev.parts, [{ text: 'waves' }]);
  assert.deepEqual(ev.user, { id: '42', login: 'alice', name: 'Alice', color: '#FF0000', badges: ['vip'] });
  assert.equal(ev.first, true);
  assert.deepEqual(ev.reply, { name: 'Bob', text: 'hey there' });
});

test('a cheer is both a chat line and an alert', () => {
  const evs = norm('@bits=500;display-name=Carol;id=m2;user-id=7 :carol!carol@carol.tmi.twitch.tv PRIVMSG #c :Cheer500 great stream');
  assert.equal(evs.length, 2);
  assert.equal(evs[0].kind, 'chat');
  assert.equal(evs[0].bits, 500);
  assert.equal(evs[1].kind, 'alert');
  assert.deepEqual(evs[1].alert, { type: 'bits', name: 'Carol', text: 'cheered 500 bits', amount: '500' });
});

test('subs, resubs, raids and announcements become the right events', () => {
  const sub = norm('@msg-id=sub;msg-param-sub-plan=Prime;display-name=Dan;login=dan :tmi.twitch.tv USERNOTICE #c');
  assert.deepEqual(sub[0].alert, { type: 'sub', name: 'Dan', text: 'subscribed with Prime', amount: '' });

  const resub = norm('@msg-id=resub;msg-param-sub-plan=2000;msg-param-cumulative-months=14;display-name=Eve;login=eve;emotes=25:0-4 :tmi.twitch.tv USERNOTICE #c :Kappa 14 months!');
  assert.deepEqual(resub[0].alert, { type: 'resub', name: 'Eve', text: 'resubscribed at Tier 2', amount: '14 mo' });
  assert.equal(resub[0].parts[0].emote, 'Kappa');

  const raid = norm('@msg-id=raid;msg-param-displayName=Frank;msg-param-viewerCount=1;login=frank :tmi.twitch.tv USERNOTICE #c');
  assert.deepEqual(raid[0].alert, { type: 'raid', name: 'Frank', text: 'is raiding with 1 viewer', amount: '1' });

  const ann = norm('@msg-id=announcement;display-name=Mod;login=mod;id=a1 :tmi.twitch.tv USERNOTICE #c :Read the rules');
  assert.equal(ann[0].kind, 'chat');
  assert.equal(ann[0].announcement, true);

  assert.deepEqual(norm('@msg-id=sharedchatnotice;login=x :tmi.twitch.tv USERNOTICE #c'), []);
  const unknown = norm('@msg-id=somethingnew;system-msg=Something\\snew\\shappened;login=x :tmi.twitch.tv USERNOTICE #c');
  assert.deepEqual(unknown.map((e) => [e.kind, e.text]), [['notice', 'Something new happened']]);
});

test('a gift bomb is one alert, not one per gifted sub', () => {
  const n = new TwitchNormalizer();
  const bomb = norm('@msg-id=submysterygift;msg-param-mass-gift-count=3;msg-param-sub-plan=1000;msg-param-community-gift-id=G1;display-name=Gina;login=gina :tmi.twitch.tv USERNOTICE #c', n);
  assert.deepEqual(bomb[0].alert, { type: 'giftsub', name: 'Gina', text: 'gifted 3 Tier 1 subs to the community', amount: '×3' });
  for (const who of ['a', 'b', 'c']) {
    assert.deepEqual(norm(`@msg-id=subgift;msg-param-community-gift-id=G1;msg-param-recipient-display-name=${who};display-name=Gina;login=gina :tmi.twitch.tv USERNOTICE #c`, n), []);
  }
  // A single direct gift is still shown; anonymous gifters get a friendly name.
  const single = norm('@msg-id=subgift;msg-param-recipient-display-name=Hal;msg-param-sub-plan=3000;display-name=AnAnonymousGifter;login=ananonymousgifter :tmi.twitch.tv USERNOTICE #c', n);
  assert.deepEqual(single[0].alert, { type: 'giftsub', name: 'An anonymous gifter', text: 'gifted a Tier 3 sub to Hal', amount: '' });
});

test('moderation: deleted messages, timeouts and cleared chat', () => {
  assert.deepEqual(norm('@target-msg-id=m9 :tmi.twitch.tv CLEARMSG #c :bad'), [{ kind: 'delete', msgId: 'm9' }]);
  assert.deepEqual(norm('@target-user-id=42 :tmi.twitch.tv CLEARCHAT #c :alice'), [{ kind: 'clear', userId: '42', login: 'alice' }]);
  const all = norm('@tmi-sent-ts=5 :tmi.twitch.tv CLEARCHAT #c');
  assert.deepEqual(all, [{ kind: 'clear', userId: '' }, { kind: 'notice', time: 5, text: 'A moderator cleared the chat' }]);
});

// ---- connection (fake WebSocket) ------------------------------------------------------------

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.readyState = 0;
    FakeWebSocket.all.push(this);
    setImmediate(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      if (this.onopen) this.onopen();
    });
  }

  send(s) {
    this.sent.push(s);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setImmediate(() => this.onclose && this.onclose({ code: 1000 }));
  }

  /** Server -> client. */
  push(...lines) {
    this.onmessage({ data: `${lines.join('\r\n')}\r\n` });
  }

  /** Server drops the connection. */
  drop() {
    this.readyState = 3;
    this.onclose({ code: 1006 });
  }
}
FakeWebSocket.all = [];

function twitchConn(channel = 'somechan') {
  FakeWebSocket.all = [];
  const conn = new TwitchChat({ channel }, { WebSocketImpl: FakeWebSocket, url: 'wss://fake' });
  const statuses = [];
  const events = [];
  const channels = [];
  conn.on('status', (s) => statuses.push(s));
  conn.on('event', (e) => events.push(e));
  conn.on('channel', (c) => channels.push(c));
  return { conn, statuses, events, channels };
}

test('connector logs in anonymously, joins, answers pings and emits messages', async (t) => {
  const { conn, statuses, events, channels } = twitchConn('SomeChan');
  t.after(() => conn.stop());
  conn.start();
  await tick();
  const ws = FakeWebSocket.all[0];
  assert.equal(ws.url, 'wss://fake');
  assert.equal(ws.sent[0], 'CAP REQ :twitch.tv/tags twitch.tv/commands');
  assert.match(ws.sent[2], /^NICK justinfan\d+$/);
  assert.equal(ws.sent[3], 'JOIN #somechan');

  ws.push('@room-id=12345;slow=0 :tmi.twitch.tv ROOMSTATE #somechan');
  assert.equal(statuses.at(-1).state, 'connected');
  assert.deepEqual(channels, [{ id: '12345' }]);

  ws.push('PING :tmi.twitch.tv');
  assert.equal(ws.sent.at(-1), 'PONG :tmi.twitch.tv');

  ws.push('@display-name=Zed;id=z1;user-id=9 :zed!zed@zed.tmi.twitch.tv PRIVMSG #somechan :hi');
  assert.equal(events.length, 1);
  assert.equal(events[0].user.name, 'Zed');
});

test('connector reconnects with backoff after a drop, and at once on RECONNECT', async (t) => {
  const { conn, statuses } = twitchConn();
  t.after(() => conn.stop());
  conn.start();
  await tick();
  FakeWebSocket.all[0].push(':tmi.twitch.tv ROOMSTATE #somechan');

  FakeWebSocket.all[0].drop();
  const st = statuses.at(-1);
  assert.equal(st.state, 'reconnecting');
  assert.match(st.error, /Disconnected/);
  assert.ok(st.retryAt > Date.now() && st.retryAt < Date.now() + 2000, 'first retry within ~1 s');

  await new Promise((r) => setTimeout(r, 1400));
  assert.equal(FakeWebSocket.all.length, 2, 'reconnected');
  await tick();
  FakeWebSocket.all[1].push(':tmi.twitch.tv ROOMSTATE #somechan');
  assert.equal(statuses.at(-1).state, 'connected');

  FakeWebSocket.all[1].push(':tmi.twitch.tv RECONNECT');
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(FakeWebSocket.all.length, 3, 'RECONNECT opens a new connection quickly');
});

test('a suspended channel is an error and is not retried', async (t) => {
  const { conn, statuses } = twitchConn();
  t.after(() => conn.stop());
  conn.start();
  await tick();
  FakeWebSocket.all[0].push('@msg-id=msg_channel_suspended :tmi.twitch.tv NOTICE #somechan :This channel does not exist or has been suspended.');
  assert.equal(statuses.at(-1).state, 'error');
  assert.match(statuses.at(-1).error, /suspended/);
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(FakeWebSocket.all.length, 1);
});

// ---- 7TV --------------------------------------------------------------------------------------

const STV_GLOBAL = { emotes: [{ id: 'G1', name: 'EZ', flags: 0, data: { id: 'G1', flags: 0 } }] };
const STV_CHANNEL = {
  emote_set: {
    emotes: [
      { id: 'C1', name: 'catJAM', flags: 0, data: { id: 'C1', flags: 0 } },
      { id: 'C2', name: 'RainTime', flags: 1, data: { id: 'C2', flags: 256 } },
      { id: 'bad/id', name: 'Nope', data: { id: 'bad/id' } },
      { id: 'C3', name: 'has space', data: { id: 'C3' } },
    ],
  },
};

function fakeFetch(routes, calls = []) {
  return async (url) => {
    calls.push(url);
    const r = routes[url];
    if (r instanceof Error) throw r;
    if (r === undefined) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => r };
  };
}

test('7TV sets map emote names to CDN images and flag zero-width emotes', () => {
  const map = emoteMap(STV_CHANNEL.emote_set);
  assert.deepEqual([...map.keys()], ['catJAM', 'RainTime']);
  assert.deepEqual(map.get('catJAM'), { url: 'https://cdn.7tv.app/emote/C1/1x.webp', url2x: 'https://cdn.7tv.app/emote/C1/2x.webp', zeroWidth: false });
  assert.equal(map.get('RainTime').zeroWidth, true);
});

test('7TV emotes replace whole words only and never override Twitch emotes', () => {
  const channel = emoteMap(STV_CHANNEL.emote_set);
  const global = emoteMap(STV_GLOBAL);
  const parts = applyEmotes([{ text: 'catJAM  EZ catJAMs' }, { emote: 'EZ', url: 'https://static-cdn.jtvnw.net/x' }], [channel, global]);
  assert.deepEqual(
    parts.map((p) => (p.emote ? `[${p.emote}${p.provider ? ':7tv' : ''}]` : p.text)),
    ['[catJAM:7tv]', '  ', '[EZ:7tv]', ' catJAMs', '[EZ]'],
  );
  const untouched = [{ text: 'nothing here' }];
  assert.equal(applyEmotes(untouched, [channel, global]), untouched);
});

test('7TV lookups are cached, 404 means no emotes, and failures retry after a minute', async () => {
  let now = 0;
  const calls = [];
  const routes = { 'https://7tv.io/v3/emote-sets/global': new Error('offline'), 'https://7tv.io/v3/users/twitch/1': STV_CHANNEL };
  const stv = new SevenTv({ fetch: fakeFetch(routes, calls), now: () => now });

  assert.equal((await stv.globalEmotes()).size, 0);
  routes['https://7tv.io/v3/emote-sets/global'] = STV_GLOBAL;
  assert.equal((await stv.globalEmotes()).size, 0, 'cached failure');
  now += 61_000;
  assert.equal((await stv.globalEmotes()).size, 1, 'retried after a minute');

  const [a, b] = await Promise.all([stv.channelEmotes('twitch', '1'), stv.channelEmotes('twitch', '1')]);
  assert.equal(a, b);
  assert.equal(a.size, 2);
  assert.equal(calls.filter((u) => u.endsWith('/users/twitch/1')).length, 1, 'concurrent lookups share one request');
  assert.equal((await stv.channelEmotes('twitch', '2')).size, 0, '404: channel without 7TV');
  assert.equal((await stv.channelEmotes('twitch', '../x')).size, 0, 'unsafe ids are not requested');
  assert.ok(!calls.some((u) => u.includes('..')));
});

// ---- chat manager ------------------------------------------------------------------------------

class FakeConnector extends EventEmitter {
  constructor(source) {
    super();
    this.source = source;
    this.stopped = false;
    FakeConnector.live.set(source.channel, this);
  }

  start() {
    this.emit('status', { state: 'connected', error: '', retryAt: 0 });
  }

  stop() {
    this.stopped = true;
    FakeConnector.live.delete(this.source.channel);
  }
}
FakeConnector.live = new Map();

const FAKE_PLATFORMS = [{ id: 'fake', name: 'Fake', Connector: FakeConnector, parseChannel: (c) => c }];

function chatEvent(id, user = 'u1', text = 'hello') {
  return { kind: 'chat', msgId: id, user: { id: user, login: user, name: user, color: '', badges: [] }, parts: [{ text }], action: false };
}

test('manager starts, stops and restarts connectors as sources change', () => {
  FakeConnector.live.clear();
  const m = new ChatManager({ platforms: FAKE_PLATFORMS, sevenTv: null });
  const statuses = [];
  m.on('status', (s) => statuses.push(s));
  m.configure([
    { id: 'a', platform: 'fake', channel: 'one', enabled: true },
    { id: 'b', platform: 'fake', channel: 'two', enabled: false },
    { id: 'c', platform: 'nope', channel: 'x', enabled: true },
  ]);
  assert.deepEqual([...FakeConnector.live.keys()], ['one']);
  assert.deepEqual(
    statuses.at(-1).map((s) => [s.id, s.state]),
    [
      ['a', 'connected'],
      ['b', 'off'],
      ['c', 'error'],
    ],
  );
  const first = FakeConnector.live.get('one');
  m.configure([
    { id: 'a', platform: 'fake', channel: 'one', enabled: true },
    { id: 'b', platform: 'fake', channel: 'two', enabled: true },
  ]);
  assert.equal(FakeConnector.live.get('one'), first, 'unchanged source keeps its connection');
  assert.deepEqual([...FakeConnector.live.keys()].sort(), ['one', 'two']);
  m.configure([{ id: 'a', platform: 'fake', channel: 'renamed', enabled: true }]);
  assert.ok(first.stopped);
  assert.deepEqual([...FakeConnector.live.keys()], ['renamed']);
  m.shutdown();
  assert.equal(FakeConnector.live.size, 0);
});

test('manager batches events, tags their source, keeps history and applies deletions', async () => {
  FakeConnector.live.clear();
  const m = new ChatManager({ platforms: FAKE_PLATFORMS, sevenTv: null, maxChat: 3, flushMs: 5 });
  const batches = [];
  m.on('events', (b) => batches.push(b));
  m.configure([{ id: 'a', platform: 'fake', channel: 'one', enabled: true }]);
  const conn = FakeConnector.live.get('one');
  for (const id of ['m1', 'm2', 'm3', 'm4']) conn.emit('event', chatEvent(id, id === 'm4' ? 'u2' : 'u1'));
  conn.emit('event', { kind: 'alert', user: chatEvent('x').user, parts: [], alert: { type: 'sub', name: 'u1', text: 'subscribed', amount: '' } });
  conn.emit('event', { kind: 'delete', msgId: 'm3' });
  conn.emit('event', { kind: 'clear', userId: 'u2' });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(batches.length, 1, 'one batch');
  const [batch] = batches;
  assert.equal(batch.length, 7);
  assert.deepEqual(new Set(batch.map((e) => e.id)).size, 7);
  assert.ok(batch.every((e) => e.sourceId === 'a' && e.platform === 'fake' && e.channel === 'one' && e.time > 0));

  const snap = m.snapshot();
  assert.deepEqual(
    snap.chat.map((e) => [e.msgId, !!e.deleted]),
    [
      ['m2', false],
      ['m3', true],
      ['m4', true],
    ],
  );
  assert.equal(snap.alerts.length, 1);
  m.shutdown();
});

test('manager adds 7TV emotes once the channel id is known, and only when enabled', async () => {
  FakeConnector.live.clear();
  const routes = { 'https://7tv.io/v3/emote-sets/global': STV_GLOBAL, 'https://7tv.io/v3/users/fake/99': STV_CHANNEL };
  const m = new ChatManager({ platforms: FAKE_PLATFORMS, sevenTv: new SevenTv({ fetch: fakeFetch(routes) }), flushMs: 1 });
  const seen = [];
  m.on('events', (b) => seen.push(...b));
  const sources = [{ id: 'a', platform: 'fake', channel: 'one', enabled: true }];
  m.configure(sources);
  const conn = FakeConnector.live.get('one');
  conn.emit('channel', { id: '99' });
  await new Promise((r) => setTimeout(r, 10));
  conn.emit('event', chatEvent('m1', 'u1', 'catJAM EZ'));
  m.configure(sources, { sevenTv: false });
  conn.emit('event', chatEvent('m2', 'u1', 'catJAM EZ'));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(
    seen[0].parts.map((p) => p.emote || p.text),
    ['catJAM', ' ', 'EZ'],
  );
  assert.deepEqual(seen[1].parts, [{ text: 'catJAM EZ' }]);
  m.shutdown();
});

// ---- config ---------------------------------------------------------------------------------------

test('chat sources are stored separately from destinations and validated', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-chat-'));
  const store = new ConfigStore({ dir, safeStorage: null });
  await store.init();
  await store.load();
  assert.deepEqual(store.chatSources(), []);
  assert.deepEqual(store.chatSettings(), { sevenTv: true });

  await store.saveChatSource({ platform: 'twitch', channel: 'https://twitch.tv/MyChannel' });
  await assert.rejects(store.saveChatSource({ platform: 'twitch', channel: '@mychannel' }), /already added/);
  await assert.rejects(store.saveChatSource({ platform: 'myspace', channel: 'x' }), /Choose a platform/);
  await assert.rejects(store.saveChatSource({ platform: 'twitch', channel: 'not valid!' }), /Twitch channel name/);
  const [src] = store.chatSources();
  assert.equal(src.channel, 'mychannel');
  assert.equal(src.enabled, true);
  await store.setChatSourceEnabled(src.id, false);
  await store.saveChatSettings({ sevenTv: false });
  assert.equal(store.config.destinations.length, 0, 'no relay destination was created');

  const again = new ConfigStore({ dir, safeStorage: null });
  await again.init();
  await again.load();
  assert.deepEqual(again.chatSources(), [{ id: src.id, platform: 'twitch', channel: 'mychannel', enabled: false, options: {}, hasSecret: false, secretUnreadable: false }]);
  assert.deepEqual(again.publicView().chatSettings, { sevenTv: false });
  await again.deleteChatSource(src.id);
  assert.deepEqual(again.chatSources(), []);
});

test('configs from before chat existed load with no chat sources', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-chat-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ version: 1, ingest: { port: 1935 }, destinations: [] }));
  const store = new ConfigStore({ dir, safeStorage: null });
  await store.init();
  await store.load();
  assert.deepEqual(store.publicView().chatSources, []);
  assert.deepEqual(store.chatSettings(), { sevenTv: true });
});
