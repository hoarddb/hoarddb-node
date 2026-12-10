// SPDX-License-Identifier: Apache-2.0
//
// The bytes of a RING_BATCH request, read back so a test can say which documents a frame carried.
// A driver only writes this request, so this reader lives with the tests: the prologue, the count
// byte, then each operation as the class byte, the 40-byte header and the class form the keyed
// codec writes. Every length is taken from the bytes, and a form this reader cannot walk fails the
// test rather than being guessed at.

import { decodeStringId } from '../../src/ring/primitives.js';

export const BATCH_PROLOGUE_BYTES = 20;
const HEADER_BYTES = 40;
const LEASE_BYTES = 16;

export interface DecodedBatchOp {
  /** The write class byte; a batch carries writes only. */
  class: number;
  /** The document id in its key-component encoding. */
  encodedId: Uint8Array;
  /** The id as text when its encoding is a string component, else its hex. */
  id: string;
  /** The whole operation, class byte included. */
  bytes: Uint8Array;
}

export interface DecodedBatch {
  prologue: { epoch: bigint; stateSeq: bigint; deadlineMs: number };
  ops: DecodedBatchOp[];
}

const u16 = (bytes: Uint8Array, at: number): number => ((bytes[at] as number) << 8) | (bytes[at + 1] as number);

const u32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] as number) << 24) | ((bytes[at + 1] as number) << 16) | ((bytes[at + 2] as number) << 8) | (bytes[at + 3] as number);

const u64 = (bytes: Uint8Array, at: number): bigint => {
  let value = 0n;
  for (let step = 0; step < 8; step += 1) value = (value << 8n) | BigInt(bytes[at + step] as number);
  return value;
};

/** The bytes of one write body after its class byte: the header, the document id and the class form. */
function formWidth(bytes: Uint8Array, at: number, klass: number): number {
  let cursor = at + HEADER_BYTES;
  const idWidth = encodedIdWidth(bytes, cursor);
  cursor += idWidth;
  switch (klass) {
    case 0x01:
    case 0x03: {
      cursor += 4 + u32(bytes, cursor);
      const count = u16(bytes, cursor);
      cursor += 2;
      for (let field = 0; field < count; field += 1) {
        const length = u32(bytes, cursor + 2);
        cursor += 6 + length;
      }
      return cursor - at;
    }
    case 0x02: {
      const count = u16(bytes, cursor);
      cursor += 2;
      for (let field = 0; field < count; field += 1) {
        const length = u32(bytes, cursor + 3);
        cursor += 7 + length;
      }
      return trailerWidth(bytes, cursor) + cursor - at;
    }
    case 0x04:
      return trailerWidth(bytes, cursor) + cursor - at;
    case 0x05: {
      const length = u32(bytes, cursor + 3);
      return cursor + 7 + length - at;
    }
    case 0x06:
      return cursor + 2 + 2 + 8 + LEASE_BYTES - at;
    case 0x07:
    case 0x08:
      return cursor + 2 + LEASE_BYTES + 8 - at;
    case 0x09:
      return cursor + 2 + LEASE_BYTES + 8 + 8 - at;
    default:
      throw new Error(`a batch operation of class 0x${klass.toString(16)} is not one this reader walks`);
  }
}

/** The guard trailer: a flags byte and, with the guard bit set, a count and one term per guard. */
function trailerWidth(bytes: Uint8Array, at: number): number {
  const flags = bytes[at] as number;
  if ((flags & 1) === 0) return 1;
  const count = bytes[at + 1] as number;
  let cursor = at + 2;
  for (let term = 0; term < count; term += 1) cursor += 2 + 4 + u32(bytes, cursor + 2);
  return cursor - at;
}

/** The width of the key-component encoding at `at`: the tag decides how the rest is read. */
function encodedIdWidth(bytes: Uint8Array, at: number): number {
  const tag = bytes[at] as number;
  if (tag === 0x50) {
    // A string: the text with each zero written 00 FF, ending 00 00.
    let end = at + 1;
    for (;;) {
      if (bytes[end] === 0 && bytes[end + 1] === 0) return end + 2 - at;
      if (bytes[end] === 0 && bytes[end + 1] === 0xff) {
        end += 2;
        continue;
      }
      end += 1;
    }
  }
  if (tag === 0x10) return 1 + u32(bytes, at + 1);
  if (tag === 0x12 || tag === 0x13) return 1 + 8;
  throw new Error(`a document id of tag 0x${tag.toString(16)} is not one this reader walks`);
}

/** Reads a RING_BATCH request: its prologue and each operation, in frame order. */
export function decodeBatchRequest(payload: Uint8Array): DecodedBatch {
  if (payload.length < BATCH_PROLOGUE_BYTES + 1) throw new Error(`a batch request is ${payload.length} bytes and holds a prologue and a count`);
  const count = payload[BATCH_PROLOGUE_BYTES] as number;
  const prologue = { epoch: u64(payload, 0), stateSeq: u64(payload, 8), deadlineMs: u32(payload, 16) };
  const ops: DecodedBatchOp[] = [];
  let at = BATCH_PROLOGUE_BYTES + 1;
  for (let index = 0; index < count; index += 1) {
    const klass = payload[at] as number;
    const width = 1 + formWidth(payload, at + 1, klass);
    const encodedAt = at + 1 + HEADER_BYTES;
    const idWidth = encodedIdWidth(payload, encodedAt);
    let id: string;
    try {
      id = decodeStringId(payload, encodedAt).id;
    } catch {
      id = Buffer.from(payload.subarray(encodedAt, encodedAt + idWidth)).toString('hex');
    }
    ops.push({ class: klass, encodedId: payload.slice(encodedAt, encodedAt + idWidth), id, bytes: payload.slice(at, at + width) });
    at += width;
  }
  if (at !== payload.length) throw new Error(`the batch says ${count} operations and ${payload.length - at} bytes follow the last one`);
  return { prologue, ops };
}

/** The document ids a RING_BATCH request carries, in frame order. */
export function batchIds(payload: Uint8Array): string[] {
  return decodeBatchRequest(payload).ops.map((op) => op.id);
}
