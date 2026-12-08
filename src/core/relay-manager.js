'use strict';

const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const amf0 = require('./amf0');
const { IngestServer, isLoopback } = require('./server');
const { RelayTarget } = require('./relay-target');
const { inspectVideo, inspectAudio } = require('./media');
const { MSG } = require('./constants');

const ENHANCED_CONNECT_KEYS = ['fourCcList', 'videoFourCcInfoMap', 'audioFourCcInfoMap', 'capsEx'];

/** Random, URL-safe stream key with ~190 bits of entropy. */
function generateStreamKey() {
  return `relay_${crypto.randomBytes(24).toString('base64url')}`;
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

/**
 * Wires the ingest server to the configured destinations.
 *
 * Emits: 'status' (snapshot, about once per second and on state changes)
 *        'log'    ({ time, level, message })
 */
class RelayManager extends EventEmitter {
  constructor({ tlsOptions = {}, tickMs = 1000, debug = false } = {}) {
    super();
    this.tlsOptions = tlsOptions; // extra TLS options for outgoing RTMPS (tests)
    this.debug = debug;
    this.server = null;
    this.listenKey = null;
    this.ingestConfig = null;
    this.ingestStatus = 'stopped';
    this.ingestError = null;
    this.graceMs = 30000;
    this.graceTimer = null;
    this.graceEndsAt = null;
    this.broadcasting = false;
    this.publisher = null;
    this.publishSince = null;

    this.metadata = null;
    this.metadataPayload = null;
    this.videoSequenceHeader = null;
    this.audioSequenceHeader = null;
    this.hasVideo = false;
    this.videoCodec = '';
    this.audioCodec = '';

    this.targets = new Map();
    this.enabled = new Map();
    this.prevBytes = new Map();
    this.targetKbps = new Map();

    this.bytesCounter = 0;
    this.frameCounter = 0;
    this.ingestBytesPerSec = 0;
    this.ingestFps = 0;
    this.lastTick = Date.now();
    this.tickTimer = setInterval(() => this.tick(), tickMs);
    this.tickTimer.unref();
    this.statusTimer = null;
    this.configQueue = Promise.resolve();
  }

  log(level, message) {
    if (level === 'debug' && !this.debug) return;
    this.emit('log', { time: Date.now(), level, message });
  }

  /**
   * Apply configuration. Calls are serialised.
   * @param {{ ingest: object, destinations: object[] }} config
   */
  configure(config) {
    const run = () => this.applyConfig(config);
    this.configQueue = this.configQueue.then(run, run);
    return this.configQueue;
  }

  async applyConfig({ ingest, destinations }) {
    this.graceMs = Math.max(0, Number(ingest.reconnectGraceSec ?? 30)) * 1000;
    const listenKey = JSON.stringify([ingest.bindAddress, ingest.port, ingest.tlsEnabled, ingest.tlsCertFile, ingest.tlsKeyFile]);
    this.ingestConfig = { ...ingest };
    if (listenKey !== this.listenKey || !this.server) {
      this.listenKey = listenKey;
      await this.restartServer(ingest);
    } else {
      this.server.streamKey = ingest.streamKey || '';
    }
    this.syncTargets(destinations || []);
    this.emitStatusSoon();
  }

  async restartServer(ingest) {
    if (this.server) {
      const old = this.server;
      this.server = null;
      await old.close();
      old.removeAllListeners();
    }
    let tlsCreds = null;
    if (ingest.tlsEnabled) {
      try {
        tlsCreds = { cert: fs.readFileSync(ingest.tlsCertFile), key: fs.readFileSync(ingest.tlsKeyFile) };
      } catch (err) {
        this.setIngestStatus('error', `Could not read the TLS certificate or key: ${err.message}`);
        this.log('error', this.ingestError);
        return;
      }
    }
    const server = new IngestServer({
      host: ingest.bindAddress || '127.0.0.1',
      port: Number(ingest.port) || 0,
      streamKey: ingest.streamKey || '',
      tls: tlsCreds,
    });
    server.on('log', (e) => this.log(e.level, `Ingest: ${e.message}`));
    server.on('error', (err) => this.log('error', `Ingest server error: ${err.message}`));
    server.on('publish', (info) => this.onPublish(info));
    server.on('unpublish', (info, how) => this.onUnpublish(info, how));
    server.on('media', (msg) => this.onMedia(msg));
    server.on('data', (msg) => this.onData(msg));
    this.setIngestStatus('starting');
    try {
      await server.listen();
      this.server = server;
      this.setIngestStatus(this.broadcasting ? 'reconnecting' : 'listening');
      const scheme = tlsCreds ? 'rtmps' : 'rtmp';
      this.log('info', `Listening for your encoder on ${scheme}://${server.host}:${server.port}`);
      if (!server.localOnly && !server.streamKey) {
        this.log('warn', 'The relay is reachable from other computers but has no stream key; publishes will be refused.');
      }
    } catch (err) {
      server.removeAllListeners();
      this.setIngestStatus('error', err.message);
      this.log('error', err.message);
    }
  }

  get listenPort() {
    return this.server ? this.server.port : Number(this.ingestConfig && this.ingestConfig.port) || 0;
  }

  syncTargets(destinations) {
    const seen = new Set();
    for (const d of destinations) {
      seen.add(d.id);
      let t = this.targets.get(d.id);
      if (!t) {
        t = new RelayTarget(d, this, { tlsOptions: this.tlsOptions });
        t.on('log', (e) => this.log(e.level, e.message));
        t.on('state', () => this.emitStatusSoon());
        this.targets.set(d.id, t);
      } else {
        t.update(d);
      }
      this.enabled.set(d.id, !!d.enabled);
      if (d.enabled && this.broadcasting) t.start();
      else if (!d.enabled && t.wanted) t.stop();
    }
    for (const [id, t] of this.targets) {
      if (seen.has(id)) continue;
      t.stop();
      t.removeAllListeners();
      this.targets.delete(id);
      this.enabled.delete(id);
      this.prevBytes.delete(id);
      this.targetKbps.delete(id);
    }
  }

  setIngestStatus(status, error = null) {
    this.ingestStatus = status;
    this.ingestError = error;
    this.emitStatusSoon();
  }

  /** Enhanced-RTMP capabilities announced by the encoder, passed on to destinations. */
  connectExtras() {
    const obj = (this.publisher && this.publisher.connectObj) || {};
    const extras = {};
    for (const k of ENHANCED_CONNECT_KEYS) if (obj[k] !== undefined) extras[k] = obj[k];
    return extras;
  }

  resetStreamCache() {
    this.metadata = null;
    this.metadataPayload = null;
    this.videoSequenceHeader = null;
    this.audioSequenceHeader = null;
    this.hasVideo = false;
    this.videoCodec = '';
    this.audioCodec = '';
  }

  onPublish(info) {
    const resuming = this.graceTimer !== null;
    clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.graceEndsAt = null;
    this.publisher = info;
    this.resetStreamCache();
    if (!resuming) this.publishSince = Date.now();
    this.broadcasting = true;
    this.setIngestStatus('live');
    this.log('info', resuming ? 'Encoder reconnected; resuming all destinations' : 'Encoder is live; starting destinations');
    for (const [id, t] of this.targets) {
      if (!this.enabled.get(id)) continue;
      if (resuming && t.wanted) t.beginSegment();
      else t.start();
    }
  }

  onUnpublish(info, { clean, error }) {
    if (this.publisher && this.publisher.id !== info.id) return;
    this.publisher = null;
    if (clean || this.graceMs <= 0) {
      this.endBroadcast('Encoder stopped streaming');
      return;
    }
    const why = error && error.message ? ` (${error.message})` : '';
    this.log('warn', `Encoder disconnected unexpectedly${why}; keeping destinations connected for ${Math.round(this.graceMs / 1000)}s`);
    this.graceEndsAt = Date.now() + this.graceMs;
    this.setIngestStatus('reconnecting');
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      this.graceEndsAt = null;
      this.endBroadcast('Encoder did not come back');
    }, this.graceMs);
  }

  endBroadcast(reason) {
    clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.graceEndsAt = null;
    const wasBroadcasting = this.broadcasting;
    this.broadcasting = false;
    this.publishSince = null;
    this.resetStreamCache();
    for (const t of this.targets.values()) if (t.wanted) t.stop(true);
    if (this.server) this.setIngestStatus('listening');
    if (wasBroadcasting) this.log('info', `${reason}; ended the broadcast on all destinations`);
  }

  onMedia(msg) {
    let info;
    if (msg.type === MSG.VIDEO) {
      info = inspectVideo(msg.payload);
      this.hasVideo = true;
      if (info.codec) this.videoCodec = info.codec;
      if (info.sequenceHeader) this.videoSequenceHeader = msg.payload;
      else if (!info.command) this.frameCounter++;
    } else {
      info = inspectAudio(msg.payload);
      if (info.codec) this.audioCodec = info.codec;
      if (info.sequenceHeader) this.audioSequenceHeader = msg.payload;
    }
    this.bytesCounter += msg.payload.length;
    for (const t of this.targets.values()) t.onMessage(msg, info);
  }

  onData(msg) {
    let values = [];
    try {
      values = amf0.decodeAll(msg.payload);
    } catch {
      // forward undecodable data untouched
    }
    let payload = msg.payload;
    let metadata = null;
    if (values[0] === '@setDataFrame' && values[1] === 'onMetaData') {
      metadata = values[2];
    } else if (values[0] === 'onMetaData') {
      metadata = values[1];
      payload = amf0.encode('@setDataFrame', 'onMetaData', amf0.ecmaArray(metadata || {}));
    }
    const isMeta = !!metadata && typeof metadata === 'object';
    if (isMeta) {
      this.metadata = metadata;
      this.metadataPayload = payload;
      if (metadata.videocodecid !== undefined || metadata.width) this.hasVideo = true;
    }
    const out = payload === msg.payload ? msg : { ...msg, payload };
    this.bytesCounter += payload.length;
    for (const t of this.targets.values()) t.onMessage(out, { metadata: isMeta });
  }

  tick() {
    const now = Date.now();
    const dt = Math.max(1, now - this.lastTick);
    this.lastTick = now;
    const rate = (this.bytesCounter * 1000) / dt;
    this.ingestBytesPerSec = this.ingestBytesPerSec ? this.ingestBytesPerSec * 0.5 + rate * 0.5 : rate;
    this.ingestFps = (this.frameCounter * 1000) / dt;
    this.bytesCounter = 0;
    this.frameCounter = 0;
    if (!this.publisher) {
      this.ingestBytesPerSec = 0;
      this.ingestFps = 0;
    }
    for (const [id, t] of this.targets) {
      t.tick(dt);
      const prev = this.prevBytes.get(id) ?? t.bytesOut;
      this.prevBytes.set(id, t.bytesOut);
      const kbps = ((t.bytesOut - prev) * 8) / dt;
      const old = this.targetKbps.get(id) || 0;
      this.targetKbps.set(id, t.state === 'live' ? (old ? old * 0.5 + kbps * 0.5 : kbps) : 0);
    }
    this.emitStatus();
  }

  emitStatusSoon() {
    if (this.statusTimer) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.emitStatus();
    }, 50);
  }

  emitStatus() {
    this.emit('status', this.snapshot());
  }

  ingestUrls() {
    const cfg = this.ingestConfig || {};
    const scheme = cfg.tlsEnabled ? 'rtmps' : 'rtmp';
    const port = this.listenPort;
    const host = cfg.bindAddress || '127.0.0.1';
    const urls = [];
    if (isLoopback(host)) {
      urls.push({ label: 'This computer', url: `${scheme}://${host === 'localhost' ? '127.0.0.1' : host}:${port}/live` });
    } else if (host === '0.0.0.0' || host === '::') {
      urls.push({ label: 'This computer', url: `${scheme}://127.0.0.1:${port}/live` });
      for (const ip of lanAddresses()) urls.push({ label: 'Local network', url: `${scheme}://${ip}:${port}/live` });
      urls.push({ label: 'Internet', url: `${scheme}://<your public IP or domain>:${port}/live` });
    } else {
      urls.push({ label: 'Configured address', url: `${scheme}://${host}:${port}/live` });
    }
    return urls;
  }

  snapshot() {
    const m = this.metadata || {};
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const targets = {};
    let totalKbps = 0;
    for (const [id, t] of this.targets) {
      const kbps = this.targetKbps.get(id) || 0;
      totalKbps += kbps;
      targets[id] = { ...t.snapshot(), bitrateKbps: Math.round(kbps) };
    }
    return {
      ingest: {
        status: this.ingestStatus,
        error: this.ingestError,
        urls: this.ingestUrls(),
        exposed: !!this.server && !this.server.localOnly,
        secure: !!(this.ingestConfig && this.ingestConfig.tlsEnabled),
        since: this.publishSince,
        graceEndsAt: this.graceEndsAt,
        remoteAddress: this.publisher ? this.publisher.remoteAddress : null,
        bitrateKbps: Math.round((this.ingestBytesPerSec * 8) / 1000),
        fps: Math.round(this.ingestFps * 10) / 10,
        width: num(m.width),
        height: num(m.height),
        frameRate: num(m.framerate) ?? num(m.videoframerate),
        videoCodec: this.videoCodec,
        audioCodec: this.audioCodec,
        audioSampleRate: num(m.audiosamplerate),
        audioChannels: num(m.audiochannels) ?? (m.stereo === true ? 2 : m.stereo === false ? 1 : null),
        encoder: typeof m.encoder === 'string' ? m.encoder : null,
      },
      targets,
      totalOutKbps: Math.round(totalKbps),
    };
  }

  /** Gracefully end all broadcasts and stop listening. */
  async shutdown() {
    clearInterval(this.tickTimer);
    clearTimeout(this.statusTimer);
    clearTimeout(this.graceTimer);
    for (const t of this.targets.values()) t.stop(true);
    if (this.server) {
      const s = this.server;
      this.server = null;
      s.removeAllListeners();
      await s.close();
    }
    await new Promise((r) => setTimeout(r, 300)); // let unpublish commands flush
  }
}

module.exports = { RelayManager, generateStreamKey };
