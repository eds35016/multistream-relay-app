'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const amf0 = require('../src/core/amf0');
const { RelayManager } = require('../src/core/relay-manager');
const { IngestServer } = require('../src/core/server');
const { RtmpPublisher } = require('../src/core/client');
const { MSG } = require('../src/core/constants');
const { sleep, waitFor, FakeEncoder, FakePlatform, makeLocalhostCert } = require('./helpers');

const INGEST_KEY = 'relay_test_key';

async function startManager(destinations, ingestOverrides = {}, opts = {}) {
  const manager = new RelayManager({ tickMs: 200, ...opts });
  await manager.configure({
    ingest: { bindAddress: '127.0.0.1', port: 0, streamKey: INGEST_KEY, reconnectGraceSec: 2, ...ingestOverrides },
    destinations,
  });
  return manager;
}

function ingestUrl(manager) {
  return `rtmp://127.0.0.1:${manager.listenPort}/live`;
}

function assertWellFormed(platform, label) {
  const r = platform.received;
  assert.ok(r.length > 0, `${label}: received nothing`);
  // Metadata and sequence headers come before any coded frame.
  const firstFrame = r.findIndex((m) => (m.type === MSG.VIDEO || m.type === MSG.AUDIO) && m.payload[1] === 1);
  const head = r.slice(0, firstFrame);
  assert.ok(head.some((m) => m.type === MSG.DATA_AMF0), `${label}: metadata missing`);
  assert.ok(head.some((m) => m.type === MSG.VIDEO && m.payload[1] === 0), `${label}: video sequence header missing`);
  assert.ok(head.some((m) => m.type === MSG.AUDIO && m.payload[1] === 0), `${label}: audio sequence header missing`);
  const meta = amf0.decodeAll(r.find((m) => m.type === MSG.DATA_AMF0).payload);
  assert.equal(meta[0], '@setDataFrame');
  assert.equal(meta[2].width, 1280);
  // The first coded frame is a video keyframe at timestamp 0.
  assert.equal(r[firstFrame].type, MSG.VIDEO, `${label}: first frame is not video`);
  assert.equal(r[firstFrame].payload[0], 0x17, `${label}: first frame is not a keyframe`);
  assert.equal(r[firstFrame].ts, 0, `${label}: timestamps not rebased`);
  // Per-track timestamps never go backwards.
  for (const type of [MSG.VIDEO, MSG.AUDIO]) {
    let last = -1;
    for (const m of r.slice(firstFrame)) {
      if (m.type !== type) continue;
      assert.ok(m.ts >= last, `${label}: type ${type} timestamp went backwards ${last} -> ${m.ts}`);
      last = m.ts;
    }
  }
}

test('relays one encoder to RTMP and RTMPS destinations, then ends cleanly', async (t) => {
  const cert = makeLocalhostCert();
  const plain = await new FakePlatform({ streamKey: 'key-a' }).start();
  const secure = cert ? await new FakePlatform({ streamKey: 'key-b', tls: { key: cert.key, cert: cert.cert } }).start() : null;
  if (!cert) t.diagnostic('openssl not found; skipping the RTMPS destination');

  const dests = [{ id: 'a', name: 'Plain', serverUrl: plain.url(), streamKey: 'key-a', enabled: true }];
  if (secure) dests.push({ id: 'b', name: 'Secure', serverUrl: secure.url('rtmps'), streamKey: 'key-b', enabled: true });
  const manager = await startManager(dests, {}, { tlsOptions: cert ? { ca: cert.cert } : {} });
  const statuses = [];
  manager.on('status', (s) => statuses.push(s));

  const enc = new FakeEncoder(ingestUrl(manager), INGEST_KEY);
  await enc.start();
  await waitFor(() => plain.videoFrames().length >= 40 && (!secure || secure.videoFrames().length >= 40), {
    timeout: 8000,
    message: 'frames at destinations',
  });

  assertWellFormed(plain, 'rtmp');
  if (secure) assertWellFormed(secure, 'rtmps');

  const snap = manager.snapshot();
  assert.equal(snap.ingest.status, 'live');
  assert.equal(snap.ingest.width, 1280);
  assert.equal(snap.ingest.videoCodec, 'H.264');
  assert.equal(snap.targets.a.state, 'live');
  assert.ok(statuses.some((s) => s.targets.a && s.targets.a.bitrateKbps > 0), 'bitrate never reported');

  enc.stop();
  await waitFor(() => plain.unpublishes.length === 1, { message: 'destination unpublish' });
  assert.equal(plain.unpublishes[0].clean, true, 'destination should see FCUnpublish/deleteStream');
  await waitFor(() => manager.snapshot().targets.a.state === 'idle', { message: 'target idle' });
  assert.equal(manager.snapshot().ingest.status, 'listening');

  await manager.shutdown();
  await plain.close();
  if (secure) await secure.close();
});

test('destination enabled mid-stream joins at the next keyframe', async () => {
  const p = await new FakePlatform().start();
  const dest = { id: 'late', name: 'Late', serverUrl: p.url(), streamKey: 'platform-key', enabled: false };
  const manager = await startManager([dest]);
  const enc = new FakeEncoder(ingestUrl(manager), INGEST_KEY);
  await enc.start();
  await sleep(700);
  assert.equal(p.received.length, 0);
  await manager.configure({ ingest: manager.ingestConfig, destinations: [{ ...dest, enabled: true }] });
  await waitFor(() => p.videoFrames().length >= 15, { message: 'late frames' });
  assertWellFormed(p, 'late join');
  enc.stop();
  await manager.shutdown();
  await p.close();
});

test('wrong destination key is retried with a readable error', async () => {
  const p = await new FakePlatform({ streamKey: 'right' }).start();
  const manager = await startManager([{ id: 'x', name: 'X', serverUrl: p.url(), streamKey: 'wrong', enabled: true }]);
  const enc = new FakeEncoder(ingestUrl(manager), INGEST_KEY);
  await enc.start();
  await waitFor(() => manager.snapshot().targets.x.state === 'retrying', { message: 'retrying state' });
  const snap = manager.snapshot().targets.x;
  assert.match(snap.lastError, /Invalid stream key/);
  assert.ok(snap.nextRetryAt > Date.now());
  assert.equal(p.publishes, 0);
  enc.stop();
  await manager.shutdown();
  await p.close();
});

test('destination outage is recovered by reconnecting', async () => {
  const p = await new FakePlatform().start();
  const port = p.port;
  const manager = await startManager([{ id: 'r', name: 'R', serverUrl: p.url(), streamKey: 'platform-key', enabled: true }]);
  const enc = new FakeEncoder(ingestUrl(manager), INGEST_KEY);
  await enc.start();
  await waitFor(() => p.videoFrames().length > 5, { message: 'first frames' });
  await p.close();
  await waitFor(() => manager.snapshot().targets.r.state === 'retrying', { message: 'retrying' });

  // Bring the "platform" back on the same port.
  const p2 = new FakePlatform();
  p2.server.port = port;
  await p2.start();
  await waitFor(() => p2.videoFrames().length > 10, { timeout: 10000, message: 'frames after reconnect' });
  assertWellFormed(p2, 'after reconnect');
  assert.equal(manager.snapshot().targets.r.state, 'live');
  enc.stop();
  await manager.shutdown();
  await p2.close();
});

test('encoder drop keeps destinations connected during the grace period', async (t) => {
  const p = await new FakePlatform().start();
  const manager = await startManager([{ id: 'g', name: 'G', serverUrl: p.url(), streamKey: 'platform-key', enabled: true }], {
    reconnectGraceSec: 3,
  });
  const enc1 = new FakeEncoder(ingestUrl(manager), INGEST_KEY);
  await enc1.start();
  await waitFor(() => p.videoFrames().length > 10, { message: 'frames before drop' });
  enc1.kill();
  await waitFor(() => manager.snapshot().ingest.status === 'reconnecting', { message: 'grace state' });
  await sleep(500);
  assert.equal(manager.snapshot().targets.g.state, 'live', 'destination should stay up during grace');
  const before = p.videoFrames().length;
  const beforeIdx = p.received.length;
  const lastTs = Math.max(...p.received.map((m) => m.ts));

  const enc2 = new FakeEncoder(ingestUrl(manager), INGEST_KEY);
  t.after(() => enc2.kill());
  await enc2.start();
  await waitFor(() => p.videoFrames().length > before + 10, { message: 'frames after encoder came back' });
  assert.equal(p.publishes, 1, 'destination should not have re-published');
  const after = p.received.slice(beforeIdx);
  assert.ok(after.every((m) => m.ts > lastTs), 'timestamps continue after the encoder reconnects');
  const firstFrame = after.find((m) => m.payload[1] === 1);
  assert.equal(firstFrame.payload[0], 0x17, 'resumes on a keyframe');
  enc2.stop();
  await waitFor(() => p.unpublishes.length === 1, { message: 'unpublish' });
  await manager.shutdown();
  await p.close();
});

test('grace period expiry ends the broadcast', async () => {
  const p = await new FakePlatform().start();
  const manager = await startManager([{ id: 'e', name: 'E', serverUrl: p.url(), streamKey: 'platform-key', enabled: true }], {
    reconnectGraceSec: 1,
  });
  const enc = new FakeEncoder(ingestUrl(manager), INGEST_KEY);
  await enc.start();
  await waitFor(() => p.videoFrames().length > 5, { message: 'frames' });
  enc.kill();
  await waitFor(() => p.unpublishes.length === 1, { timeout: 4000, message: 'unpublish after grace' });
  assert.equal(manager.snapshot().ingest.status, 'listening');
  await manager.shutdown();
  await p.close();
});

// ---- ingest security ---------------------------------------------------------

async function tryPublish(port, key) {
  const pub = new RtmpPublisher({ url: `rtmp://127.0.0.1:${port}/live`, streamKey: key, timeoutMs: 3000 });
  try {
    await pub.connect();
    return { ok: true, pub };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

test('ingest rejects wrong keys and bans repeat offenders', async () => {
  const server = new IngestServer({ host: '127.0.0.1', port: 0, streamKey: 'secret', banThreshold: 3, trustLoopback: false });
  const port = await server.listen();
  const bad = await tryPublish(port, 'guess');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Invalid stream key/);
  await tryPublish(port, 'guess2');
  await tryPublish(port, 'guess3'); // third failure -> banned
  assert.equal(server.isBanned('127.0.0.1'), true);
  const afterBan = await tryPublish(port, 'secret');
  assert.equal(afterBan.ok, false, 'banned IP cannot publish even with the right key');
  await server.close();
});

test('ingest accepts the right key and refuses a second encoder', async () => {
  const server = new IngestServer({ host: '127.0.0.1', port: 0, streamKey: 'secret' });
  const port = await server.listen();
  const first = await tryPublish(port, 'secret?some=param');
  assert.equal(first.ok, true);
  const second = await tryPublish(port, 'secret');
  assert.equal(second.ok, false);
  assert.match(second.error, /already streaming/);
  first.pub.destroy();
  await server.close();
});

test('ingest exposed beyond localhost requires a stream key', async () => {
  const server = new IngestServer({ host: '0.0.0.0', port: 0, streamKey: '' });
  const port = await server.listen();
  const res = await tryPublish(port, 'anything');
  assert.equal(res.ok, false);
  assert.match(res.error, /requires a stream key/);
  await server.close();
});

test('ingest drops clients that never publish and oversized pre-auth messages', async () => {
  const server = new IngestServer({ host: '127.0.0.1', port: 0, authTimeoutMs: 300 });
  const port = await server.listen();
  // Idle TCP client gets dropped after the auth timeout.
  const idle = net.connect(port, '127.0.0.1');
  const idleClosed = new Promise((r) => idle.on('close', r));
  idle.on('error', () => {});
  idle.resume();
  await idleClosed;

  // A client that completes the handshake then sends a 1 MB "command" is cut off.
  const server2 = new IngestServer({ host: '127.0.0.1', port: 0 });
  const port2 = await server2.listen();
  const sock = net.connect(port2, '127.0.0.1');
  sock.on('error', () => {});
  sock.resume(); // consume S0/S1/S2 so the close is observed
  const closed = new Promise((r) => sock.on('close', r));
  sock.write(Buffer.concat([Buffer.from([3]), Buffer.alloc(1536)]));
  await sleep(100);
  sock.write(Buffer.alloc(1536)); // C2
  const { encodeMessage } = require('../src/core/chunk');
  sock.write(encodeMessage(3, 20, 0, 0, Buffer.alloc(1024 * 1024), 128).subarray(0, 4096));
  await closed;
  await server.close();
  await server2.close();
});
