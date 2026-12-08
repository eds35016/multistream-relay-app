'use strict';

/**
 * End-to-end interop test against an independent RTMP implementation:
 *   FFmpeg (H.264/AAC encoder) -> relay ingest -> relay output -> FFmpeg (listening RTMP server) -> .flv
 * The recorded file is then decoded to make sure it is a valid, complete stream.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { RelayManager } = require('../../src/core/relay-manager');

let ffmpeg = process.env.FFMPEG_PATH;
if (!ffmpeg) {
  try {
    ffmpeg = require('ffmpeg-static');
  } catch {
    ffmpeg = null;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function run(args, { timeoutMs = 30000 } = {}) {
  const child = spawn(ffmpeg, ['-hide_banner', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const done = new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
  return { child, done };
}

test('FFmpeg encoder -> relay -> FFmpeg server produces a valid recording', { skip: !ffmpeg && 'ffmpeg not available' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-e2e-'));
  const out = path.join(dir, 'received.flv');
  const destPort = await freePort();

  // "Platform": FFmpeg in RTMP listen mode, remuxing what it receives to a file.
  const sink = run(['-loglevel', 'warning', '-listen', '1', '-i', `rtmp://127.0.0.1:${destPort}/app/dest-key`, '-c', 'copy', '-f', 'flv', out], {
    timeoutMs: 40000,
  });
  await new Promise((r) => setTimeout(r, 1000)); // let it start listening

  const manager = new RelayManager();
  const logs = [];
  manager.on('log', (e) => logs.push(`${e.level}: ${e.message}`));
  await manager.configure({
    ingest: { bindAddress: '127.0.0.1', port: 0, streamKey: 'ingest-key', reconnectGraceSec: 0 },
    destinations: [{ id: 'ff', name: 'FFmpeg', serverUrl: `rtmp://127.0.0.1:${destPort}/app`, streamKey: 'dest-key', enabled: true }],
  });

  // "OBS": FFmpeg encoding a 6 second test pattern with a 1 s GOP.
  const source = run(
    [
      '-loglevel', 'warning',
      '-re',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '6',
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '30', '-pix_fmt', 'yuv420p', '-b:v', '1500k',
      '-c:a', 'aac', '-b:a', '128k',
      '-f', 'flv', `rtmp://127.0.0.1:${manager.listenPort}/live/ingest-key`,
    ],
    { timeoutMs: 30000 },
  );

  const src = await source.done;
  assert.equal(src.code, 0, `source ffmpeg failed:\n${src.stderr}\n${logs.join('\n')}`);
  const snk = await sink.done;
  assert.equal(snk.code, 0, `sink ffmpeg failed:\n${snk.stderr}\n${logs.join('\n')}`);
  await manager.shutdown();

  assert.ok(logs.some((l) => l.includes('FFmpeg: live')), `destination never went live:\n${logs.join('\n')}`);
  assert.ok(fs.statSync(out).size > 100 * 1024, 'recording is suspiciously small');

  // Decode the whole recording; any corruption shows up as errors.
  const check = await run(['-v', 'error', '-stats', '-i', out, '-f', 'null', '-']).done;
  assert.equal(check.code, 0);
  const errors = check.stderr.split(/\r?\n/).filter((l) => l.trim() && !/^\s*frame=|^\s*size=|^\s*video:|\r/.test(l) && !l.includes('frame='));
  assert.deepEqual(errors, [], `decode errors:\n${check.stderr}`);
  const frames = [...check.stderr.matchAll(/frame=\s*(\d+)/g)].map((m) => Number(m[1]));
  const lastFrame = frames[frames.length - 1] || 0;
  assert.ok(lastFrame >= 150, `expected ~180 video frames, decoded ${lastFrame}`);

  const probe = await run(['-i', out]).done; // exits non-zero (no output) but prints stream info
  assert.match(probe.stderr, /Video: h264/);
  assert.match(probe.stderr, /Audio: aac/);
  assert.match(probe.stderr, /640x360/);
  fs.rmSync(dir, { recursive: true, force: true });
});
