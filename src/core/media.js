'use strict';

/**
 * Helpers for inspecting FLV audio/video tag bodies as carried in RTMP messages,
 * including Enhanced RTMP (HEVC/AV1/VP9, Opus, ...) signalling.
 */

const LEGACY_VIDEO_CODECS = {
  2: 'Sorenson H.263',
  3: 'Screen Video',
  4: 'VP6',
  5: 'VP6 Alpha',
  6: 'Screen Video 2',
  7: 'H.264',
  12: 'HEVC',
  13: 'AV1',
};

const LEGACY_AUDIO_CODECS = {
  0: 'PCM',
  1: 'ADPCM',
  2: 'MP3',
  3: 'PCM',
  4: 'Nellymoser',
  5: 'Nellymoser',
  6: 'Nellymoser',
  7: 'G.711 A-law',
  8: 'G.711 mu-law',
  10: 'AAC',
  11: 'Speex',
  14: 'MP3',
};

const FOURCC_NAMES = {
  avc1: 'H.264',
  hvc1: 'HEVC',
  av01: 'AV1',
  vp08: 'VP8',
  vp09: 'VP9',
  Opus: 'Opus',
  mp4a: 'AAC',
  'ac-3': 'AC-3',
  'ec-3': 'E-AC-3',
  fLaC: 'FLAC',
  '.mp3': 'MP3',
};

const EX_VIDEO = { SEQUENCE_START: 0, MULTITRACK: 6, MPEG2TS_SEQUENCE_START: 5 };

function fourcc(buf, off) {
  if (buf.length < off + 4) return '';
  return buf.toString('latin1', off, off + 4);
}

/**
 * @param {Buffer} payload
 * @returns {{ keyframe: boolean, sequenceHeader: boolean, command: boolean, codec: string }}
 */
function inspectVideo(payload) {
  if (payload.length === 0) return { keyframe: false, sequenceHeader: false, command: false, codec: '' };
  const b0 = payload[0];
  const frameType = (b0 >> 4) & 0x07;
  if (b0 & 0x80) {
    // Enhanced RTMP ExVideoTagHeader
    const packetType = b0 & 0x0f;
    let innerType = packetType;
    let cc = fourcc(payload, 1);
    if (packetType === EX_VIDEO.MULTITRACK && payload.length > 1) {
      innerType = payload[1] & 0x0f;
      cc = fourcc(payload, 2);
    }
    return {
      keyframe: frameType === 1,
      sequenceHeader: innerType === EX_VIDEO.SEQUENCE_START || innerType === EX_VIDEO.MPEG2TS_SEQUENCE_START,
      command: frameType === 5,
      codec: FOURCC_NAMES[cc] || cc,
    };
  }
  const codecId = b0 & 0x0f;
  const hasPacketType = codecId === 7 || codecId === 12 || codecId === 13;
  return {
    keyframe: frameType === 1,
    sequenceHeader: hasPacketType && payload.length > 1 && payload[1] === 0,
    command: frameType === 5,
    codec: LEGACY_VIDEO_CODECS[codecId] || `codec ${codecId}`,
  };
}

/**
 * @param {Buffer} payload
 * @returns {{ sequenceHeader: boolean, codec: string }}
 */
function inspectAudio(payload) {
  if (payload.length === 0) return { sequenceHeader: false, codec: '' };
  const soundFormat = payload[0] >> 4;
  if (soundFormat === 10) {
    return { sequenceHeader: payload.length > 1 && payload[1] === 0, codec: 'AAC' };
  }
  if (soundFormat === 9) {
    // Enhanced RTMP ExAudioTagHeader
    const packetType = payload[0] & 0x0f;
    let cc = fourcc(payload, 1);
    let innerType = packetType;
    if (packetType === 5 && payload.length > 1) {
      innerType = payload[1] & 0x0f;
      cc = fourcc(payload, 2);
    }
    return { sequenceHeader: innerType === 0 || innerType === 4, codec: FOURCC_NAMES[cc] || cc };
  }
  return { sequenceHeader: false, codec: LEGACY_AUDIO_CODECS[soundFormat] || `codec ${soundFormat}` };
}

module.exports = { inspectVideo, inspectAudio };
