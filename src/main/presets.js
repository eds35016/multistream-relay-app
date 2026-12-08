'use strict';

/**
 * Platform presets. Server URLs are suggestions — every platform shows the
 * authoritative URL next to your stream key in its creator dashboard.
 */
const PRESETS = [
  {
    id: 'twitch',
    name: 'Twitch',
    color: '#9146FF',
    servers: [{ label: 'Auto (nearest ingest)', url: 'rtmp://live.twitch.tv/app' }],
    keyHelp: 'Twitch Creator Dashboard → Settings → Stream → Primary Stream Key. Specific ingest servers are listed at https://ingest.twitch.tv/ingests.',
  },
  {
    id: 'kick',
    name: 'Kick',
    color: '#53FC18',
    servers: [{ label: 'Global (RTMPS)', url: 'rtmps://fa723fc1b171.global-contribute.live-video.net:443/app' }],
    keyHelp: 'Kick Creator Dashboard → Settings → Stream URL & Key. Paste the Stream URL shown there; it can differ per account.',
  },
  {
    id: 'youtube',
    name: 'YouTube',
    color: '#FF0033',
    servers: [
      { label: 'Primary, encrypted (RTMPS)', url: 'rtmps://a.rtmps.youtube.com:443/live2' },
      { label: 'Primary (RTMP)', url: 'rtmp://a.rtmp.youtube.com/live2' },
      { label: 'Backup, encrypted (RTMPS)', url: 'rtmps://b.rtmps.youtube.com:443/live2?backup=1' },
    ],
    keyHelp: 'YouTube Studio → Go live → Stream → Stream key.',
  },
  {
    id: 'facebook',
    name: 'Facebook',
    color: '#0866FF',
    servers: [{ label: 'Default (RTMPS)', url: 'rtmps://live-api-s.facebook.com:443/rtmp' }],
    keyHelp: 'Facebook Live Producer → Streaming software → Stream key.',
  },
  {
    id: 'x',
    name: 'X',
    color: '#E7E9EA',
    servers: [],
    keyHelp: 'X Media Studio → Producer → Sources: copy the RTMP URL and stream key for your region.',
  },
  {
    id: 'tiktok',
    name: 'TikTok',
    color: '#FE2C55',
    servers: [],
    keyHelp: 'TikTok LIVE Center / Live Producer: copy the Server URL and Stream Key (they change per session).',
  },
  {
    id: 'trovo',
    name: 'Trovo',
    color: '#19D66B',
    servers: [{ label: 'Default', url: 'rtmp://livepush.trovo.live/live' }],
    keyHelp: 'Trovo Creator Studio → Stream settings → Stream key.',
  },
  {
    id: 'custom',
    name: 'Custom RTMP',
    color: '#8B95A7',
    servers: [],
    keyHelp: 'Enter the RTMP or RTMPS server URL and the stream key your service gave you.',
  },
];

module.exports = { PRESETS };
