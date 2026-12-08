'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/main/config-store');

/** Stand-in for Electron's safeStorage: reversible "encryption" bound to a machine id. */
function fakeSafeStorage(machine = 'pc-1') {
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s) => Buffer.from(`${machine}|${Buffer.from(s).toString('hex')}`),
    decryptStringAsync: async (b) => {
      const [m, hex] = b.toString().split('|');
      if (m !== machine) throw new Error('cannot decrypt');
      return { result: Buffer.from(hex, 'hex').toString(), shouldReEncrypt: false };
    },
  };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'relay-config-'));
}

async function open(dir, machine) {
  const store = new ConfigStore({ dir, safeStorage: fakeSafeStorage(machine) });
  await store.init();
  await store.load();
  return store;
}

test('first run creates a config with an encrypted, generated ingest key', async () => {
  const dir = tmpDir();
  const store = await open(dir);
  assert.match(store.config.ingest.streamKey, /^relay_[A-Za-z0-9_-]{32}$/);
  assert.equal(store.config.ingest.bindAddress, '127.0.0.1');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.equal(onDisk.ingest.streamKey.enc, 'os');
  assert.ok(!JSON.stringify(onDisk).includes(store.config.ingest.streamKey), 'key must not be stored in clear text');
});

test('destinations round-trip and keys never reach the public view', async () => {
  const dir = tmpDir();
  const store = await open(dir);
  await store.saveDestination({ platform: 'twitch', name: 'Twitch', serverUrl: 'rtmp://live.twitch.tv/app', streamKey: 'live_123' });
  const [d] = store.config.destinations;
  assert.equal(JSON.stringify(store.publicView()).includes('live_123'), false);
  assert.equal(store.publicView().destinations[0].hasKey, true);

  // Editing without a key keeps the saved one.
  await store.saveDestination({ id: d.id, platform: 'twitch', name: 'Main', serverUrl: 'rtmp://live.twitch.tv/app', streamKey: '' });
  const again = await open(dir);
  assert.equal(again.config.destinations[0].name, 'Main');
  assert.equal(again.revealKey(d.id), 'live_123');
});

test('invalid destination input is rejected without changing anything', async () => {
  const store = await open(tmpDir());
  await assert.rejects(store.saveDestination({ name: 'X', serverUrl: 'http://nope/app', streamKey: 'k' }), /rtmp/);
  await assert.rejects(store.saveDestination({ name: 'X', serverUrl: 'rtmp://host/app', streamKey: '' }), /stream key/);
  await store.saveDestination({ name: 'Y', serverUrl: 'rtmp://host/app', streamKey: 'k' });
  const id = store.config.destinations[0].id;
  await assert.rejects(store.saveDestination({ id, name: 'Changed', serverUrl: 'bad', streamKey: '' }));
  assert.equal(store.config.destinations[0].name, 'Y');
});

test('keys from another computer are flagged and preserved, not destroyed', async () => {
  const dir = tmpDir();
  const a = await open(dir, 'pc-1');
  await a.saveDestination({ name: 'Kick', serverUrl: 'rtmps://x.example/app', streamKey: 'sk_kick' });
  const id = a.config.destinations[0].id;

  const b = await open(dir, 'pc-2'); // portable copy opened elsewhere
  assert.equal(b.publicView().destinations[0].keyUnreadable, true);
  await b.setEnabled(id, false); // any save on pc-2...

  const back = await open(dir, 'pc-1'); // ...must not lose the key for pc-1
  assert.equal(back.revealKey(id), 'sk_kick');
});

test('remote access requires a strong ingest key', async () => {
  const store = await open(tmpDir());
  const base = { port: 1935, reconnectGraceSec: 30, tlsEnabled: false };
  await store.saveSettings({ ...base, access: 'local', streamKey: '' });
  assert.equal(store.config.ingest.streamKey, '');
  await store.saveSettings({ ...base, access: 'remote', streamKey: '' });
  assert.equal(store.config.ingest.bindAddress, '0.0.0.0');
  assert.match(store.config.ingest.streamKey, /^relay_/, 'a key is generated automatically');
  await assert.rejects(store.saveSettings({ ...base, access: 'remote', streamKey: 'short' }), /at least 16/);
  await assert.rejects(store.saveSettings({ ...base, access: 'local', port: 70000 }), /Port/);
  await assert.rejects(store.saveSettings({ ...base, access: 'remote', tlsEnabled: true, tlsCertFile: 'nope.pem', tlsKeyFile: 'nope.key' }), /TLS/);
});
