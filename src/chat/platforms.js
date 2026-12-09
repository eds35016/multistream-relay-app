'use strict';

const twitch = require('./twitch');
const kick = require('./kick');
const tiktok = require('./tiktok');
const youtube = require('./youtube');
const streamelements = require('./streamelements');

/**
 * Platforms that can be added as chat & alert sources. These are separate from
 * relay destinations: a channel can be read here without streaming to it.
 *
 * Each platform has:
 *   mark       the letter or symbol in its small logo
 *   fields     the inputs of the add/edit form (rendered by the UI; see publicChatPlatforms)
 *   normalize  (input, prev) -> { channel, options, secret? }: validates the form,
 *              throwing readable errors. secret: string replaces the saved secret,
 *              undefined keeps it.
 *   Connector  the connection class (see twitch.js for the interface)
 *   covers     (source) -> platform ids whose alerts this source takes over (StreamElements)
 */
const CHAT_PLATFORMS = [
  {
    id: 'twitch',
    mark: 'T',
    name: 'Twitch',
    color: '#9146FF',
    kind: 'chat',
    help: 'Read anonymously, so no login is needed. Shows chat, subs, gifted subs, bits and raids. Follows need StreamElements (or another login) and are not shown.',
    fields: [{ key: 'channel', type: 'text', label: 'Twitch channel', placeholder: 'yourname or twitch.tv/yourname' }],
    normalize: (input) => ({ channel: twitch.parseChannel(input.channel), options: {} }),
    Connector: twitch.TwitchChat,
  },
  {
    id: 'kick',
    mark: 'K',
    name: 'Kick',
    color: '#53FC18',
    kind: 'chat',
    help: 'Read as a guest, so no login is needed. Shows chat, subs, gifted subs, hosts, Kicks and reward redemptions. Kick doesn’t send follows to guests.',
    fields: [
      { key: 'channel', type: 'text', label: 'Kick channel', placeholder: 'yourname or kick.com/yourname' },
      {
        key: 'info',
        type: 'textarea',
        label: 'Channel info',
        placeholder: 'Paste the page here',
        help: 'Kick blocks apps from looking this up, so open your channel info in your browser, select everything (Ctrl+A), copy it and paste it here.',
        link: { label: 'Open channel info', url: 'https://kick.com/api/v2/channels/{channel}' },
        keepHint: 'Leave empty to keep the saved channel info.',
      },
    ],
    normalize: kick.normalizeSource,
    Connector: kick.KickChat,
  },
  {
    id: 'youtube',
    mark: 'Y',
    name: 'YouTube',
    color: '#FF0033',
    kind: 'chat',
    help: 'Reads chat the way youtube.com’s chat window does, so no login or API key is needed. Shows chat, Super Chats, Super Stickers, memberships, gifted memberships and gifts. Connects while you are live and checks again every minute while you aren’t. New subscribers need StreamElements.',
    fields: [
      {
        key: 'channel',
        type: 'text',
        label: 'YouTube channel',
        placeholder: '@yourname or youtube.com/@yourname',
        help: 'Your channel’s public live stream is found automatically. For an unlisted stream, paste the stream’s link instead.',
      },
    ],
    normalize: youtube.normalizeSource,
    Connector: youtube.YouTubeChat,
  },
  {
    id: 'tiktok',
    mark: '♪',
    name: 'TikTok',
    color: '#FE2C55',
    kind: 'chat',
    help: 'Connects while you are live and checks again every minute while you aren’t. Shows chat, gifts, follows and subscriptions. Uses the TikTok-Live-Connector library.',
    fields: [
      { key: 'channel', type: 'text', label: 'TikTok username', placeholder: '@yourname' },
      {
        key: 'signKey',
        type: 'password',
        secret: true,
        optional: true,
        label: 'Euler Stream API key (optional)',
        placeholder: 'Only if you hit rate limits',
        help: 'The library signs each connection through the Euler Stream service. A free key from eulerstream.com raises its limits.',
        keepHint: 'Leave empty to keep the saved key.',
      },
    ],
    normalize: tiktok.normalizeSource,
    Connector: tiktok.TikTokChat,
  },
  {
    id: 'streamelements',
    mark: 'S',
    name: 'StreamElements',
    color: '#4E5BFF',
    kind: 'alerts',
    help: 'Uses the same alert feed as your StreamElements overlays, including follows. Replaces the subs, gifts, bits, Super Chats, raids and follows from the chat connections of the platforms you tick, so nothing shows twice.',
    fields: [
      {
        key: 'token',
        type: 'password',
        secret: true,
        label: 'JWT token',
        placeholder: 'eyJ…',
        help: 'StreamElements dashboard → your avatar → Account → Channels → Show secrets → JWT token. Each StreamElements channel (your Twitch one, your Kick one) has its own token: switch to the channel first, and add one source per channel. Stored encrypted. Anyone with it can act as your StreamElements account, so don’t share it.',
        link: { label: 'Open StreamElements', url: 'https://streamelements.com/dashboard/account/channels' },
        keepHint: 'Leave empty to keep the saved token.',
      },
      {
        key: 'covers',
        type: 'checks',
        label: 'Use StreamElements alerts for',
        options: streamelements.PROVIDERS.map(({ id, name }) => ({ value: id, label: name })),
        default: ['twitch'],
      },
      { key: 'channel', type: 'text', optional: true, label: 'Name (optional)', placeholder: 'For example StreamElements Kick' },
    ],
    normalize: streamelements.normalizeSource,
    Connector: streamelements.StreamElementsAlerts,
    covers: streamelements.coveredPlatforms,
    replacesAlerts: streamelements.REPLACED_ALERTS,
  },
];

function chatPlatform(id) {
  return CHAT_PLATFORMS.find((p) => p.id === id) || null;
}

/** What the UI needs to know about each platform. */
function publicChatPlatforms() {
  return CHAT_PLATFORMS.map(({ id, name, mark, color, kind, help, fields }) => ({ id, name, mark, color, kind, help, fields: fields.map((f) => ({ ...f })) }));
}

module.exports = { CHAT_PLATFORMS, chatPlatform, publicChatPlatforms };
