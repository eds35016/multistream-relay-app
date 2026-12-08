'use strict';

/**
 * Minimal AMF0 encoder/decoder — enough for RTMP commands and FLV metadata.
 * Spec: Adobe "Action Message Format -- AMF 0".
 */

const T = {
  NUMBER: 0x00,
  BOOLEAN: 0x01,
  STRING: 0x02,
  OBJECT: 0x03,
  MOVIECLIP: 0x04,
  NULL: 0x05,
  UNDEFINED: 0x06,
  REFERENCE: 0x07,
  ECMA_ARRAY: 0x08,
  OBJECT_END: 0x09,
  STRICT_ARRAY: 0x0a,
  DATE: 0x0b,
  LONG_STRING: 0x0c,
  UNSUPPORTED: 0x0d,
  RECORDSET: 0x0e,
  XML_DOCUMENT: 0x0f,
  TYPED_OBJECT: 0x10,
  AVMPLUS: 0x11,
};

const ECMA = Symbol('amf0.ecmaArray');
const MAX_DEPTH = 32;

/** Mark a plain object so it is encoded as an AMF0 ECMA array (used for onMetaData). */
function ecmaArray(obj) {
  const copy = Object.assign({}, obj);
  Object.defineProperty(copy, ECMA, { value: true, enumerable: false });
  return copy;
}

function setProp(obj, key, value) {
  // defineProperty avoids prototype pollution through keys like "__proto__".
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
    this.refs = [];
    this.depth = 0;
  }

  get remaining() {
    return this.buf.length - this.pos;
  }

  need(n) {
    if (this.pos + n > this.buf.length) throw new RangeError('AMF0: unexpected end of data');
  }

  u8() {
    this.need(1);
    return this.buf[this.pos++];
  }

  u16() {
    this.need(2);
    const v = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }

  u32() {
    this.need(4);
    const v = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }

  f64() {
    this.need(8);
    const v = this.buf.readDoubleBE(this.pos);
    this.pos += 8;
    return v;
  }

  utf8(len) {
    this.need(len);
    const s = this.buf.toString('utf8', this.pos, this.pos + len);
    this.pos += len;
    return s;
  }

  value() {
    const type = this.u8();
    switch (type) {
      case T.NUMBER:
        return this.f64();
      case T.BOOLEAN:
        return this.u8() !== 0;
      case T.STRING:
        return this.utf8(this.u16());
      case T.OBJECT:
        return this.props({});
      case T.NULL:
        return null;
      case T.UNDEFINED:
      case T.UNSUPPORTED:
        return undefined;
      case T.REFERENCE: {
        const idx = this.u16();
        return this.refs[idx];
      }
      case T.ECMA_ARRAY:
        this.u32(); // advisory count, not reliable
        return this.props({});
      case T.STRICT_ARRAY: {
        const count = this.u32();
        if (count > this.remaining) throw new RangeError('AMF0: strict array too long');
        const arr = [];
        this.refs.push(arr);
        this.enter();
        for (let i = 0; i < count; i++) arr.push(this.value());
        this.depth--;
        return arr;
      }
      case T.DATE: {
        const ms = this.f64();
        this.u16(); // timezone, ignored
        return new Date(ms);
      }
      case T.LONG_STRING:
      case T.XML_DOCUMENT:
        return this.utf8(this.u32());
      case T.TYPED_OBJECT:
        this.utf8(this.u16()); // class name
        return this.props({});
      case T.AVMPLUS:
        throw new Error('AMF0: AMF3 values are not supported');
      default:
        throw new Error(`AMF0: unknown type marker 0x${type.toString(16)}`);
    }
  }

  enter() {
    if (++this.depth > MAX_DEPTH) throw new RangeError('AMF0: nesting too deep');
  }

  props(obj) {
    this.refs.push(obj);
    this.enter();
    for (;;) {
      if (this.remaining === 0) break; // tolerate missing end marker
      if (this.remaining >= 3 && this.buf[this.pos] === 0 && this.buf[this.pos + 1] === 0 && this.buf[this.pos + 2] === T.OBJECT_END) {
        this.pos += 3;
        break;
      }
      const key = this.utf8(this.u16());
      setProp(obj, key, this.value());
    }
    this.depth--;
    return obj;
  }
}

/** Decode every AMF0 value in `buf`. */
function decodeAll(buf) {
  const r = new Reader(buf);
  const out = [];
  while (r.remaining > 0) out.push(r.value());
  return out;
}

function encodeString(str, parts, withMarker) {
  const body = Buffer.from(String(str), 'utf8');
  if (body.length > 0xffff) {
    if (!withMarker) throw new RangeError('AMF0: property name too long');
    const h = Buffer.alloc(5);
    h[0] = T.LONG_STRING;
    h.writeUInt32BE(body.length, 1);
    parts.push(h, body);
    return;
  }
  const h = Buffer.alloc(withMarker ? 3 : 2);
  let o = 0;
  if (withMarker) h[o++] = T.STRING;
  h.writeUInt16BE(body.length, o);
  parts.push(h, body);
}

function encodeProps(obj, parts, depth) {
  for (const key of Object.keys(obj)) {
    const v = obj[key];
    if (typeof v === 'function') continue;
    encodeString(key, parts, false);
    encodeValue(v, parts, depth + 1);
  }
  parts.push(Buffer.from([0, 0, T.OBJECT_END]));
}

function encodeValue(v, parts, depth = 0) {
  if (depth > MAX_DEPTH) throw new RangeError('AMF0: nesting too deep');
  if (v === undefined) {
    parts.push(Buffer.from([T.UNDEFINED]));
  } else if (v === null) {
    parts.push(Buffer.from([T.NULL]));
  } else if (typeof v === 'boolean') {
    parts.push(Buffer.from([T.BOOLEAN, v ? 1 : 0]));
  } else if (typeof v === 'number' || typeof v === 'bigint') {
    const b = Buffer.alloc(9);
    b[0] = T.NUMBER;
    b.writeDoubleBE(Number(v), 1);
    parts.push(b);
  } else if (typeof v === 'string') {
    encodeString(v, parts, true);
  } else if (v instanceof Date) {
    const b = Buffer.alloc(11);
    b[0] = T.DATE;
    b.writeDoubleBE(v.getTime(), 1);
    b.writeInt16BE(0, 9);
    parts.push(b);
  } else if (Array.isArray(v)) {
    const h = Buffer.alloc(5);
    h[0] = T.STRICT_ARRAY;
    h.writeUInt32BE(v.length, 1);
    parts.push(h);
    for (const item of v) encodeValue(item, parts, depth + 1);
  } else if (typeof v === 'object') {
    if (v[ECMA]) {
      const h = Buffer.alloc(5);
      h[0] = T.ECMA_ARRAY;
      h.writeUInt32BE(Object.keys(v).length, 1);
      parts.push(h);
    } else {
      parts.push(Buffer.from([T.OBJECT]));
    }
    encodeProps(v, parts, depth);
  } else {
    parts.push(Buffer.from([T.UNDEFINED]));
  }
}

/** Encode each argument as consecutive AMF0 values. */
function encode(...values) {
  const parts = [];
  for (const v of values) encodeValue(v, parts);
  return Buffer.concat(parts);
}

module.exports = { encode, decodeAll, ecmaArray, TYPES: T };
