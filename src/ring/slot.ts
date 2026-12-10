// SPDX-License-Identifier: Apache-2.0
//
// The placement key of a keyed document and the slot it lives in: the top 13 bits of the xxHash64 of the
// key. A wrong slot reads and writes the wrong owner with no error, so the hash is the published
// algorithm (seed 0), written here by hand because this package takes no dependency for it, and held to
// the server's own placements by test/unit/ring-slot.test.ts.

import { LIMIT } from './constants.js';
import { encodeUvarint } from './primitives.js';

const SLOT_SHIFT = 51n;
const TEXT = new TextEncoder();
const MASK = 2n ** 64n - 1n;
const PRIME1 = 11400714785074694791n;
const PRIME2 = 14029467366897019727n;
const PRIME3 = 1609587929392839161n;
const PRIME4 = 9650029242287828579n;
const PRIME5 = 2870177450012600261n;

const rotateLeft = (value: bigint, bits: bigint): bigint => ((value << bits) | (value >> (64n - bits))) & MASK;

/** Folds one 8-byte lane into an accumulator. */
function round(accumulator: bigint, lane: bigint): bigint {
  return (rotateLeft((accumulator + lane * PRIME2) & MASK, 31n) * PRIME1) & MASK;
}

/** Folds one accumulator into the hash of an input of 32 bytes or more. */
function mergeRound(hash: bigint, accumulator: bigint): bigint {
  return (((hash ^ round(0n, accumulator)) * PRIME1) + PRIME4) & MASK;
}

/** xxHash64 with seed 0. */
export function ringXxh64(input: Uint8Array): bigint {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const length = input.length;
  let at = 0;
  let hash: bigint;
  if (length >= 32) {
    let acc1 = (PRIME1 + PRIME2) & MASK;
    let acc2 = PRIME2;
    let acc3 = 0n;
    let acc4 = (0n - PRIME1) & MASK;
    for (; length - at >= 32; at += 32) {
      acc1 = round(acc1, view.getBigUint64(at, true));
      acc2 = round(acc2, view.getBigUint64(at + 8, true));
      acc3 = round(acc3, view.getBigUint64(at + 16, true));
      acc4 = round(acc4, view.getBigUint64(at + 24, true));
    }
    hash = (rotateLeft(acc1, 1n) + rotateLeft(acc2, 7n) + rotateLeft(acc3, 12n) + rotateLeft(acc4, 18n)) & MASK;
    for (const accumulator of [acc1, acc2, acc3, acc4]) hash = mergeRound(hash, accumulator);
  } else {
    hash = PRIME5;
  }
  hash = (hash + BigInt(length)) & MASK;
  for (; length - at >= 8; at += 8) {
    hash ^= round(0n, view.getBigUint64(at, true));
    hash = (rotateLeft(hash, 27n) * PRIME1 + PRIME4) & MASK;
  }
  if (length - at >= 4) {
    hash ^= (BigInt(view.getUint32(at, true)) * PRIME1) & MASK;
    hash = (rotateLeft(hash, 23n) * PRIME2 + PRIME3) & MASK;
    at += 4;
  }
  for (; at < length; at += 1) {
    hash ^= (BigInt(input[at] as number) * PRIME5) & MASK;
    hash = (rotateLeft(hash, 11n) * PRIME1) & MASK;
  }
  hash ^= hash >> 33n;
  hash = (hash * PRIME2) & MASK;
  hash ^= hash >> 29n;
  hash = (hash * PRIME3) & MASK;
  hash ^= hash >> 32n;
  return hash;
}

/**
 * The placement key of one document: the database name and the bucket name, each behind a uvarint
 * length, then the encoded id. The lengths keep ("ab", "c") and ("a", "bc") apart, as the server's own
 * placement key does.
 */
export function ringPlacementKey(database: string, bucket: string, encodedId: Uint8Array): Uint8Array {
  const databaseBytes = TEXT.encode(database);
  const bucketBytes = TEXT.encode(bucket);
  const parts = [encodeUvarint(databaseBytes.length), databaseBytes, encodeUvarint(bucketBytes.length), bucketBytes, encodedId];
  const key = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    key.set(part, at);
    at += part.length;
  }
  return key;
}

/** The slot of a document in a table of 8192 slots. */
export function ringSlot(database: string, bucket: string, encodedId: Uint8Array): number {
  const slot = Number(ringXxh64(ringPlacementKey(database, bucket, encodedId)) >> SLOT_SHIFT);
  // A hash is 64 bits and the shift leaves 13, so a slot past the table is a change of the constant, not of the input.
  if (slot >= LIMIT.Slots) throw new Error(`slot ${slot} is past the ${LIMIT.Slots} slots of a table: the shift and the slot count disagree`);
  return slot;
}
