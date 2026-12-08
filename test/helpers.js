'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const amf0 = require('../src/core/amf0');
const { IngestServer } = require('../src/core/server');
const { RtmpPublisher } = require('../src/core/client');
const { MSG } = require('../src/core/constants');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 5000, interval = 20, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${message}`);
    await sleep(interval);
  }
}

// ---- synthetic FLV payloads (H.264 + AAC framing; bodies are filler) --------

const media = {
  metadata: () =>
    amf0.encode(
      '@setDataFrame',
      'onMetaData',
      amf0.ecmaArray({ width: 1280, height: 720, framerate: 30, videocodecid: 7, audiocodecid: 10, encoder: 'test-encoder' }),
    ),
  videoSeq: () => Buffer.from([0x17, 0x00, 0, 0, 0, 0x01, 0x64, 0x00, 0x1f, 0xff]),
  keyframe: (n) => Buffer.concat([Buffer.from([0x17, 0x01, 0, 0, 0]), Buffer.alloc(800, n & 0xff)]),
  interframe: (n) => Buffer.concat([Buffer.from([0x27, 0x01, 0, 0, 0]), Buffer.alloc(200, n & 0xff)]),
  audioSeq: () => Buffer.from([0xaf, 0x00, 0x12, 0x10]),
  audio: (n) => Buffer.concat([Buffer.from([0xaf, 0x01]), Buffer.alloc(64, n & 0xff)]),
};

/** Publishes a synthetic 30 fps stream (keyframe every `gop` frames) like OBS would. */
class FakeEncoder {
  constructor(url, key, { gop = 10 } = {}) {
    this.pub = new RtmpPublisher({ url, streamKey: key });
    this.gop = gop;
    this.frame = 0;
    this.timer = null;
  }

  async start() {
    await this.pub.connect();
    this.pub.send(MSG.DATA_AMF0, 0, media.metadata());
    this.pub.send(MSG.VIDEO, 0, media.videoSeq());
    this.pub.send(MSG.AUDIO, 0, media.audioSeq());
    this.timer = setInterval(() => this.sendFrame(), 33);
  }

  sendFrame() {
    const n = this.frame++;
    const ts = Math.round(n * 33.333);
    const kf = n % this.gop === 0;
    this.pub.send(MSG.VIDEO, ts, kf ? media.keyframe(n) : media.interframe(n));
    this.pub.send(MSG.AUDIO, ts + 5, media.audio(n));
  }

  stop() {
    clearInterval(this.timer);
    this.pub.unpublish();
  }

  kill() {
    clearInterval(this.timer);
    this.pub.destroy();
  }
}

/** A stand-in for Twitch/Kick/...: an RTMP server that records what it receives. */
class FakePlatform {
  constructor({ streamKey = 'platform-key', tls = null } = {}) {
    this.server = new IngestServer({ host: '127.0.0.1', port: 0, streamKey, tls });
    this.received = [];
    this.publishes = 0;
    this.unpublishes = [];
    this.server.on('publish', () => this.publishes++);
    this.server.on('unpublish', (_info, how) => this.unpublishes.push(how));
    this.server.on('media', (m) => this.received.push({ type: m.type, ts: m.timestamp, payload: m.payload }));
    this.server.on('data', (m) => this.received.push({ type: m.type, ts: m.timestamp, payload: m.payload }));
  }

  async start() {
    this.port = await this.server.listen();
    return this;
  }

  url(scheme = 'rtmp') {
    return `${scheme}://${scheme === 'rtmps' ? 'localhost' : '127.0.0.1'}:${this.port}/app`;
  }

  videoFrames() {
    return this.received.filter((m) => m.type === MSG.VIDEO && m.payload[1] === 1);
  }

  close() {
    return this.server.close();
  }
}

function findOpenssl() {
  const candidates = ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe'];
  for (const c of candidates) {
    try {
      execFileSync(c, ['version'], { stdio: 'ignore' });
      return c;
    } catch {
      // try next
    }
  }
  return null;
}

/** Self-signed cert for "localhost" via openssl, or null if openssl is unavailable. */
function makeLocalhostCert() {
  const openssl = findOpenssl();
  if (!openssl) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cert-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync(
    openssl,
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
    { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } },
  );
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert), keyFile: key, certFile: cert };
}

module.exports = { sleep, waitFor, media, FakeEncoder, FakePlatform, makeLocalhostCert };
