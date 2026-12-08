'use strict';

const DEFAULT_PORTS = { 'rtmp:': 1935, 'rtmps:': 443 };

/**
 * Parse an ingest server URL such as rtmp://live.twitch.tv/app or
 * rtmps://a.rtmps.youtube.com:443/live2 into connection parameters.
 * The stream key is supplied separately (as OBS does).
 */
function parseRtmpUrl(serverUrl) {
  const raw = String(serverUrl || '').trim();
  if (!raw) throw new Error('Server URL is empty');
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Server URL is not a valid URL');
  }
  const protocol = u.protocol.toLowerCase();
  if (!(protocol in DEFAULT_PORTS)) throw new Error('Server URL must start with rtmp:// or rtmps://');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('Server URL is missing a host name');
  const port = u.port ? Number(u.port) : DEFAULT_PORTS[protocol];
  const app = u.pathname.replace(/^\/+|\/+$/g, '') + (u.search || '');
  if (!app) throw new Error('Server URL is missing the application path (for example /app)');
  const hostPart = u.port ? `${u.hostname}:${u.port}` : u.hostname;
  return {
    secure: protocol === 'rtmps:',
    host,
    port,
    app,
    tcUrl: `${protocol}//${hostPart}/${app}`,
  };
}

module.exports = { parseRtmpUrl };
