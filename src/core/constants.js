'use strict';

/** RTMP message type ids. */
const MSG = Object.freeze({
  SET_CHUNK_SIZE: 1,
  ABORT: 2,
  ACK: 3,
  USER_CONTROL: 4,
  WINDOW_ACK_SIZE: 5,
  SET_PEER_BANDWIDTH: 6,
  AUDIO: 8,
  VIDEO: 9,
  DATA_AMF3: 15,
  SHARED_OBJECT_AMF3: 16,
  COMMAND_AMF3: 17,
  DATA_AMF0: 18,
  SHARED_OBJECT_AMF0: 19,
  COMMAND_AMF0: 20,
  AGGREGATE: 22,
});

/** User control event types. */
const UC = Object.freeze({
  STREAM_BEGIN: 0,
  STREAM_EOF: 1,
  STREAM_DRY: 2,
  SET_BUFFER_LENGTH: 3,
  STREAM_IS_RECORDED: 4,
  PING_REQUEST: 6,
  PING_RESPONSE: 7,
});

/** Chunk stream ids we use for outgoing messages. */
const CSID = Object.freeze({
  CONTROL: 2,
  COMMAND: 3,
  AUDIO: 4,
  DATA: 5,
  VIDEO: 6,
  STREAM_COMMAND: 8,
});

const HANDSHAKE_SIZE = 1536;
const RTMP_VERSION = 3;
const DEFAULT_CHUNK_SIZE = 128;
const OUT_CHUNK_SIZE = 4096;

module.exports = { MSG, UC, CSID, HANDSHAKE_SIZE, RTMP_VERSION, DEFAULT_CHUNK_SIZE, OUT_CHUNK_SIZE };
