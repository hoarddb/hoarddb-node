// SPDX-License-Identifier: Apache-2.0
//
// The small pieces every ring payload is built from: the 20-byte prologue, the 40-byte header, the
// encoded string id and the uvarint the member and slot tables use. Hand-written from clients/wire
// (ringkeyed.go, opcodec.go) and held to the frozen ring-inputs rows byte for byte.

import { LIMIT } from './constants.js';
import { refuseBytes, refuseRequest } from './refusal.js';

const PROLOGUE_LEN = 20;
const HEADER_LEN = LIMIT.HeaderLen;
/** An id's most encoded bytes: the tag, each zero as two bytes, and the 00 00 end. */
const MAX_ID_BYTES = LIMIT.MaxEncodedID;
/** The tag of a string document id; the only id this driver writes. */
const STRING_ID_TAG = 0x50;
const UINT64_MAX = 2n ** 64n - 1n;
const INT64_MAX = 2n ** 63n - 1n;
const TEXT = new TextEncoder();
const STRICT_TEXT = new TextDecoder('utf-8', { fatal: true });

/** Whether a string holds no lone surrogate, so it encodes to UTF-8 without a replacement character. */
export function isWellFormedText(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** A whole number a counter can hold, as a bigint, or the refusal naming `what`. */
function counter(value: number | bigint, what: string, max: bigint): bigint {
  const whole = typeof value === 'bigint' ? value : Number.isSafeInteger(value) ? BigInt(value) : undefined;
  if (whole === undefined) throw refuseRequest(`${what} is ${String(value)}, which is not a whole number. Send a counter from 0`);
  if (whole < 0n || whole > max) throw refuseRequest(`${what} is ${whole}, outside 0 to ${max}. Send a counter from 0`);
  return whole;
}

/** The client prologue at the head of every RING_KEYED payload. */
export interface Prologue {
  /** The epoch of the client's table; 0 asks the node to route. */
  epoch: number | bigint;
  /** Informational; 0 asks the node to route. */
  stateSeq: number | bigint;
  /** Bounds the owner's write-concern wait; 0 means no deadline. */
  deadlineMs: number;
}

/** [epoch:8 BE][state_seq:8 BE][deadline_ms:4 BE]. */
export function encodePrologue(prologue: Prologue): Uint8Array {
  const bytes = new Uint8Array(PROLOGUE_LEN);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, counter(prologue.epoch, 'epoch', UINT64_MAX));
  view.setBigUint64(8, counter(prologue.stateSeq, 'state_seq', UINT64_MAX));
  view.setUint32(16, Number(counter(prologue.deadlineMs, 'deadline_ms', 2n ** 32n - 1n)));
  return bytes;
}

/** Reads the prologue of a payload; the counters are bigints, as they are 64 bits on the wire. */
export function decodePrologue(bytes: Uint8Array): { epoch: bigint; stateSeq: bigint; deadlineMs: number } {
  if (bytes.length < PROLOGUE_LEN) throw refuseBytes(`a prologue is ${PROLOGUE_LEN} bytes and this one is ${bytes.length}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { epoch: view.getBigUint64(0), stateSeq: view.getBigUint64(8), deadlineMs: view.getUint32(16) };
}

/** What a keyed request names about the bucket it was formed against. */
export interface Header {
  bucketId: number | bigint;
  declVersion: number | bigint;
  schemaSeen: number | bigint;
}

/**
 * [bucket id:8][declaration version:8][schema version seen:8][prevEnd:16]. A client never sends
 * prevEnd (the ordering node stamps epoch openers), so its 16 bytes are zero.
 */
export function encodeHeader(header: Header): Uint8Array {
  const bytes = new Uint8Array(HEADER_LEN);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, counter(header.bucketId, 'the bucket id', UINT64_MAX));
  view.setBigInt64(8, counter(header.declVersion, 'the declaration version', INT64_MAX));
  view.setBigInt64(16, counter(header.schemaSeen, 'the schema version seen', INT64_MAX));
  return bytes;
}

/**
 * The key-component encoding of a string id: the tag 0x50, the bytes with each 0x00 written as
 * 00 FF, then 00 00. The id must be well-formed text and at most 1024 bytes encoded.
 */
export function encodeStringId(id: string): Uint8Array {
  if (typeof id !== 'string' || !isWellFormedText(id)) {
    throw refuseRequest('a document id must be text that is valid UTF-8. Send the id as a string');
  }
  const text = TEXT.encode(id);
  const out: number[] = [STRING_ID_TAG];
  for (const byte of text) {
    if (byte === 0x00) out.push(0x00, 0xff);
    else out.push(byte);
  }
  out.push(0x00, 0x00);
  if (out.length > MAX_ID_BYTES) {
    throw refuseRequest(`this id takes ${out.length} bytes encoded, over the ${MAX_ID_BYTES} an id may take (each zero byte takes two). Use a shorter id`);
  }
  return Uint8Array.from(out);
}

/** Reads one string id from `at` and the bytes it took; what follows is the next member's. */
export function decodeStringId(bytes: Uint8Array, at = 0): { id: string; width: number } {
  if (at >= bytes.length) throw refuseBytes('an id is missing');
  if (bytes[at] !== STRING_ID_TAG) throw refuseBytes(`an id starts with tag 0x${(bytes[at] as number).toString(16).padStart(2, '0')}, and only the string tag 0x50 is supported`);
  const decoded: number[] = [];
  for (let index = at + 1; index < bytes.length; index += 1) {
    if (index - at + 2 > MAX_ID_BYTES) throw refuseBytes(`an id has no end within the ${MAX_ID_BYTES} bytes it may take`);
    const byte = bytes[index] as number;
    if (byte !== 0x00) {
      decoded.push(byte);
      continue;
    }
    const next = bytes[index + 1];
    if (next === undefined) throw refuseBytes('an id ends after a zero byte');
    if (next === 0x00) {
      let id: string;
      try {
        id = STRICT_TEXT.decode(Uint8Array.from(decoded));
      } catch {
        throw refuseBytes('an id is not valid UTF-8');
      }
      return { id, width: index + 2 - at };
    }
    if (next !== 0xff) throw refuseBytes(`a zero byte in an id is followed by 0x${next.toString(16).padStart(2, '0')}, not 00 or FF`);
    decoded.push(0x00);
    index += 1;
  }
  throw refuseBytes('an id has no 00 00 end');
}

/** The shortest uvarint of a number up to 64 bits: seven bits a byte, low first, high bit set while more follow. */
export function encodeUvarint(value: number | bigint): Uint8Array {
  const whole = typeof value === 'bigint' ? value : Number.isSafeInteger(value) ? BigInt(value) : undefined;
  if (whole === undefined || whole < 0n || whole > UINT64_MAX) {
    throw refuseRequest(`${String(value)} is not a whole number from 0 to 2^64-1, which is what a uvarint holds`);
  }
  const out: number[] = [];
  let rest = whole;
  while (rest >= 0x80n) {
    out.push(Number(rest & 0x7fn) | 0x80);
    rest >>= 7n;
  }
  out.push(Number(rest));
  return Uint8Array.from(out);
}

/**
 * Reads a uvarint that is the shortest form of its number, from `at`. The number must fit a safe
 * integer: every length and index on the wire does, and a value past that is not one a sound peer
 * sends.
 */
export function readUvarint(bytes: Uint8Array, at: number): { value: number; width: number } {
  let value = 0n;
  for (let used = 0; used < 10; used += 1) {
    const byte = bytes[at + used];
    if (byte === undefined) throw refuseBytes('a uvarint is cut off');
    value |= BigInt(byte & 0x7f) << BigInt(7 * used);
    if ((byte & 0x80) !== 0) continue;
    if (used > 0 && byte === 0) throw refuseBytes('a uvarint is not the shortest form of its number');
    if (value > UINT64_MAX) throw refuseBytes('a uvarint is past 64 bits');
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw refuseBytes('a uvarint is past 2^53, which no length or index on the wire reaches');
    return { value: Number(value), width: used + 1 };
  }
  throw refuseBytes('a uvarint is longer than 10 bytes');
}

/** The tags of the fixed-width key components and how many bytes each takes, the tag included. */
const FIXED_COMPONENT_WIDTH: Readonly<Record<number, number>> = { 0x10: 1, 0x20: 2, 0x30: 18, 0x40: 9, 0x70: 13 };
const BINARY_ID_TAG = 0x60;

/**
 * How many bytes the key component that starts at `at` takes, for any of the seven tags a document id
 * can have. A string or binary component ends at its 00 00, with each zero inside written 00 FF; the
 * others have a fixed width. A component this cannot step over is refused naming why.
 */
export function encodedComponentWidth(bytes: Uint8Array, at = 0): number {
  if (at >= bytes.length) throw refuseBytes('an empty key component');
  const tag = bytes[at] as number;
  if (tag === STRING_ID_TAG || tag === BINARY_ID_TAG) {
    for (let index = at + 1; index < bytes.length; index += 1) {
      if (bytes[index] !== 0x00) continue;
      const next = bytes[index + 1];
      if (next === undefined) break;
      if (next === 0x00) return index + 2 - at;
      if (next !== 0xff) throw refuseBytes(`a key component of tag 0x${tag.toString(16)} has a 0x00 followed by 0x${next.toString(16).padStart(2, '0')}, which no encoder writes`);
      index += 1;
    }
    throw refuseBytes(`a key component of tag 0x${tag.toString(16)} has no terminator`);
  }
  const width = FIXED_COMPONENT_WIDTH[tag];
  if (width === undefined) throw refuseBytes(`unknown key component tag 0x${tag.toString(16).padStart(2, '0')}`);
  if (bytes.length - at < width) throw refuseBytes(`a key component of tag 0x${tag.toString(16)} is ${bytes.length - at} bytes, want ${width}`);
  return width;
}
