'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseRtmpUrl } = require('../core/url');
const { generateStreamKey } = require('../core/relay-manager');

const LOCAL_ONLY = '127.0.0.1';
const ALL_INTERFACES = '0.0.0.0';

function defaults() {
  return {
    version: 1,
    ingest: {
      bindAddress: LOCAL_ONLY,
      port: 1935,
      streamKey: generateStreamKey(),
      reconnectGraceSec: 30,
      tlsEnabled: false,
      tlsCertFile: '',
      tlsKeyFile: '',
    },
    destinations: [],
  };
}

/**
 * Persists settings as JSON in the app's data folder. Stream keys are encrypted
 * with the OS credential store via Electron's safeStorage (DPAPI on Windows,
 * Keychain on macOS, libsecret/kwallet on Linux) whenever it is available.
 */
class ConfigStore {
  /**
   * @param {{ dir: string, safeStorage?: {
   *   isAsyncEncryptionAvailable(): Promise<boolean>,
   *   encryptStringAsync(s: string): Promise<Buffer>,
   *   decryptStringAsync(b: Buffer): Promise<{ result: string, shouldReEncrypt: boolean }>,
   *   getSelectedStorageBackend?(): string } }} opts
   */
  constructor({ dir, safeStorage }) {
    this.file = path.join(dir, 'config.json');
    this.dir = dir;
    this.safeStorage = safeStorage;
    this.encryptionAvailable = false;
    this.config = null;
    this.unreadableKeys = new Set();
    this.lockedBoxes = new Map();
    this.needsResave = false;
  }

  async init() {
    try {
      this.encryptionAvailable = !!(this.safeStorage && (await this.safeStorage.isAsyncEncryptionAvailable()));
    } catch {
      this.encryptionAvailable = false;
    }
  }

  /** True when keys are protected by a real OS credential store (not Linux's "basic_text" fallback). */
  get encrypted() {
    if (!this.encryptionAvailable) return false;
    if (process.platform === 'linux' && this.safeStorage.getSelectedStorageBackend) {
      return this.safeStorage.getSelectedStorageBackend() !== 'basic_text';
    }
    return true;
  }

  async seal(secret) {
    if (!secret) return null;
    if (this.encryptionAvailable) {
      return { enc: 'os', data: (await this.safeStorage.encryptStringAsync(secret)).toString('base64') };
    }
    return { enc: 'plain', data: Buffer.from(secret, 'utf8').toString('base64') };
  }

  async unseal(box, id) {
    if (!box) return '';
    if (typeof box === 'string') return box;
    try {
      if (box.enc === 'os') {
        if (!this.encryptionAvailable) throw new Error('OS encryption unavailable');
        const { result, shouldReEncrypt } = await this.safeStorage.decryptStringAsync(Buffer.from(box.data, 'base64'));
        if (shouldReEncrypt) this.needsResave = true;
        return result;
      }
      if (this.encryptionAvailable) this.needsResave = true; // upgrade plain -> encrypted
      return Buffer.from(box.data, 'base64').toString('utf8');
    } catch {
      // Typically: a portable copy moved to another computer/user account.
      if (id) this.unreadableKeys.add(id);
      return '';
    }
  }

  async load() {
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Keep the broken file for inspection and start fresh.
        try {
          fs.renameSync(this.file, `${this.file}.broken-${Date.now()}`);
        } catch {
          // ignore
        }
      }
    }
    const d = defaults();
    if (!raw || typeof raw !== 'object') {
      this.config = d;
      await this.save();
      return this.config;
    }
    const ingest = { ...d.ingest, ...(raw.ingest || {}) };
    ingest.streamKey = raw.ingest && 'streamKey' in raw.ingest ? await this.unseal(raw.ingest.streamKey, '__ingest') : d.ingest.streamKey;
    if (this.unreadableKeys.has('__ingest')) {
      ingest.streamKey = generateStreamKey();
      this.unreadableKeys.delete('__ingest');
      this.needsResave = true;
    }
    const destinations = [];
    for (const x of Array.isArray(raw.destinations) ? raw.destinations : []) {
      if (!x || typeof x.id !== 'string') continue;
      const streamKey = await this.unseal(x.streamKey, x.id);
      if (!streamKey && x.streamKey) this.lockedBoxes.set(x.id, x.streamKey);
      destinations.push({
        id: x.id,
        name: String(x.name || ''),
        platform: String(x.platform || 'custom'),
        serverUrl: String(x.serverUrl || ''),
        streamKey,
        enabled: x.enabled !== false,
      });
    }
    this.config = { version: 1, ingest, destinations };
    if (this.needsResave) await this.save();
    return this.config;
  }

  async save() {
    const c = this.config;
    const destinations = [];
    for (const x of c.destinations) {
      // Keep keys we could not decrypt (e.g. portable copy on another PC) so the original machine can still read them.
      const box = x.streamKey ? await this.seal(x.streamKey) : this.lockedBoxes.get(x.id) || null;
      destinations.push({ ...x, streamKey: box });
    }
    const out = {
      version: 1,
      ingest: { ...c.ingest, streamKey: await this.seal(c.ingest.streamKey) },
      destinations,
    };
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.needsResave = false;
  }

  /** Full config including secrets, for the relay engine. */
  runtimeConfig() {
    return {
      ingest: { ...this.config.ingest },
      destinations: this.config.destinations.map((x) => ({ ...x })),
    };
  }

  /** What the UI may see: destination keys are never sent, only whether one is set. */
  publicView() {
    const c = this.config;
    return {
      ingest: { ...c.ingest },
      destinations: c.destinations.map((x) => ({
        id: x.id,
        name: x.name,
        platform: x.platform,
        serverUrl: x.serverUrl,
        enabled: x.enabled,
        hasKey: !!x.streamKey,
        keyUnreadable: this.unreadableKeys.has(x.id) && !x.streamKey,
      })),
      keysEncrypted: this.encrypted,
    };
  }

  async saveDestination(input) {
    if (!input || typeof input !== 'object') throw new Error('Invalid destination');
    const name = String(input.name || '').trim().slice(0, 60);
    if (!name) throw new Error('Give this destination a name');
    const serverUrl = String(input.serverUrl || '').trim();
    parseRtmpUrl(serverUrl); // throws a readable error
    const platform = String(input.platform || 'custom').slice(0, 32);
    const newKey = typeof input.streamKey === 'string' ? input.streamKey.trim() : '';
    if (newKey && /[\s]/.test(newKey)) throw new Error('The stream key must not contain spaces');
    const list = this.config.destinations;
    const existing = input.id ? list.find((x) => x.id === input.id) : null;
    if (input.id && !existing) throw new Error('Destination not found');
    if (!newKey && !(existing && existing.streamKey)) throw new Error('Enter the stream key');

    if (existing) {
      existing.name = name;
      existing.platform = platform;
      existing.serverUrl = serverUrl;
      if (newKey) {
        existing.streamKey = newKey;
        this.unreadableKeys.delete(existing.id);
        this.lockedBoxes.delete(existing.id);
      }
      if (typeof input.enabled === 'boolean') existing.enabled = input.enabled;
    } else {
      list.push({
        id: crypto.randomUUID(),
        name,
        platform,
        serverUrl,
        streamKey: newKey,
        enabled: input.enabled !== false,
      });
    }
    await this.save();
  }

  async deleteDestination(id) {
    this.config.destinations = this.config.destinations.filter((x) => x.id !== id);
    this.lockedBoxes.delete(id);
    this.unreadableKeys.delete(id);
    await this.save();
  }

  async setEnabled(id, enabled) {
    const d = this.config.destinations.find((x) => x.id === id);
    if (!d) throw new Error('Destination not found');
    d.enabled = !!enabled;
    await this.save();
  }

  revealKey(id) {
    const d = this.config.destinations.find((x) => x.id === id);
    return d ? d.streamKey : '';
  }

  async saveSettings(input) {
    if (!input || typeof input !== 'object') throw new Error('Invalid settings');
    const ingest = { ...this.config.ingest };
    if (input.access === 'remote') ingest.bindAddress = ALL_INTERFACES;
    else if (input.access === 'local') ingest.bindAddress = LOCAL_ONLY;

    const port = Number(input.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be a number between 1 and 65535');
    ingest.port = port;

    const grace = Number(input.reconnectGraceSec);
    if (!Number.isFinite(grace) || grace < 0 || grace > 600) throw new Error('Reconnect grace must be between 0 and 600 seconds');
    ingest.reconnectGraceSec = Math.round(grace);

    const key = typeof input.streamKey === 'string' ? input.streamKey.trim() : ingest.streamKey;
    if (key && !/^[\x21-\x7e]{1,256}$/.test(key)) throw new Error('Stream key may only contain printable characters without spaces');
    ingest.streamKey = key;
    if (ingest.bindAddress !== LOCAL_ONLY) {
      if (!ingest.streamKey) ingest.streamKey = generateStreamKey();
      if (ingest.streamKey.length < 16) throw new Error('Use a stream key of at least 16 characters when accepting remote connections (or generate one)');
    }

    ingest.tlsEnabled = !!input.tlsEnabled;
    ingest.tlsCertFile = String(input.tlsCertFile || '').trim();
    ingest.tlsKeyFile = String(input.tlsKeyFile || '').trim();
    if (ingest.tlsEnabled) {
      for (const [label, f] of [
        ['certificate', ingest.tlsCertFile],
        ['private key', ingest.tlsKeyFile],
      ]) {
        if (!f || !fs.existsSync(f)) throw new Error(`Choose the TLS ${label} file`);
      }
    }
    this.config.ingest = ingest;
    await this.save();
  }

  async regenerateIngestKey() {
    this.config.ingest.streamKey = generateStreamKey();
    await this.save();
  }
}

module.exports = { ConfigStore, LOCAL_ONLY, ALL_INTERFACES };
