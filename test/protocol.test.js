'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const amf0 = require('../src/core/amf0');
const { ChunkReader, encodeMessage } = require('../src/core/chunk');
const { parseRtmpUrl } = require('../src/core/url');
const { inspectVideo, inspectAudio } = require('../src/core/media');

test('AMF0 round-trips command values', () => {
  const values = ['connect', 1, { app: 'live', tcUrl: 'rtmp://x/live', n: 3.5, ok: true, nested: { a: null } }, null, undefined, ['a', 2]];
  const decoded = amf0.decodeAll(amf0.encode(...values));
  assert.deepEqual(decoded, values);
});

test('AMF0 encodes ECMA arrays and decodes them as objects', () => {
  const buf = amf0.encode(amf0.ecmaArray({ width: 1920, height: 1080 }));
  assert.equal(buf[0], 0x08);
  assert.deepEqual(amf0.decodeAll(buf), [{ width: 1920, height: 1080 }]);
});

test('AMF0 does not allow prototype pollution', () => {
  // Object with a "__proto__" key, hand-built.
  const key = Buffer.from('__proto__');
  const buf = Buffer.concat([
    Buffer.from([0x03, 0, key.length]),
    key,
    Buffer.from([0x03, 0, 1, 0x78, 0x01, 0x01, 0, 0, 0x09, 0, 0, 0x09]),
  ]);
  const [obj] = amf0.decodeAll(buf);
  assert.equal(Object.getPrototypeOf(obj), Object.prototype);
  assert.equal({}.x, undefined);
});

test('AMF0 rejects truncated input', () => {
  assert.throws(() => amf0.decodeAll(Buffer.from([0x02, 0x00, 0x05, 0x61])), RangeError);
});

function collect(chunkSize) {
  const out = [];
  const reader = new ChunkReader((m) => out.push(m));
  reader.setChunkSize(chunkSize);
  return { reader, out };
}

test('chunk writer/reader round-trip across chunk sizes and split points', () => {
  const payload = Buffer.alloc(10000);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  for (const chunkSize of [128, 1000, 4096, 65536]) {
    const msgs = [
      encodeMessage(6, 9, 1, 1234, payload, chunkSize),
      encodeMessage(4, 8, 1, 0x1000000 + 5, payload.subarray(0, 300), chunkSize), // extended timestamp
      encodeMessage(3, 20, 0, 0, Buffer.alloc(0), chunkSize),
      encodeMessage(400, 18, 1, 7, payload.subarray(0, 50), chunkSize), // 3-byte basic header
    ];
    const wire = Buffer.concat(msgs);
    for (const step of [1, 7, 333, wire.length]) {
      const { reader, out } = collect(chunkSize);
      for (let i = 0; i < wire.length; i += step) reader.push(wire.subarray(i, i + step));
      assert.equal(out.length, 4, `chunkSize ${chunkSize} step ${step}`);
      assert.deepEqual(out[0].payload, payload);
      assert.equal(out[0].timestamp, 1234);
      assert.equal(out[1].timestamp, 0x1000005);
      assert.equal(out[1].payload.length, 300);
      assert.equal(out[2].payload.length, 0);
      assert.equal(out[3].csid, 400);
      assert.equal(out[3].type, 18);
    }
  }
});

test('chunk reader handles compressed (type 1/2/3) headers like librtmp sends', () => {
  const body = (n) => Buffer.alloc(n, 0xab);
  const parts = [];
  // type 0: csid 4, ts 1000, len 10, type 9, stream 1
  parts.push(Buffer.from([0x04, 0x00, 0x03, 0xe8, 0x00, 0x00, 0x0a, 0x09, 1, 0, 0, 0]), body(10));
  // type 1: delta 33, len 5, type 8
  parts.push(Buffer.from([0x44, 0x00, 0x00, 0x21, 0x00, 0x00, 0x05, 0x08]), body(5));
  // type 2: delta 20 (same len/type)
  parts.push(Buffer.from([0x84, 0x00, 0x00, 0x14]), body(5));
  // type 3: new message reusing delta 20
  parts.push(Buffer.from([0xc4]), body(5));
  const { reader, out } = collect(128);
  reader.push(Buffer.concat(parts));
  assert.deepEqual(
    out.map((m) => [m.type, m.timestamp, m.payload.length, m.streamId]),
    [
      [9, 1000, 10, 1],
      [8, 1033, 5, 1],
      [8, 1053, 5, 1],
      [8, 1073, 5, 1],
    ],
  );
});

test('chunk reader enforces message size and chunk stream limits', () => {
  const r1 = new ChunkReader(() => {}, { maxMessageSize: 100 });
  assert.throws(() => r1.push(encodeMessage(3, 20, 0, 0, Buffer.alloc(200), 4096)), /exceeds/);
  const r2 = new ChunkReader(() => {}, { maxChunkStreams: 2 });
  r2.push(encodeMessage(3, 20, 0, 0, Buffer.alloc(1), 128));
  r2.push(encodeMessage(4, 20, 0, 0, Buffer.alloc(1), 128));
  assert.throws(() => r2.push(encodeMessage(5, 20, 0, 0, Buffer.alloc(1), 128)), /Too many/);
});

test('parseRtmpUrl handles common ingest URLs', () => {
  assert.deepEqual(parseRtmpUrl('rtmp://live.twitch.tv/app/'), {
    secure: false,
    host: 'live.twitch.tv',
    port: 1935,
    app: 'app',
    tcUrl: 'rtmp://live.twitch.tv/app',
  });
  const yt = parseRtmpUrl('rtmps://a.rtmps.youtube.com:443/live2');
  assert.equal(yt.secure, true);
  assert.equal(yt.port, 443);
  assert.equal(yt.app, 'live2');
  assert.equal(parseRtmpUrl('rtmps://host/app').port, 443);
  assert.equal(parseRtmpUrl('rtmp://host/a/b?x=1').app, 'a/b?x=1');
  assert.throws(() => parseRtmpUrl('http://host/app'), /rtmp/);
  assert.throws(() => parseRtmpUrl('rtmp://host'), /application path/);
  assert.throws(() => parseRtmpUrl(''), /empty/);
});

test('media inspection recognises H.264/AAC and Enhanced RTMP headers', () => {
  assert.deepEqual(inspectVideo(Buffer.from([0x17, 0x00, 0, 0, 0])), { keyframe: true, sequenceHeader: true, command: false, codec: 'H.264' });
  assert.equal(inspectVideo(Buffer.from([0x17, 0x01, 0, 0, 0])).sequenceHeader, false);
  assert.equal(inspectVideo(Buffer.from([0x27, 0x01, 0, 0, 0])).keyframe, false);
  const hevcSeq = Buffer.concat([Buffer.from([0x90]), Buffer.from('hvc1')]);
  assert.deepEqual(inspectVideo(hevcSeq), { keyframe: true, sequenceHeader: true, command: false, codec: 'HEVC' });
  const av1Frame = Buffer.concat([Buffer.from([0xa1]), Buffer.from('av01')]);
  assert.equal(inspectVideo(av1Frame).keyframe, false);
  assert.equal(inspectVideo(av1Frame).codec, 'AV1');
  assert.deepEqual(inspectAudio(Buffer.from([0xaf, 0x00, 0x12, 0x10])), { sequenceHeader: true, codec: 'AAC' });
  assert.equal(inspectAudio(Buffer.concat([Buffer.from([0x90]), Buffer.from('Opus')])).codec, 'Opus');
});
