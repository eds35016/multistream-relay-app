'use strict';

const { DEFAULT_CHUNK_SIZE } = require('./constants');

const MESSAGE_HEADER_LEN = [11, 7, 3, 0];
const MAX_TS_FIELD = 0xffffff;

/**
 * Incremental RTMP chunk stream parser. Feed it raw socket data with push();
 * it calls onMessage({ csid, type, streamId, timestamp, payload }) for each
 * complete message. Chunk bodies are copied straight into the message buffer,
 * so large chunk sizes never cause the input to be re-buffered.
 */
class ChunkReader {
  /**
   * @param {(msg: object) => void} onMessage
   * @param {{ maxMessageSize?: number, maxChunkStreams?: number }} [limits]
   */
  constructor(onMessage, limits = {}) {
    this.onMessage = onMessage;
    this.chunkSize = DEFAULT_CHUNK_SIZE;
    this.streams = new Map();
    this.pending = null; // partial header bytes
    this.body = null; // chunk stream whose chunk body we are reading
    this.bodyRemaining = 0;
    this.stopped = false;
    this.setLimits(limits);
  }

  setLimits({ maxMessageSize = 0xffffff, maxChunkStreams = 64 } = {}) {
    this.maxMessageSize = maxMessageSize;
    this.maxChunkStreams = maxChunkStreams;
  }

  setChunkSize(size) {
    if (!Number.isInteger(size) || size < 1 || size > 0x7fffffff) {
      throw new RangeError(`Invalid chunk size ${size}`);
    }
    this.chunkSize = size;
  }

  abort(csid) {
    const st = this.streams.get(csid);
    if (!st) return;
    st.payload = null;
    st.received = 0;
    if (this.body === st) {
      this.body = null;
      this.bodyRemaining = 0;
    }
  }

  stop() {
    this.stopped = true;
    this.streams.clear();
    this.pending = null;
    this.body = null;
  }

  push(data) {
    if (this.stopped) return;
    let buf = data;
    if (this.pending) {
      buf = Buffer.concat([this.pending, data]);
      this.pending = null;
    }
    let off = 0;
    const len = buf.length;
    while (off < len && !this.stopped) {
      if (this.body) {
        const st = this.body;
        const n = Math.min(this.bodyRemaining, len - off);
        buf.copy(st.payload, st.received, off, off + n);
        st.received += n;
        off += n;
        this.bodyRemaining -= n;
        if (this.bodyRemaining === 0) {
          this.body = null;
          if (st.received === st.length) this.emitMessage(st);
        }
        continue;
      }
      const consumed = this.readHeader(buf, off);
      if (consumed === 0) {
        this.pending = Buffer.from(buf.subarray(off)); // < 18 bytes
        break;
      }
      off += consumed;
    }
  }

  emitMessage(st) {
    const payload = st.payload;
    st.payload = null;
    st.received = 0;
    this.onMessage({
      csid: st.csid,
      type: st.type,
      streamId: st.streamId,
      timestamp: st.timestamp,
      payload,
    });
  }

  /** Parse one chunk header at `off`. Returns bytes consumed, or 0 if more data is needed. */
  readHeader(buf, off) {
    const avail = buf.length - off;
    const b0 = buf[off];
    const fmt = b0 >> 6;
    let csid = b0 & 0x3f;
    let p = off + 1;
    if (csid === 0) {
      if (avail < 2) return 0;
      csid = 64 + buf[p];
      p += 1;
    } else if (csid === 1) {
      if (avail < 3) return 0;
      csid = 64 + buf[p] + (buf[p + 1] << 8);
      p += 2;
    }
    const mhLen = MESSAGE_HEADER_LEN[fmt];
    if (buf.length - p < mhLen) return 0;

    let st = this.streams.get(csid);
    const isNewStream = !st;
    if (isNewStream) {
      st = { csid, timestamp: 0, delta: 0, length: 0, type: 0, streamId: 0, extended: false, payload: null, received: 0 };
    }

    let tsField = 0;
    let length = st.length;
    let type = st.type;
    let streamId = st.streamId;
    if (fmt <= 2) tsField = buf.readUIntBE(p, 3);
    if (fmt <= 1) {
      length = buf.readUIntBE(p + 3, 3);
      type = buf[p + 6];
    }
    if (fmt === 0) streamId = buf.readUInt32LE(p + 7);
    p += mhLen;

    const hasExt = fmt <= 2 ? tsField === MAX_TS_FIELD : st.extended;
    let tsValue = tsField;
    if (hasExt) {
      if (buf.length - p < 4) return 0;
      tsValue = buf.readUInt32BE(p);
      p += 4;
    }

    // The full header is available: commit state.
    if (isNewStream) {
      if (this.streams.size >= this.maxChunkStreams) {
        throw new RangeError('Too many chunk streams');
      }
      this.streams.set(csid, st);
    }

    let startsMessage = st.payload === null;
    if (!startsMessage && fmt !== 3) {
      // Sender started a new message before finishing the previous one; drop the partial one.
      st.payload = null;
      st.received = 0;
      startsMessage = true;
    }
    if (fmt <= 2) st.extended = hasExt;

    if (startsMessage) {
      if (fmt === 0) {
        st.timestamp = tsValue >>> 0;
        st.delta = 0;
      } else if (fmt === 1 || fmt === 2) {
        st.delta = tsValue;
        st.timestamp = (st.timestamp + tsValue) >>> 0;
      } else {
        st.timestamp = (st.timestamp + st.delta) >>> 0;
      }
      if (length > this.maxMessageSize) {
        throw new RangeError(`Message of ${length} bytes exceeds the ${this.maxMessageSize} byte limit`);
      }
      st.length = length;
      st.type = type;
      st.streamId = streamId;
      st.payload = Buffer.allocUnsafe(length);
      st.received = 0;
      if (length === 0) {
        this.emitMessage(st);
        return p - off;
      }
    }

    this.body = st;
    this.bodyRemaining = Math.min(this.chunkSize, st.length - st.received);
    return p - off;
  }
}

function basicHeaderLength(csid) {
  if (csid < 64) return 1;
  if (csid < 320) return 2;
  return 3;
}

function writeBasicHeader(buf, off, fmt, csid) {
  if (csid < 64) {
    buf[off] = (fmt << 6) | csid;
    return off + 1;
  }
  if (csid < 320) {
    buf[off] = fmt << 6;
    buf[off + 1] = csid - 64;
    return off + 2;
  }
  const v = csid - 64;
  buf[off] = (fmt << 6) | 1;
  buf[off + 1] = v & 0xff;
  buf[off + 2] = (v >> 8) & 0xff;
  return off + 3;
}

/**
 * Serialize one RTMP message into chunks. The first chunk uses a full (type 0)
 * header and continuation chunks use type 3 headers. Extended timestamps are
 * repeated on continuation chunks, matching librtmp/FFmpeg/FMS behaviour.
 */
function encodeMessage(csid, type, streamId, timestamp, payload, chunkSize) {
  if (csid < 2 || csid > 65599) throw new RangeError(`Invalid chunk stream id ${csid}`);
  const ts = timestamp >>> 0;
  const ext = ts >= MAX_TS_FIELD;
  const bh = basicHeaderLength(csid);
  const len = payload.length;
  const chunks = Math.max(1, Math.ceil(len / chunkSize));
  const extLen = ext ? 4 : 0;
  const total = bh + 11 + extLen + len + (chunks - 1) * (bh + extLen);
  const out = Buffer.allocUnsafe(total);

  let o = writeBasicHeader(out, 0, 0, csid);
  out.writeUIntBE(ext ? MAX_TS_FIELD : ts, o, 3);
  out.writeUIntBE(len, o + 3, 3);
  out[o + 6] = type;
  out.writeUInt32LE(streamId >>> 0, o + 7);
  o += 11;
  if (ext) {
    out.writeUInt32BE(ts, o);
    o += 4;
  }

  let pos = 0;
  for (let i = 0; i < chunks; i++) {
    if (i > 0) {
      o = writeBasicHeader(out, o, 3, csid);
      if (ext) {
        out.writeUInt32BE(ts, o);
        o += 4;
      }
    }
    const n = Math.min(chunkSize, len - pos);
    payload.copy(out, o, pos, pos + n);
    o += n;
    pos += n;
  }
  return out;
}

module.exports = { ChunkReader, encodeMessage };
