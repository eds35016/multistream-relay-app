'use strict';

/**
 * Platform presets: name, colour and where to find the connection details.
 * No server URLs are built in, because platforms change their ingest servers.
 * The user always pastes the URL that their own dashboard shows.
 */
const PRESETS = [
  {
    id: 'twitch',
    name: 'Twitch',
    color: '#9146FF',
    help: 'Server URL: pick one from Twitch’s recommended ingest servers (help.twitch.tv/s/twitch-ingest-recommendation). Stream key: Creator Dashboard → Settings → Stream → Primary Stream Key.',
  },
  {
    id: 'kick',
    name: 'Kick',
    color: '#53FC18',
    help: 'Kick Creator Dashboard → Settings → Stream URL & Key. Copy both the Stream URL and the Stream Key.',
  },
  {
    id: 'youtube',
    name: 'YouTube',
    color: '#FF0033',
    help: 'YouTube Studio → Go live → Stream. Copy the Stream URL (or the RTMPS one) and the Stream key.',
  },
  {
    id: 'facebook',
    name: 'Facebook',
    color: '#0866FF',
    help: 'Facebook Live Producer → Streaming software. Copy the Server URL and the Stream key.',
  },
  {
    id: 'x',
    name: 'X',
    color: '#E7E9EA',
    help: 'X Media Studio → Producer → Sources. Copy the RTMP URL and stream key for your region.',
  },
  {
    id: 'tiktok',
    name: 'TikTok',
    color: '#FE2C55',
    help: 'TikTok LIVE Center / Live Producer. Copy the Server URL and Stream Key; they change every session.',
  },
  {
    id: 'trovo',
    name: 'Trovo',
    color: '#19D66B',
    help: 'Trovo Creator Studio → Stream settings. Copy the server URL and the stream key.',
  },
  {
    id: 'custom',
    name: 'Custom RTMP',
    color: '#8B95A7',
    help: 'Enter the RTMP or RTMPS server URL and the stream key your service gave you.',
  },
];

module.exports = { PRESETS };
