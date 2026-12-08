'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const amf0 = require('./amf0');
const { ChunkReader, encodeMessage } = require('./chunk');
const { MSG, UC, CSID, HANDSHAKE_SIZE, RTMP_VERSION, DEFAULT_CHUNK_SIZE } = require('./constants');

/**
 * One RTMP connection (either side). Handles the simple handshake, chunking,
 * protocol control messages, acknowledgements and pings, and emits:
 *   'handshake'                    handshake complete, messages may be sent
 *   'command'  { name, txn, obj, args, streamId }
 *   'data'     msg  (AMF0 data message, payload normalised to AMF0)
 *   'media'    msg  (audio/video message)
 *   'close'    (err?)
 */
class RtmpSession extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket
   * @param {{ role: 'server'|'client', limits?: object }} opts
   */
  constructor(socket, { role, limits } = {}) {
    super();
    this.socket = socket;
    this.role = role;
    this.state = role === 'server' ? 'c0c1' : 'idle';
    this.hsBuf = null;
    this.reader = new ChunkReader((msg) => this.onMessage(msg), limits);
    this.outChunkSize = DEFAULT_CHUNK_SIZE;
    this.bytesIn = 0;
    this.lastAckBytes = 0;
    this.peerAckWindow = 0;
    this.bytesQueued = 0;
    this.closed = false;
    this.lastError = null;

    socket.on('data', (d) => this.onData(d));
    socket.on('error', (err) => {
      if (!this.lastError) this.lastError = err;
    });
    socket.on('close', () => this.onClose());
    if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
  }

  get remoteAddress() {
    return this.socket.remoteAddress || '';
  }

  /** Bytes still waiting in the socket's user-space write buffer. */
  get backlog() {
    return this.socket.writableLength || 0;
  }

  /** Total bytes handed to the OS so far (monotonic). */
  get flushedBytes() {
    return this.bytesQueued - this.backlog;
  }

  startClientHandshake() {
    if (this.state !== 'idle') return;
    const c1 = Buffer.alloc(HANDSHAKE_SIZE);
    // time (4 bytes) = 0, zero (4 bytes) = 0 -> simple handshake, like OBS.
    crypto.randomFillSync(c1, 8);
    this.state = 's0s1s2';
    this.socket.write(Buffer.concat([Buffer.from([RTMP_VERSION]), c1]));
  }

  onData(data) {
    if (this.closed) return;
    this.bytesIn += data.length;
    try {
      if (this.state !== 'open') {
        data = this.handshake(data);
        if (!data || data.length === 0 || this.closed) return;
      }
      this.reader.push(data);
      this.maybeAck();
    } catch (err) {
      this.destroy(err);
    }
  }

  handshake(data) {
    this.hsBuf = this.hsBuf ? Buffer.concat([this.hsBuf, data]) : data;
    if (this.state === 'c0c1') {
      if (this.hsBuf.length < 1 + HANDSHAKE_SIZE) return null;
      const version = this.hsBuf[0];
      if (version !== RTMP_VERSION) {
        throw new Error(`Unsupported RTMP version ${version} (RTMPE is not supported)`);
      }
      const c1 = this.hsBuf.subarray(1, 1 + HANDSHAKE_SIZE);
      const s1 = Buffer.alloc(HANDSHAKE_SIZE);
      crypto.randomFillSync(s1, 8);
      this.socket.write(Buffer.concat([Buffer.from([RTMP_VERSION]), s1, c1])); // S0 S1 S2(=C1)
      this.hsBuf = this.hsBuf.subarray(1 + HANDSHAKE_SIZE);
      this.state = 'c2';
    }
    if (this.state === 'c2') {
      if (this.hsBuf.length < HANDSHAKE_SIZE) return null;
      return this.finishHandshake(HANDSHAKE_SIZE);
    }
    if (this.state === 's0s1s2') {
      if (this.hsBuf.length < 1 + 2 * HANDSHAKE_SIZE) return null;
      if (this.hsBuf[0] !== RTMP_VERSION) {
        throw new Error(`Server replied with unsupported RTMP version ${this.hsBuf[0]}`);
      }
      this.socket.write(Buffer.from(this.hsBuf.subarray(1, 1 + HANDSHAKE_SIZE))); // C2 = S1
      return this.finishHandshake(1 + 2 * HANDSHAKE_SIZE);
    }
    return null;
  }

  finishHandshake(consumed) {
    const rest = this.hsBuf.subarray(consumed);
    this.hsBuf = null;
    this.state = 'open';
    this.emit('handshake');
    return rest;
  }

  maybeAck() {
    if (this.peerAckWindow > 0 && this.bytesIn - this.lastAckBytes >= this.peerAckWindow) {
      this.lastAckBytes = this.bytesIn;
      const p = Buffer.alloc(4);
      p.writeUInt32BE(this.bytesIn >>> 0);
      this.send(CSID.CONTROL, MSG.ACK, 0, 0, p);
    }
  }

  onMessage(msg) {
    const p = msg.payload;
    switch (msg.type) {
      case MSG.SET_CHUNK_SIZE:
        this.reader.setChunkSize(p.readUInt32BE(0) & 0x7fffffff);
        break;
      case MSG.ABORT:
        this.reader.abort(p.readUInt32BE(0));
        break;
      case MSG.ACK:
      case MSG.SET_PEER_BANDWIDTH:
        break;
      case MSG.WINDOW_ACK_SIZE:
        this.peerAckWindow = p.readUInt32BE(0);
        break;
      case MSG.USER_CONTROL:
        this.onUserControl(p);
        break;
      case MSG.COMMAND_AMF0:
      case MSG.COMMAND_AMF3: {
        const values = amf0.decodeAll(msg.type === MSG.COMMAND_AMF3 ? p.subarray(1) : p);
        if (typeof values[0] !== 'string') break;
        this.emit('command', {
          name: values[0],
          txn: typeof values[1] === 'number' ? values[1] : 0,
          obj: values[2],
          args: values.slice(3),
          streamId: msg.streamId,
        });
        break;
      }
      case MSG.DATA_AMF0:
      case MSG.DATA_AMF3:
        if (msg.type === MSG.DATA_AMF3) msg = { ...msg, type: MSG.DATA_AMF0, payload: p.subarray(1) };
        this.emit('data', msg);
        break;
      case MSG.AUDIO:
      case MSG.VIDEO:
        this.emit('media', msg);
        break;
      case MSG.AGGREGATE:
        this.splitAggregate(msg);
        break;
      default:
        break;
    }
  }

  onUserControl(p) {
    if (p.length < 2) return;
    const event = p.readUInt16BE(0);
    if (event === UC.PING_REQUEST && p.length >= 6) {
      this.sendUserControl(UC.PING_RESPONSE, p.readUInt32BE(2));
    }
  }

  /** Aggregate messages carry FLV tags back to back; re-emit them individually. */
  splitAggregate(msg) {
    const p = msg.payload;
    let off = 0;
    let firstTs = null;
    while (off + 11 <= p.length) {
      const type = p[off];
      const size = p.readUIntBE(off + 1, 3);
      const ts = (p.readUIntBE(off + 4, 3) | (p[off + 7] << 24)) >>> 0;
      const end = off + 11 + size;
      if (end > p.length) break;
      if (firstTs === null) firstTs = ts;
      const sub = {
        csid: msg.csid,
        type,
        streamId: msg.streamId,
        timestamp: (msg.timestamp + ((ts - firstTs) | 0)) >>> 0,
        payload: p.subarray(off + 11, end),
      };
      if (type === MSG.AUDIO || type === MSG.VIDEO) this.emit('media', sub);
      else if (type === MSG.DATA_AMF0) this.emit('data', sub);
      off = end + 4; // skip PreviousTagSize
    }
  }

  // ---- sending -------------------------------------------------------------

  send(csid, type, streamId, timestamp, payload) {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return false;
    const buf = encodeMessage(csid, type, streamId, timestamp, payload, this.outChunkSize);
    this.bytesQueued += buf.length;
    return this.socket.write(buf);
  }

  setOutChunkSize(size) {
    const p = Buffer.alloc(4);
    p.writeUInt32BE(size);
    this.send(CSID.CONTROL, MSG.SET_CHUNK_SIZE, 0, 0, p);
    this.outChunkSize = size;
  }

  sendWindowAckSize(size) {
    const p = Buffer.alloc(4);
    p.writeUInt32BE(size);
    this.send(CSID.CONTROL, MSG.WINDOW_ACK_SIZE, 0, 0, p);
  }

  sendPeerBandwidth(size, limitType = 2) {
    const p = Buffer.alloc(5);
    p.writeUInt32BE(size);
    p[4] = limitType;
    this.send(CSID.CONTROL, MSG.SET_PEER_BANDWIDTH, 0, 0, p);
  }

  sendUserControl(event, value) {
    const p = Buffer.alloc(6);
    p.writeUInt16BE(event);
    p.writeUInt32BE(value >>> 0, 2);
    this.send(CSID.CONTROL, MSG.USER_CONTROL, 0, 0, p);
  }

  /**
   * Send an AMF0 command: name, transaction id, then `values` (command object first).
   */
  sendCommand(name, txn, values = [null], { csid = CSID.COMMAND, streamId = 0 } = {}) {
    return this.send(csid, MSG.COMMAND_AMF0, streamId, 0, amf0.encode(name, txn, ...values));
  }

  // ---- lifecycle -------------------------------------------------------------

  /** Flush pending writes, then close. Forces the socket closed after `timeoutMs`. */
  end(timeoutMs = 3000) {
    if (this.closed) return;
    this.socket.end();
    setTimeout(() => this.destroy(), timeoutMs).unref();
  }

  destroy(err) {
    if (err && !this.lastError) this.lastError = err;
    if (!this.socket.destroyed) this.socket.destroy();
    else this.onClose();
  }

  onClose() {
    if (this.closed) return;
    this.closed = true;
    this.reader.stop();
    this.emit('close', this.lastError);
  }
}

module.exports = { RtmpSession };
