'use strict';

const { EventEmitter } = require('node:events');
const { RtmpPublisher } = require('./client');
const { parseRtmpUrl } = require('./url');
const { MSG } = require('./constants');

const MAX_RETRY_DELAY_MS = 30000;
const STABLE_AFTER_MS = 60000;
const STALL_TIMEOUT_MS = 20000;

/**
 * One output destination (Twitch, Kick, ...). Owns an RtmpPublisher, forwards
 * the ingest stream to it, and reconnects with exponential backoff.
 *
 * Every (re)connection starts a fresh broadcast at the next keyframe with
 * timestamps rebased to zero. If the upload cannot keep up, whole GOPs are
 * dropped until the socket buffer drains, instead of building unbounded lag.
 *
 * States: idle | connecting | live | retrying | error
 */
class RelayTarget extends EventEmitter {
  /**
   * @param {{ id: string, name: string, serverUrl: string, streamKey: string }} dest
   * @param {object} hub  RelayManager (provides cached headers and ingest stats)
   * @param {{ tlsOptions?: object }} [opts]
   */
  constructor(dest, hub, opts = {}) {
    super();
    this.dest = { ...dest };
    this.hub = hub;
    this.tlsOptions = opts.tlsOptions || {};
    this.state = 'idle';
    this.wanted = false;
    this.publisher = null;
    this.attempt = 0;
    this.retryTimer = null;
    this.nextRetryAt = null;
    this.lastError = null;
    this.liveSince = null;
    this.bytesOut = 0;
    this.dropped = 0;
    this.congested = false;
    this.inBase = null;
    this.outBase = 0;
    this.lastOut = 0;
    this.lastFlushed = 0;
    this.stalledMs = 0;
  }

  log(level, message) {
    this.emit('log', { level, message: `${this.dest.name}: ${message}` });
  }

  setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', state);
  }

  /** Apply edited settings. Reconnects if the server or key changed while running. */
  update(dest) {
    const changed = dest.serverUrl !== this.dest.serverUrl || dest.streamKey !== this.dest.streamKey;
    this.dest = { ...dest };
    if (changed && this.wanted) {
      this.stop(false);
      this.start();
    }
  }

  start() {
    if (this.wanted) return;
    this.wanted = true;
    this.attempt = 0;
    this.lastError = null;
    this.connect();
  }

  /** @param {boolean} [graceful=true] send FCUnpublish/deleteStream before closing */
  stop(graceful = true) {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.nextRetryAt = null;
    const pub = this.publisher;
    this.publisher = null;
    if (pub) {
      if (graceful) pub.unpublish();
      else pub.destroy();
      this.log('info', 'stopped');
    }
    this.liveSince = null;
    this.setState('idle');
  }

  async connect() {
    try {
      parseRtmpUrl(this.dest.serverUrl);
      if (!this.dest.streamKey) throw new Error('Stream key is missing');
    } catch (err) {
      this.lastError = err.message;
      this.log('error', err.message);
      this.setState('error');
      return;
    }

    this.setState('connecting');
    const pub = new RtmpPublisher({
      url: this.dest.serverUrl,
      streamKey: this.dest.streamKey,
      connectExtras: this.hub.connectExtras(),
      tlsOptions: this.tlsOptions,
    });
    this.publisher = pub;
    try {
      await pub.connect();
    } catch (err) {
      if (this.publisher !== pub) return;
      this.publisher = null;
      this.onFailure(err);
      return;
    }
    if (this.publisher !== pub || !this.wanted) {
      pub.destroy();
      return;
    }

    pub.on('close', (err) => {
      if (this.publisher !== pub) return;
      this.publisher = null;
      this.onFailure(err || new Error('Server closed the connection'));
    });

    this.liveSince = Date.now();
    this.lastError = null;
    this.congested = false;
    this.lastFlushed = pub.flushedBytes;
    this.stalledMs = 0;
    this.outBase = 0;
    this.lastOut = 0;
    this.beginSegment();
    this.sendHeaders(0);
    this.setState('live');
    this.log('info', 'live');
  }

  onFailure(err) {
    const message = (err && err.message) || 'Disconnected';
    this.lastError = message;
    if (!this.wanted) {
      this.setState('idle');
      return;
    }
    if (this.liveSince && Date.now() - this.liveSince > STABLE_AFTER_MS) this.attempt = 0;
    this.liveSince = null;
    this.attempt++;
    const base = Math.min(MAX_RETRY_DELAY_MS, 1000 * 2 ** (this.attempt - 1));
    const delay = Math.round(base * (0.85 + Math.random() * 0.3));
    this.nextRetryAt = Date.now() + delay;
    this.log('warn', `${message} — retrying in ${Math.round(delay / 1000)}s`);
    this.setState('retrying');
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.nextRetryAt = null;
      if (this.wanted) this.connect();
    }, delay);
  }

  /** Wait for the next keyframe, then continue output timestamps from where they left off. */
  beginSegment() {
    this.inBase = null;
    if (this.lastOut > 0) this.outBase = this.lastOut + 33;
  }

  sendHeaders(ts) {
    const pub = this.publisher;
    const h = this.hub;
    if (h.metadataPayload) this.write(pub, MSG.DATA_AMF0, ts, h.metadataPayload);
    if (h.videoSequenceHeader) this.write(pub, MSG.VIDEO, ts, h.videoSequenceHeader);
    if (h.audioSequenceHeader) this.write(pub, MSG.AUDIO, ts, h.audioSequenceHeader);
  }

  highWater() {
    return Math.max(2 * 1024 * 1024, (this.hub.ingestBytesPerSec || 0) * 4);
  }

  lowWater() {
    return Math.max(256 * 1024, (this.hub.ingestBytesPerSec || 0) * 0.5);
  }

  /**
   * Forward one ingest message.
   * @param {{ type: number, timestamp: number, payload: Buffer }} msg
   * @param {{ keyframe?: boolean, sequenceHeader?: boolean, metadata?: boolean }} info
   */
  onMessage(msg, info) {
    const pub = this.publisher;
    if (this.state !== 'live' || !pub) return;
    const isHeader = !!(info.sequenceHeader || info.metadata);

    if (this.inBase === null) {
      if (isHeader) {
        this.write(pub, msg.type, this.outBase, msg.payload);
        return;
      }
      // Start each segment on a keyframe (or the first audio frame for audio-only streams).
      if (this.hub.hasVideo && !(msg.type === MSG.VIDEO && info.keyframe)) return;
      if (msg.type === MSG.DATA_AMF0) return;
      this.inBase = msg.timestamp;
    }

    const delta = (msg.timestamp - this.inBase) | 0;
    if (delta < 0) {
      if (isHeader) this.write(pub, msg.type, this.lastOut, msg.payload);
      return; // packet from before the start point
    }
    const out = (this.outBase + delta) >>> 0;

    if (!isHeader) {
      const backlog = pub.backlog;
      if (this.congested) {
        const canResume = msg.type === MSG.VIDEO ? info.keyframe : !this.hub.hasVideo;
        if (backlog <= this.lowWater() && canResume) {
          this.congested = false;
          this.log('info', 'upload caught up; resuming');
        } else {
          this.dropped++;
          return;
        }
      } else if (backlog > this.highWater()) {
        this.congested = true;
        this.dropped++;
        this.log('warn', `upload is falling behind (${Math.round(backlog / 1024)} KB queued); dropping frames`);
        return;
      }
    }

    this.write(pub, msg.type, out, msg.payload);
    if (out > this.lastOut) this.lastOut = out;
  }

  write(pub, type, ts, payload) {
    if (!pub.publishing) return;
    pub.send(type, ts, payload);
    this.bytesOut += payload.length;
  }

  /** Called once per second by the manager. Detects stalled connections. */
  tick(dtMs) {
    const pub = this.publisher;
    if (this.state !== 'live' || !pub) {
      this.stalledMs = 0;
      return;
    }
    const flushed = pub.flushedBytes;
    if (pub.backlog > 0 && flushed === this.lastFlushed) {
      this.stalledMs += dtMs;
      if (this.stalledMs >= STALL_TIMEOUT_MS) {
        this.stalledMs = 0;
        pub.destroy(new Error(`Connection stalled (no data accepted for ${STALL_TIMEOUT_MS / 1000}s)`));
      }
    } else {
      this.stalledMs = 0;
    }
    this.lastFlushed = flushed;
  }

  snapshot() {
    return {
      id: this.dest.id,
      state: this.state,
      lastError: this.lastError,
      liveSince: this.liveSince,
      nextRetryAt: this.nextRetryAt,
      attempt: this.attempt,
      bytesOut: this.bytesOut,
      dropped: this.dropped,
      backlogBytes: this.publisher ? this.publisher.backlog : 0,
      congested: this.congested,
    };
  }
}

module.exports = { RelayTarget };
