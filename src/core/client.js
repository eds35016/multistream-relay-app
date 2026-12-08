'use strict';

const net = require('node:net');
const tls = require('node:tls');
const { EventEmitter } = require('node:events');
const { RtmpSession } = require('./session');
const { parseRtmpUrl } = require('./url');
const { MSG, CSID, OUT_CHUNK_SIZE } = require('./constants');

const TXN = { CONNECT: 1, RELEASE: 2, FCPUBLISH: 3, CREATE_STREAM: 4, PUBLISH: 5, FCUNPUBLISH: 6, DELETE_STREAM: 7 };

function describeStatus(info) {
  if (!info || typeof info !== 'object') return '';
  return [info.code, info.description].filter(Boolean).join(': ');
}

/** Translate socket/TLS errors into messages a streamer can act on. */
function friendlyError(err) {
  if (!err) return new Error('Connection closed');
  const map = {
    ECONNREFUSED: 'Connection refused by the server',
    ENOTFOUND: 'Server name could not be resolved (check the server URL)',
    EAI_AGAIN: 'DNS lookup failed (check your internet connection)',
    ETIMEDOUT: 'Connection timed out',
    ECONNRESET: 'Connection reset by the server (check the stream key)',
    EPIPE: 'Connection closed by the server',
    ENETUNREACH: 'Network unreachable',
    EHOSTUNREACH: 'Host unreachable',
    CERT_HAS_EXPIRED: 'Server TLS certificate has expired',
    ERR_TLS_CERT_ALTNAME_INVALID: 'Server TLS certificate does not match the host name',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'Server uses a self-signed TLS certificate',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'Server TLS certificate could not be verified',
  };
  if (err.code && map[err.code]) {
    const e = new Error(map[err.code]);
    e.code = err.code;
    return e;
  }
  return err;
}

/**
 * Publishes a stream to a remote RTMP/RTMPS server the way OBS does:
 * connect -> releaseStream -> FCPublish -> createStream -> publish.
 *
 * Events after connect() resolves: 'close' (err?)
 */
class RtmpPublisher extends EventEmitter {
  /**
   * @param {{ url: string, streamKey: string, connectExtras?: object, tlsOptions?: object, timeoutMs?: number }} opts
   */
  constructor({ url, streamKey, connectExtras = {}, tlsOptions = {}, timeoutMs = 15000 }) {
    super();
    this.url = url;
    this.streamKey = String(streamKey || '');
    this.connectExtras = connectExtras;
    this.tlsOptions = tlsOptions;
    this.timeoutMs = timeoutMs;
    this.session = null;
    this.streamId = 0;
    this.publishing = false;
  }

  get backlog() {
    return this.session ? this.session.backlog : 0;
  }

  get flushedBytes() {
    return this.session ? this.session.flushedBytes : 0;
  }

  get closed() {
    return !this.session || this.session.closed;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const info = parseRtmpUrl(this.url); // throws synchronously -> rejects
      const key = this.streamKey;
      let settled = false;

      const onConnected = () => session.startClientHandshake();
      const socket = info.secure
        ? tls.connect(
            {
              host: info.host,
              port: info.port,
              servername: net.isIP(info.host) ? undefined : info.host,
              ...this.tlsOptions,
            },
            onConnected,
          )
        : net.connect({ host: info.host, port: info.port }, onConnected);
      socket.setKeepAlive(true, 15000);
      const session = new RtmpSession(socket, { role: 'client' });
      this.session = session;

      const timer = setTimeout(() => fail(new Error('Timed out while connecting')), this.timeoutMs);
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.destroy();
        reject(friendlyError(err));
      };

      session.on('handshake', () => {
        session.setOutChunkSize(OUT_CHUNK_SIZE);
        session.sendCommand('connect', TXN.CONNECT, [
          {
            app: info.app,
            type: 'nonprivate',
            flashVer: 'FMLE/3.0 (compatible; FMSc/1.0)',
            swfUrl: info.tcUrl,
            tcUrl: info.tcUrl,
            ...this.connectExtras,
          },
        ]);
      });

      session.on('command', (cmd) => {
        const status = cmd.args[0];
        switch (cmd.name) {
          case '_result':
            if (cmd.txn === TXN.CONNECT) {
              if (status && status.code && status.code !== 'NetConnection.Connect.Success') {
                fail(new Error(describeStatus(status)));
                return;
              }
              session.sendCommand('releaseStream', TXN.RELEASE, [null, key]);
              session.sendCommand('FCPublish', TXN.FCPUBLISH, [null, key]);
              session.sendCommand('createStream', TXN.CREATE_STREAM, [null]);
            } else if (cmd.txn === TXN.CREATE_STREAM) {
              this.streamId = Number(cmd.args[0]) || 1;
              session.sendCommand('publish', TXN.PUBLISH, [null, key, 'live'], {
                csid: CSID.STREAM_COMMAND,
                streamId: this.streamId,
              });
            }
            break;
          case '_error':
            if (cmd.txn === TXN.RELEASE || cmd.txn === TXN.FCPUBLISH) break; // harmless legacy calls
            if (!settled) fail(new Error(describeStatus(status) || 'Server rejected the connection'));
            break;
          case 'onStatus':
            if (status && status.code === 'NetStream.Publish.Start') {
              if (settled) break;
              settled = true;
              clearTimeout(timer);
              this.publishing = true;
              resolve();
            } else if (status && status.level === 'error') {
              const err = new Error(describeStatus(status) || 'Server reported an error');
              if (!settled) fail(err);
              else session.destroy(err);
            }
            break;
          case 'close':
            session.destroy(new Error('Server closed the connection'));
            break;
          default:
            break;
        }
      });

      session.on('close', (err) => {
        this.publishing = false;
        if (!settled) {
          fail(err || new Error('Server closed the connection before publishing started (check the stream key)'));
          return;
        }
        this.emit('close', err ? friendlyError(err) : null);
      });
    });
  }

  /** Send an audio (8), video (9) or data (18) message. Returns false if the socket is congested. */
  send(type, timestamp, payload) {
    if (!this.publishing) return false;
    const csid = type === MSG.AUDIO ? CSID.AUDIO : type === MSG.VIDEO ? CSID.VIDEO : CSID.DATA;
    return this.session.send(csid, type, this.streamId, timestamp, payload);
  }

  /** Gracefully end the broadcast and close the connection. */
  unpublish() {
    const s = this.session;
    if (!s || s.closed) return;
    if (this.publishing) {
      this.publishing = false;
      s.sendCommand('FCUnpublish', TXN.FCUNPUBLISH, [null, this.streamKey]);
      s.sendCommand('deleteStream', TXN.DELETE_STREAM, [null, this.streamId]);
    }
    s.end(3000);
  }

  destroy(err) {
    this.publishing = false;
    if (this.session) this.session.destroy(err);
  }
}

module.exports = { RtmpPublisher, friendlyError };
