'use strict';

const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { RtmpSession } = require('./session');
const { UC, CSID, OUT_CHUNK_SIZE } = require('./constants');

/** Limits applied before a connection has presented a valid stream key. */
const PRE_AUTH_LIMITS = { maxMessageSize: 64 * 1024, maxChunkStreams: 8 };
/** Limits applied once publishing (trusted encoder). */
const PUBLISH_LIMITS = { maxMessageSize: 0xffffff, maxChunkStreams: 64 };

const BAN_WINDOW_MS = 10 * 60 * 1000;

function normalizeIp(addr) {
  if (!addr) return '';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

function isLoopback(ip) {
  return ip === '::1' || ip === 'localhost' || ip.startsWith('127.');
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

class IngestConnection {
  constructor(server, socket, ip) {
    this.server = server;
    this.socket = socket;
    this.ip = ip;
    this.id = ++IngestConnection.seq;
    this.connectObj = null;
    this.app = '';
    this.streamName = '';
    this.streamId = 1;
    this.publishing = false;
    this.ended = false;
    this.session = new RtmpSession(socket, { role: 'server', limits: PRE_AUTH_LIMITS });
    this.authTimer = setTimeout(() => {
      this.server.log('debug', `Closing ${ip}: no publish within ${server.authTimeoutMs / 1000}s`);
      this.session.destroy();
    }, server.authTimeoutMs);

    this.session.on('command', (cmd) => {
      try {
        this.onCommand(cmd);
      } catch (err) {
        this.session.destroy(err);
      }
    });
    this.session.on('data', (msg) => {
      if (this.publishing) this.server.emit('data', msg);
    });
    this.session.on('media', (msg) => {
      if (this.publishing) this.server.emit('media', msg);
    });
    this.session.on('close', (err) => this.onClose(err));
  }

  get info() {
    return {
      id: this.id,
      remoteAddress: this.ip,
      app: this.app,
      connectObj: this.connectObj || {},
    };
  }

  onCommand(cmd) {
    const s = this.session;
    switch (cmd.name) {
      case 'connect': {
        if (this.connectObj) return;
        this.connectObj = cmd.obj && typeof cmd.obj === 'object' ? cmd.obj : {};
        this.app = String(this.connectObj.app || '').replace(/^\/+|\/+$/g, '');
        s.sendWindowAckSize(5000000);
        s.sendPeerBandwidth(5000000, 2);
        s.setOutChunkSize(OUT_CHUNK_SIZE);
        s.sendCommand('_result', cmd.txn, [
          { fmsVer: 'FMS/3,0,1,123', capabilities: 31 },
          {
            level: 'status',
            code: 'NetConnection.Connect.Success',
            description: 'Connection succeeded.',
            objectEncoding: 0,
          },
        ]);
        break;
      }
      case 'releaseStream':
      case 'FCPublish':
        if (cmd.txn) s.sendCommand('_result', cmd.txn, [null]);
        break;
      case 'createStream':
        if (!this.connectObj) return s.destroy(new Error('createStream before connect'));
        s.sendCommand('_result', cmd.txn, [null, this.streamId]);
        break;
      case 'publish':
        this.onPublish(cmd);
        break;
      case 'FCUnpublish':
      case 'deleteStream':
      case 'closeStream':
        if (this.publishing) {
          this.publishing = false;
          this.server.onUnpublish(this, true);
        }
        break;
      case 'play':
      case 'play2':
        this.reject('NetStream.Play.Failed', 'Playback is not supported by this relay', cmd.streamId);
        break;
      default:
        break;
    }
  }

  onPublish(cmd) {
    if (!this.connectObj || this.publishing) return;
    this.streamName = String(cmd.args[0] ?? '');
    this.streamId = cmd.streamId || this.streamId;
    const key = this.streamName.split('?')[0];
    const verdict = this.server.authorize(this, key);
    if (!verdict.ok) {
      this.server.log('warn', `Rejected encoder from ${this.ip}: ${verdict.reason}`);
      this.reject('NetStream.Publish.BadName', verdict.reason, this.streamId);
      return;
    }
    clearTimeout(this.authTimer);
    this.session.reader.setLimits(PUBLISH_LIMITS);
    this.publishing = true;
    this.socket.setTimeout(this.server.idleTimeoutMs, () => {
      this.server.log('warn', `Encoder at ${this.ip} sent no data for ${this.server.idleTimeoutMs / 1000}s; dropping it`);
      this.session.destroy();
    });
    this.session.sendUserControl(UC.STREAM_BEGIN, this.streamId);
    this.session.sendCommand(
      'onStatus',
      0,
      [null, { level: 'status', code: 'NetStream.Publish.Start', description: 'Publishing started.' }],
      { csid: CSID.DATA, streamId: this.streamId },
    );
    this.server.onPublish(this);
  }

  reject(code, description, streamId) {
    this.session.sendCommand('onStatus', 0, [null, { level: 'error', code, description }], {
      csid: CSID.DATA,
      streamId: streamId || 0,
    });
    this.session.end(1000);
  }

  onClose(err) {
    clearTimeout(this.authTimer);
    this.server.connections.delete(this);
    if (this.publishing) {
      this.publishing = false;
      this.server.onUnpublish(this, false, err);
    }
  }
}
IngestConnection.seq = 0;

/**
 * RTMP ingest server that accepts a single publisher (OBS or any RTMP encoder)
 * and re-emits its audio/video/data messages.
 *
 * Hardened for exposure to the internet: optional TLS, constant-time stream
 * key checks, per-IP bans after repeated bad keys, connection caps, an auth
 * timeout and tight message limits until the publisher is authenticated.
 *
 * Events: 'publish' (info), 'unpublish' (info, { clean, error }), 'media' (msg),
 *         'data' (msg), 'log' ({ level, message }), 'error' (err)
 */
class IngestServer extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.host = opts.host || '127.0.0.1';
    this.port = opts.port ?? 1935;
    this.streamKey = opts.streamKey || '';
    this.tls = opts.tls || null;
    this.maxConnections = opts.maxConnections ?? 16;
    this.maxConnectionsPerIp = opts.maxConnectionsPerIp ?? 4;
    this.authTimeoutMs = opts.authTimeoutMs ?? 15000;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 30000;
    this.banThreshold = opts.banThreshold ?? 5;
    this.banDurationMs = opts.banDurationMs ?? 15 * 60 * 1000;
    // Loopback peers are never banned or per-IP limited: tunnel agents (ngrok,
    // playit, cloudflared) connect from 127.0.0.1 on behalf of everyone.
    this.trustLoopback = opts.trustLoopback ?? true;
    this.connections = new Set();
    this.failures = new Map(); // ip -> { count, firstAt, bannedUntil }
    this.activePublisher = null;
    this.server = null;
    this.cleanupTimer = null;
  }

  /** True when the server only accepts connections from this computer. */
  get localOnly() {
    return isLoopback(this.host);
  }

  log(level, message) {
    this.emit('log', { level, message });
  }

  listen() {
    return new Promise((resolve, reject) => {
      const srv = this.tls ? tls.createServer({ ...this.tls, handshakeTimeout: 10000 }) : net.createServer();
      srv.on('connection', (raw) => {
        // Runs before the TLS handshake for RTMPS, so banned peers cost nothing.
        if (this.isBanned(normalizeIp(raw.remoteAddress))) raw.destroy();
      });
      srv.on(this.tls ? 'secureConnection' : 'connection', (socket) => {
        if (!socket.destroyed) this.onSocket(socket);
      });
      if (this.tls) {
        srv.on('tlsClientError', (err, socket) => {
          this.log('debug', `TLS handshake failed from ${normalizeIp(socket && socket.remoteAddress)}: ${err.message}`);
        });
      }
      const onError = (err) => {
        this.server = null;
        reject(friendlyListenError(err, this.host, this.port));
      };
      srv.once('error', onError);
      srv.listen({ host: this.host, port: this.port }, () => {
        srv.removeListener('error', onError);
        srv.on('error', (err) => this.emit('error', err));
        this.port = srv.address().port;
        this.cleanupTimer = setInterval(() => this.pruneFailures(), 60 * 1000);
        this.cleanupTimer.unref();
        resolve(this.port);
      });
      this.server = srv;
    });
  }

  close() {
    clearInterval(this.cleanupTimer);
    for (const conn of this.connections) conn.session.destroy();
    const srv = this.server;
    this.server = null;
    if (!srv) return Promise.resolve();
    return new Promise((resolve) => srv.close(() => resolve()));
  }

  onSocket(socket) {
    const ip = normalizeIp(socket.remoteAddress);
    if (this.isBanned(ip)) {
      socket.destroy();
      return;
    }
    if (this.connections.size >= this.maxConnections) {
      this.log('warn', `Too many connections; refusing ${ip}`);
      socket.destroy();
      return;
    }
    if (!(this.trustLoopback && isLoopback(ip))) {
      let fromIp = 0;
      for (const c of this.connections) if (c.ip === ip) fromIp++;
      if (fromIp >= this.maxConnectionsPerIp) {
        socket.destroy();
        return;
      }
    }
    socket.on('error', () => {});
    this.log('debug', `Connection from ${ip}`);
    this.connections.add(new IngestConnection(this, socket, ip));
  }

  authorize(conn, key) {
    if (this.streamKey) {
      if (!safeEqual(key, this.streamKey)) {
        this.recordFailure(conn.ip);
        return { ok: false, reason: 'Invalid stream key' };
      }
    } else if (!this.localOnly) {
      return { ok: false, reason: 'This relay requires a stream key' };
    }
    if (this.activePublisher && this.activePublisher !== conn) {
      return { ok: false, reason: 'Another encoder is already streaming to this relay' };
    }
    this.failures.delete(conn.ip);
    return { ok: true };
  }

  recordFailure(ip) {
    if (this.trustLoopback && isLoopback(ip)) return;
    const now = Date.now();
    let f = this.failures.get(ip);
    if (!f || now - f.firstAt > BAN_WINDOW_MS) {
      f = { count: 0, firstAt: now, bannedUntil: 0 };
      this.failures.set(ip, f);
    }
    f.count++;
    if (f.count >= this.banThreshold) {
      f.bannedUntil = now + this.banDurationMs;
      this.log('warn', `Blocked ${ip} for ${Math.round(this.banDurationMs / 60000)} min after ${f.count} invalid stream keys`);
      for (const c of this.connections) if (c.ip === ip) c.session.destroy();
    }
  }

  isBanned(ip) {
    const f = this.failures.get(ip);
    return !!f && f.bannedUntil > Date.now();
  }

  pruneFailures() {
    const now = Date.now();
    for (const [ip, f] of this.failures) {
      if (f.bannedUntil < now && now - f.firstAt > BAN_WINDOW_MS) this.failures.delete(ip);
    }
  }

  onPublish(conn) {
    this.activePublisher = conn;
    this.log('info', `Encoder connected from ${conn.ip}${conn.app ? ` (app "${conn.app}")` : ''}`);
    this.emit('publish', conn.info);
  }

  onUnpublish(conn, clean, error) {
    if (this.activePublisher !== conn) return;
    this.activePublisher = null;
    this.emit('unpublish', conn.info, { clean, error });
  }
}

function friendlyListenError(err, host, port) {
  if (err.code === 'EADDRINUSE') {
    return new Error(`Port ${port} is already in use. Close the other RTMP server or pick a different port.`);
  }
  if (err.code === 'EACCES') {
    return new Error(`Permission denied listening on ${host}:${port}. Ports below 1024 need admin rights; try 1935.`);
  }
  if (err.code === 'EADDRNOTAVAIL') {
    return new Error(`Address ${host} is not available on this computer.`);
  }
  return err;
}

module.exports = { IngestServer, isLoopback, normalizeIp };
