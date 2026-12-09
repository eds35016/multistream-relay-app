'use strict';

// YouTube chat: channel input, chat items, and the connector against a fake YouTube.

const test = require('node:test');
const assert = require('node:assert/strict');
const yt = require('../src/chat/youtube');

const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 8) => {
  for (let i = 0; i < n; i++) await tick();
};

test('YouTube channel input: handles, channel IDs, channel links and stream links', () => {
  const p = yt.parseChannel;
  assert.equal(p('@SomeCreator'), '@SomeCreator');
  assert.equal(p('SomeCreator'), '@SomeCreator');
  assert.equal(p('https://www.youtube.com/@SomeCreator/streams'), '@SomeCreator');
  assert.equal(p('youtube.com/@Caf%C3%A9Live'), '@CaféLive');
  assert.equal(p('UCSJ4gkVC6NrvII8umztf0Ow'), 'UCSJ4gkVC6NrvII8umztf0Ow');
  assert.equal(p('https://www.youtube.com/channel/UCSJ4gkVC6NrvII8umztf0Ow'), 'UCSJ4gkVC6NrvII8umztf0Ow');
  assert.equal(p('https://www.youtube.com/watch?v=4t4AQ15yj1M&t=10'), 'youtu.be/4t4AQ15yj1M');
  assert.equal(p('https://youtu.be/4t4AQ15yj1M'), 'youtu.be/4t4AQ15yj1M');
  assert.equal(p('https://www.youtube.com/live/4t4AQ15yj1M?si=x'), 'youtu.be/4t4AQ15yj1M');
  assert.equal(p('youtu.be/4t4AQ15yj1M'), 'youtu.be/4t4AQ15yj1M', 'the stored form parses to itself');
  assert.throws(() => p(''), /YouTube handle/);
  assert.throws(() => p('@a'), /YouTube handle/);
  assert.throws(() => p('https://www.youtube.com/results?search_query=x'), /Paste a link/);
  assert.equal(yt.liveUrl('@CaféLive'), 'https://www.youtube.com/@Caf%C3%A9Live/live');
  assert.equal(yt.liveUrl('UCSJ4gkVC6NrvII8umztf0Ow'), 'https://www.youtube.com/channel/UCSJ4gkVC6NrvII8umztf0Ow/live');
  assert.deepEqual(yt.normalizeSource({ channel: 'youtube.com/@SomeCreator' }), { channel: '@SomeCreator', options: {} });
});

/** A continuation token shaped like YouTube's: url-safe base64, url-encoded, with the chat-mode field. */
function token(mode) {
  const bytes = Buffer.from(`d287ccc803ff00ff82010c08${mode}180220002800300038008801fbff`, 'hex');
  return encodeURIComponent(bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_'));
}

function tokenMode(t) {
  const buf = Buffer.from(decodeURIComponent(t).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return buf[buf.indexOf(Buffer.from([0x82, 0x01, 0x0c, 0x08])) + 4];
}

test('the chat continuation is switched from Top chat to Live chat', () => {
  const top = token('04');
  assert.equal(tokenMode(top), 4);
  const live = yt.liveChatMode(top);
  assert.notEqual(live, top);
  assert.equal(tokenMode(live), 1);
  assert.match(decodeURIComponent(live), /^[A-Za-z0-9_-]+=*$/, 'stays url-safe base64');
  assert.equal(yt.liveChatMode('unexpected%%'), 'unexpected%%');
  assert.equal(yt.liveChatMode(token('02')), token('02'), 'an unknown shape is left alone');
});

const T = '1796779437548366';
const author = (name, extra = {}) => ({ authorName: { simpleText: name }, authorExternalChannelId: `UC-${name}`, timestampUsec: T, ...extra });
const badge = (iconType) => ({ liveChatAuthorBadgeRenderer: { icon: { iconType }, tooltip: iconType } });
const member = { liveChatAuthorBadgeRenderer: { customThumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/b=s16' }] }, tooltip: 'Member (2 months)' } };
const add = (item) => ({ addChatItemAction: { item } });

test('YouTube chat messages keep badges, channel emotes and emoji', () => {
  const n = new yt.YouTubeNormalizer();
  const [ev] = n.item({
    liveChatTextMessageRenderer: author('@Mod', {
      id: 'm1',
      authorBadges: [badge('MODERATOR'), member],
      message: {
        runs: [
          { text: 'hi ' },
          { emoji: { emojiId: 'UCx/abc', isCustomEmoji: true, shortcuts: [':wave:'], image: { thumbnails: [{ url: 'https://yt3.ggpht.com/e=w24-h24' }, { url: 'https://yt3.ggpht.com/e=w48-h48' }] } } },
          { emoji: { emojiId: '🤗', shortcuts: [':hugging_face:'], image: { thumbnails: [{ url: 'https://fonts.gstatic.com/x.png' }] } } },
          { emoji: { emojiId: 'UCx/evil', isCustomEmoji: true, shortcuts: [':evil:'], image: { thumbnails: [{ url: 'https://evil.example/e.png' }] } } },
        ],
      },
    }),
  });
  assert.equal(ev.kind, 'chat');
  assert.equal(ev.msgId, 'm1');
  assert.equal(ev.time, 1796779437548);
  assert.deepEqual(ev.user, { id: 'UC-@Mod', login: 'mod', name: '@Mod', color: '', badges: ['moderator', 'member'] });
  assert.deepEqual(ev.parts, [
    { text: 'hi ' },
    { emote: ':wave:', url: 'https://yt3.ggpht.com/e=w24-h24', url2x: 'https://yt3.ggpht.com/e=w48-h48' },
    { text: '🤗' },
    { text: ':evil:' },
  ]);
  const [owner] = n.item({ liveChatTextMessageRenderer: author('@Me', { id: 'm2', authorBadges: [badge('OWNER'), badge('VERIFIED')], message: { runs: [{ text: 'welcome' }] } }) });
  assert.deepEqual(owner.user.badges, ['broadcaster', 'partner']);
});

test('YouTube Super Chats, stickers, memberships, gifts and moderation become the right events', () => {
  const n = new yt.YouTubeNormalizer();
  const show = (items) => n.actions(items.map(add)).map((e) => (e.alert ? [e.alert.type, e.alert.name, e.alert.text, e.alert.amount, e.parts.map((p) => p.text).join('')] : e));
  assert.deepEqual(show([{ liveChatPaidMessageRenderer: author('@Fan', { id: 'p1', purchaseAmountText: { simpleText: '$5.00' }, message: { runs: [{ text: 'great stream' }] } }) }]), [['superchat', '@Fan', 'sent a Super Chat', '$5.00', 'great stream']]);
  assert.deepEqual(show([{ liveChatPaidStickerRenderer: author('@Fan', { id: 'p2', purchaseAmountText: { simpleText: '€2.00' } }) }]), [['superchat', '@Fan', 'sent a Super Sticker', '€2.00', '']]);
  assert.deepEqual(show([{ liveChatMembershipItemRenderer: author('@New', { id: 'j1', headerSubtext: { runs: [{ text: 'Welcome to ' }, { text: 'Crew' }, { text: '!' }] } }) }]), [['sub', '@New', 'became a member', '', '']]);
  assert.deepEqual(show([{ liveChatMembershipItemRenderer: author('@Old', { id: 'j2', headerPrimaryText: { runs: [{ text: 'Member for ' }, { text: '14' }, { text: ' months' }] }, message: { runs: [{ text: 'still here' }] } }) }]), [['resub', '@Old', 'has been a member for 14 months', '14 mo', 'still here']]);
  assert.deepEqual(
    show([{ liveChatSponsorshipsGiftPurchaseAnnouncementRenderer: { id: 'g1', timestampUsec: T, authorExternalChannelId: 'UC-Santa', header: { liveChatSponsorshipsHeaderRenderer: { authorName: { simpleText: '@Santa' }, primaryText: { runs: [{ text: 'Sent ' }, { text: '5' }, { text: ' Crew memberships' }] } } } } }]),
    [['giftsub', '@Santa', 'gifted 5 memberships', '×5', '']],
  );
  assert.deepEqual(show([{ liveChatSponsorshipsGiftRedemptionAnnouncementRenderer: author('@Lucky', { id: 'g2' }) }]), [], 'recipients are covered by the purchase');
  assert.deepEqual(show([{ giftMessageViewModel: { id: 'v1', text: { content: 'sent Star' }, authorName: { content: '@Gusty ' } } }]), [['gift', '@Gusty', 'sent Star', '', '']]);
  assert.deepEqual(show([{ liveChatViewerEngagementMessageRenderer: { id: 'sys' } }]), []);
  assert.deepEqual(
    n.actions([
      { removeChatItemAction: { targetItemId: 'm1' } },
      { markChatItemAsDeletedAction: { targetItemId: 'm2' } },
      { removeChatItemByAuthorAction: { externalChannelId: 'UC-bad' } },
      { markChatItemsByAuthorAsDeletedAction: { externalChannelId: 'UC-bad2' } },
      { removeChatItemAction: {} },
      null,
      { addChatItemAction: { item: null } },
    ]),
    [
      { kind: 'delete', msgId: 'm1' },
      { kind: 'delete', msgId: 'm2' },
      { kind: 'clear', userId: 'UC-bad' },
      { kind: 'clear', userId: 'UC-bad2' },
    ],
  );
});

// ---- connector ---------------------------------------------------------------------

const text = (id, msg) => add({ liveChatTextMessageRenderer: author('@Viewer', { id, message: { runs: [{ text: msg }] } }) });
const chatResponse = (actions, next = 'next-token') => ({
  continuationContents: { liveChatContinuation: { actions, ...(next ? { continuations: [{ invalidationContinuationData: { continuation: next, timeoutMs: 10000 } }] } : {}) } },
});
const watchResponse = (continuation, extra = {}) => ({
  contents: {
    twoColumnWatchNextResults: {
      conversationBar: { liveChatRenderer: { continuations: [{ reloadContinuationData: { continuation } }], ...extra } },
      results: { results: { contents: [{ videoSecondaryInfoRenderer: { owner: { videoOwnerRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'UCSJ4gkVC6NrvII8umztf0Ow' } } } } } }] } },
    },
  },
});

/** A fake YouTube: each endpoint answers from its own queue (the last answer repeats). */
function fakeYouTube(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const endpoint = url.replace('https://www.youtube.com/youtubei/v1/', '').replace(/\?.*$/, '');
    const body = JSON.parse(init.body);
    calls.push({ endpoint, body });
    const queue = routes[endpoint];
    assert.ok(queue && queue.length, `unexpected request to ${endpoint}`);
    const answer = queue.length > 1 ? queue.shift() : queue[0];
    const status = answer.status || 200;
    return { ok: status < 400, status, json: async () => answer.body };
  };
  return { fetchImpl, calls };
}

function ytConn(channel, routes) {
  const { fetchImpl, calls } = fakeYouTube(routes);
  const conn = new yt.YouTubeChat({ channel }, { fetch: fetchImpl });
  const statuses = [];
  const events = [];
  const channels = [];
  conn.on('status', (s) => statuses.push(s));
  conn.on('event', (e) => events.push(e));
  conn.on('channel', (c) => channels.push(c.id));
  return { conn, calls, statuses, events, channels };
}

test('YouTube connector waits while offline, then relays new chat until the stream ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const live = token('04');
  const { conn, calls, statuses, events, channels } = ytConn('@SomeCreator', {
    'navigation/resolve_url': [{ body: { endpoint: { browseEndpoint: { browseId: 'UCx' } } } }, { body: { endpoint: { watchEndpoint: { videoId: '4t4AQ15yj1M' } } } }],
    next: [{ body: watchResponse(live) }],
    'live_chat/get_live_chat': [
      { body: chatResponse([text('old1', 'from before')], 'c1') },
      { body: chatResponse([text('old1', 'from before'), text('new1', 'hello')], 'c2') },
      { body: chatResponse([{ removeChatItemAction: { targetItemId: 'new1' } }], null) },
    ],
  });
  t.after(() => conn.stop());
  conn.start();
  await settle();
  assert.equal(statuses.at(-1).state, 'waiting');
  assert.match(statuses.at(-1).error, /@SomeCreator isn't live/);
  assert.equal(calls[0].body.url, 'https://www.youtube.com/@SomeCreator/live');

  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(statuses.at(-1).state, 'connected');
  assert.deepEqual(channels, ['UCSJ4gkVC6NrvII8umztf0Ow'], 'for 7TV');
  assert.equal(calls.find((c) => c.endpoint === 'next').body.videoId, '4t4AQ15yj1M');
  const chatCalls = calls.filter((c) => c.endpoint === 'live_chat/get_live_chat');
  assert.equal(tokenMode(chatCalls[0].body.continuation), 1, 'asks for Live chat, not Top chat');
  assert.equal(events.length, 0, 'messages from before connecting are skipped');

  t.mock.timers.tick(2000);
  await settle();
  assert.deepEqual(
    events.map((e) => [e.kind, e.msgId, e.parts.map((p) => p.text).join('')]),
    [['chat', 'new1', 'hello']],
    'a message seen before is not repeated',
  );
  assert.equal(calls.at(-1).body.continuation, 'c1');

  t.mock.timers.tick(2000);
  await settle();
  assert.deepEqual(events.slice(1), [{ kind: 'delete', msgId: 'new1' }, { kind: 'notice', text: "@SomeCreator's YouTube live stream ended" }]);
  assert.equal(statuses.at(-1).state, 'waiting');
});

test('YouTube connector falls back to Top chat, reads a stream link directly, and reports unknown channels', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const top = token('04');
  const a = ytConn('youtu.be/4t4AQ15yj1M', {
    next: [{ body: watchResponse(top) }],
    'live_chat/get_live_chat': [{ status: 400, body: {} }, { body: chatResponse([], 'c1') }],
  });
  t.after(() => a.conn.stop());
  a.conn.start();
  await settle();
  assert.equal(a.statuses.at(-1).state, 'connected');
  assert.ok(!a.calls.some((c) => c.endpoint === 'navigation/resolve_url'), 'a stream link needs no lookup');
  const chatCalls = a.calls.filter((c) => c.endpoint === 'live_chat/get_live_chat');
  assert.deepEqual(chatCalls.map((c) => tokenMode(c.body.continuation)), [1, 4]);

  const b = ytConn('@Nobody', { 'navigation/resolve_url': [{ body: {} }] });
  t.after(() => b.conn.stop());
  b.conn.start();
  await settle();
  assert.deepEqual(b.statuses.at(-1), { state: 'error', error: "YouTube channel @Nobody wasn't found", retryAt: 0 });

  const c = ytConn('youtu.be/4t4AQ15yj1M', { next: [{ body: watchResponse(top, { isReplay: true }) }] });
  t.after(() => c.conn.stop());
  c.conn.start();
  await settle();
  assert.equal(c.statuses.at(-1).state, 'waiting', 'a finished stream has no live chat');
  assert.equal(c.statuses.at(-1).error, "This stream isn't live");

  const d = ytConn('@SomeCreator', { 'navigation/resolve_url': [{ status: 503, body: {} }] });
  t.after(() => d.conn.stop());
  d.conn.start();
  await settle();
  assert.equal(d.statuses.at(-1).state, 'reconnecting');
  assert.match(d.statuses.at(-1).error, /YouTube answered 503/);
});
