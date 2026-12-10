// SPDX-License-Identifier: Apache-2.0
//
// RING_GET_MANY: reads of whole documents, many keys in one frame. The request is the 20-byte client
// prologue once, a count byte (1 to 255), then each key as a 2-byte big-endian length and the body of a
// RING_KEYED get (0x81) or get_fields (0x89) read, so the keys may name different buckets and databases.
// The reply is a RING_REPLY with an outcome and one answer per key, in request order. Reads only, no
// atomicity and no snapshot. What the decoder accepts the encoder writes back to the same bytes.

import { InvalidArgumentError } from '../errors.js';
import { LIMIT, READ_CLASS, WRITE_CLASS } from './constants.js';
import type { RingErrorFrame } from './error-frame.js';
import { decodeRingRead, encodeRingRead, type RingRead } from './keyed.js';
import { decodePrologue, encodePrologue, type Prologue } from './primitives.js';
import { refuseBytes, refuseRequest } from './refusal.js';
import { decodeRingAnswers, decodeRingReply } from './reply.js';

const MAX_KEYS = LIMIT.MaxGetManyKeys;
const PROLOGUE_LEN = LIMIT.RingPrologueLen;
const REQUEST_ID_LEN = LIMIT.RequestIDLen;
/** A frame's length counts its opcode and request id as well as the payload. */
const MAX_PAYLOAD = LIMIT.MaxSubScanBody - 1 - REQUEST_ID_LEN;
const GET = READ_CLASS.RingClassGet;
const GET_FIELDS = READ_CLASS.RingClassGetFields;
const NOTHING_SENT = '. Nothing was sent';

/** One RING_GET_MANY: the client prologue of the whole frame and the reads in request order; answer i belongs to reads[i]. */
export interface RingGetManyRequest {
  prologue: Prologue;
  reads: RingRead[];
}

const sizeMessage = (count: number): string | undefined =>
  count === 0
    ? `RING_GET_MANY carries 0 keys. Send 1 to ${MAX_KEYS} keys, or use Get for one`
    : count > MAX_KEYS
      ? `at most ${MAX_KEYS} keys go in one get-many frame and this has ${count}. Split it into frames of ${MAX_KEYS} or fewer`
      : undefined;

/** Refuses a frame of `count` keys that cannot be sent: none, or more than 255. */
export function checkRingGetManySize(count: number): void {
  const message = sizeMessage(count);
  if (message !== undefined) throw refuseRequest(message);
}

/** The phrase a refusal names a class byte by: "an update (class 0x02)". */
function classPhrase(klass: number): string {
  const hex = `0x${klass.toString(16).padStart(2, '0')}`;
  const names = new Map<number, string>([
    [WRITE_CLASS.OpInsert, 'an insert'], [WRITE_CLASS.OpUpdate, 'an update'], [WRITE_CLASS.OpUpsert, 'an upsert'], [WRITE_CLASS.OpDelete, 'a delete'],
    [WRITE_CLASS.OpStoreVerb, 'a store verb'], [WRITE_CLASS.OpClaim, 'a claim'], [WRITE_CLASS.OpAck, 'an ack'], [WRITE_CLASS.OpRelease, 'a release'],
    [WRITE_CLASS.OpExtend, 'an extend'], [READ_CLASS.RingClassPeek, 'a peek'], [READ_CLASS.RingClassStoreList, 'a store list'],
    [READ_CLASS.RingClassStoreCount, 'a store count'], [READ_CLASS.RingClassLeaseGet, 'a lease_get'], [READ_CLASS.RingClassStoreGet, 'a store_get'],
    [READ_CLASS.RingClassNearest, 'a nearest'], [READ_CLASS.RingClassAggregate, 'an aggregate read'],
  ]);
  const name = names.get(klass);
  return name === undefined ? `class ${hex}` : `${name} (class ${hex})`;
}

const isRead = (klass: number): boolean => (klass >= GET && klass <= READ_CLASS.RingClassStoreCount) || (klass >= READ_CLASS.RingClassLeaseGet && klass <= READ_CLASS.RingClassAggregate);

function classMessage(index: number, count: number, klass: number): string {
  const key = `key ${index} of ${count} is ${classPhrase(klass)}`;
  if (klass >= WRITE_CLASS.OpInsert && klass <= WRITE_CLASS.OpExtend) return `${key}. A get-many reads documents only; send writes in a RING_BATCH`;
  if (isRead(klass)) return `${key}. A get-many reads whole documents (get 0x${GET.toString(16)}, get_fields 0x${GET_FIELDS.toString(16)}); read a store with a store list`;
  return `${key}, which is neither a write (0x01 to 0x09) nor a read (0x81 to 0x84, 0x87 to 0x8B). A get-many reads documents only: send get (0x${GET.toString(16)}) or get_fields (0x${GET_FIELDS.toString(16)})`;
}

const expandMessage = (index: number, count: number): string =>
  `key ${index} of ${count} asks for expand. A get-many does not expand; read one document with its expansion, or a store page with the documents its keys name`;

/**
 * The RING_GET_MANY payload of a request. It refuses what decodeRingGetMany would not accept, with the
 * key named, before any byte is sent.
 */
export function encodeRingGetMany(request: RingGetManyRequest): Uint8Array {
  const count = request.reads.length;
  checkRingGetManySize(count);
  const parts: Uint8Array[] = [encodePrologue(request.prologue), Uint8Array.of(count)];
  let size = PROLOGUE_LEN + 1;
  request.reads.forEach((read, index) => {
    if (read.class !== GET && read.class !== GET_FIELDS) throw refuseRequest(classMessage(index, count, read.class));
    if ((read.options?.expand?.length ?? 0) !== 0) throw refuseRequest(expandMessage(index, count));
    let body: Uint8Array;
    try {
      body = encodeRingRead(read);
    } catch (error) {
      if (!(error instanceof InvalidArgumentError)) throw error;
      const text = error.message.endsWith(NOTHING_SENT) ? error.message.slice(0, -NOTHING_SENT.length) : error.message;
      throw refuseRequest(`key ${index} of ${count}: ${text}`);
    }
    // A get body is far under 65535 bytes: its names, trailer and id are all bounded.
    parts.push(Uint8Array.of(body.length >> 8, body.length & 0xff), body);
    size += 2 + body.length;
    if (size > MAX_PAYLOAD) throw refuseRequest(`the get-many frame is over ${MAX_PAYLOAD} bytes at key ${index} of ${count} and a frame holds at most ${MAX_PAYLOAD}. Split it into smaller frames`);
  });
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * Reads a RING_GET_MANY payload. It never trusts a length: each key is read by the decoder of a read body
 * on exactly the bytes its 2-byte length delimits. A count of zero, a length of zero or past the bytes
 * left, a class other than get and get_fields, expand and bytes after the last key are refused, naming the
 * key where decoding stopped.
 */
export function decodeRingGetMany(payload: Uint8Array): RingGetManyRequest {
  if (payload.length > MAX_PAYLOAD) throw refuseBytes(`a get-many request is ${payload.length} bytes and a frame holds at most ${MAX_PAYLOAD}`);
  if (payload.length < PROLOGUE_LEN + 1) {
    throw refuseBytes(`a get-many request starts with a ${PROLOGUE_LEN}-byte client prologue and a 1-byte count of keys, and this one is ${payload.length} bytes`);
  }
  const prologue = decodePrologue(payload);
  const count = payload[PROLOGUE_LEN] as number;
  const sizeProblem = sizeMessage(count);
  if (sizeProblem !== undefined) throw refuseBytes(sizeProblem);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const reads: RingRead[] = [];
  let at = PROLOGUE_LEN + 1;
  for (let index = 0; index < count; index += 1) {
    if (payload.length - at < 2) {
      throw refuseBytes(`key ${index} of ${count} is missing: the count says ${count} keys and the bytes end after ${index}. Nothing was read; send the count of keys you include, each as a 2-byte length and its body`);
    }
    const size = view.getUint16(at);
    at += 2;
    if (size === 0) throw refuseBytes(`key ${index} of ${count} has a length of 0. Nothing was read; send each key as the 2-byte byte length of its read body and then the body`);
    if (size > payload.length - at) {
      throw refuseBytes(`key ${index} of ${count} claims ${size} bytes and ${payload.length - at} remain. Nothing was read; send each key as the 2-byte byte length of its read body and then exactly that many bytes`);
    }
    const body = payload.subarray(at, at + size);
    at += size;
    const klass = body[0] as number;
    if (klass !== GET && klass !== GET_FIELDS) throw refuseBytes(classMessage(index, count, klass));
    let read: RingRead;
    try {
      read = decodeRingRead(body);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw refuseBytes(`key ${index} of ${count}: ${error.message}. Nothing was read`);
    }
    if ((read.options?.expand?.length ?? 0) !== 0) throw refuseBytes(expandMessage(index, count));
    reads.push(read);
  }
  if (at !== payload.length) throw refuseBytes(`key ${count - 1} of ${count}: ${payload.length - at} bytes follow the last key. Nothing was read; send exactly the keys you counted`);
  return { prologue: { epoch: prologue.epoch, stateSeq: prologue.stateSeq, deadlineMs: prologue.deadlineMs }, reads };
}

/** What one key of a get-many came to: a document, no document (an answer, not an error), or the refusal of that key alone. */
export type GetManyAnswer =
  | { found: false }
  | { found: true; document: Uint8Array; /** `local` when a ready copy on the receiving node answered, `owner` when the owner did. */ servedFrom?: string }
  | { error: RingErrorFrame };

/**
 * Reads the RING_REPLY of a get-many of `keys` keys: an outcome and exactly one answer per key, in request
 * order. A key whose document is gone is `found: false`; a refused key is an error of that key alone and the
 * others are still answered.
 */
export function decodeRingGetManyReply(payload: Uint8Array, keys: number): GetManyAnswer[] {
  const reply = decodeRingReply(payload);
  if (reply.outcome === undefined || reply.answers === undefined) throw refuseBytes('the reply of a get-many carries no answers: it is a RING_REPLY with an outcome and one answer per key');
  const answers = decodeRingAnswers(reply);
  if (answers.length !== keys) throw refuseBytes(`the server answered a get-many of ${keys} keys with ${answers.length} answers`);
  return answers.map((answer, index): GetManyAnswer => {
    if ('error' in answer) return { error: answer.error };
    const lone = answer.reply;
    if (lone.found !== true) return { found: false };
    const documents = lone.elements ?? [];
    if (documents.length !== 1) throw refuseBytes(`the server answered key ${index} as found with ${documents.length} documents, want 1`);
    return lone.servedFrom === undefined ? { found: true, document: documents[0] as Uint8Array } : { found: true, document: documents[0] as Uint8Array, servedFrom: lone.servedFrom };
  });
}
