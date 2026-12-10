// SPDX-License-Identifier: Apache-2.0
//
// The keyed requests of the store verbs (push, pushHeap, put, inc, pop, popN, take): the argument document
// each verb sends, the checks that save a round trip, and the declared types each verb works on. The
// server stays the authority and refuses a mismatch with its own text; the check here names the field and
// the call that does fit.

import { LIMIT, VERB, WRITE_CLASS } from './constants.js';
import { documentProblem, writeCanonical } from './canonical.js';
import type { RingBucketInfo } from './describe.js';
import { targetOf } from './document-requests.js';
import { storeField } from './fields.js';
import type { RingKeyedRequest } from './keyed.js';
import { isWellFormedText } from './primitives.js';
import { refuseRequest } from './refusal.js';
import { typedValue } from './values.js';

const NO_PROLOGUE = { epoch: 0, stateSeq: 0, deadlineMs: 0 };
const TEXT = new TextEncoder();
/** The longest key or entry id, in bytes (the corpus's limits.max_verb_key_bytes). */
const MAX_KEY_BYTES = 1024;
/** The most elements one pop takes. */
export const MAX_POP = 100;
/** The nesting an element document may use; the server reads the same depth. */
const ELEMENT_DEPTH = 100;
const INT64_MAX = 2n ** 63n - 1n;
const INT64_MIN = -(2n ** 63n);

/** A store verb and, when the client knows them, the declared store types it works on. */
export interface VerbCall {
  verb: number;
  types?: readonly string[];
  /** The call that does fit, for the refusal text. */
  fix?: string;
}

export const PUSH_QUEUE: VerbCall = { verb: VERB.VerbPush, types: ['fifoStore', 'lifoStore'], fix: 'push appends to a fifoStore or lifoStore field; use pushHeap for a heapStore field' };
export const PUSH_HEAP: VerbCall = { verb: VERB.VerbPush, types: ['heapStore'], fix: 'pushHeap adds to a heapStore field; use push for a fifoStore or lifoStore field' };
export const PUSH_MANY_QUEUE: VerbCall = { verb: VERB.VerbPushMany, types: ['fifoStore', 'lifoStore'], fix: 'pushMany appends to a fifoStore or lifoStore field; use pushHeapMany for a heapStore field and putMany for a hashStore or btreeStore field' };
export const PUSH_MANY_HEAP: VerbCall = { verb: VERB.VerbPushMany, types: ['heapStore'], fix: 'pushHeapMany adds to a heapStore field; use pushMany for a fifoStore or lifoStore field and putMany for a hashStore or btreeStore field' };
export const PUT_MANY: VerbCall = { verb: VERB.VerbPutMany, types: ['hashStore', 'btreeStore'], fix: 'putMany stores into a hashStore or btreeStore field; use pushMany for a fifoStore or lifoStore field and pushHeapMany for a heapStore field' };
export const PUT: VerbCall = { verb: VERB.VerbPut };
export const INC: VerbCall = { verb: VERB.VerbInc };
export const POP: VerbCall = { verb: VERB.VerbPop };
export const TAKE: VerbCall = { verb: VERB.VerbTake };

/** The request of one store verb on a store field of document `id`; `argument` is the verb's BSON argument, or absent for a pop. */
export function storeVerbRequest(info: RingBucketInfo, where: string, id: string, field: string, call: VerbCall, argument: Uint8Array | undefined): RingKeyedRequest {
  const declared = storeField(info, where, field);
  if (call.types !== undefined && !call.types.includes(declared.type)) {
    throw refuseRequest(`${field} is a ${declared.type}, not a ${call.types.join(' or ')} (bucket ${where}). ${call.fix ?? ''}`.trim());
  }
  const entry = argument === undefined ? { fieldId: declared.id, verb: call.verb } : { fieldId: declared.id, verb: call.verb, value: argument };
  return { prologue: NO_PROLOGUE, write: { class: WRITE_CLASS.OpStoreVerb, ...targetOf(info, id), fields: [entry] } };
}

/** The bytes of an element: an object written as a document, or the bytes of one the caller already has. */
export function elementBytes(element: unknown): Uint8Array {
  if (element instanceof Uint8Array) {
    const problem = documentProblem(element, ELEMENT_DEPTH);
    if (problem !== undefined) throw refuseRequest(`an element is one BSON document, and these bytes are not one: ${problem}`);
    return element;
  }
  if (typeof element !== 'object' || element === null || Array.isArray(element) || element instanceof Date) {
    throw refuseRequest(`an element is a document: send an object, or the bytes of a BSON document, not ${Array.isArray(element) ? 'an array' : element === null ? 'null' : typeof element}`);
  }
  return typedValue('object', element, 'element').subarray(1);
}

/** A key or an entry id: 1 to 1024 bytes of text. */
export function checkKey(what: string, field: string, key: string): void {
  const length = typeof key === 'string' && isWellFormedText(key) ? TEXT.encode(key).length : -1;
  if (length < 1 || length > MAX_KEY_BYTES) {
    throw refuseRequest(`a ${what} of field "${field}" is text of 1 to ${MAX_KEY_BYTES} bytes${length < 0 ? ' and valid UTF-8' : ` and this one is ${length}`}`);
  }
}

export function pushArgument(element: unknown): Uint8Array {
  return writeCanonical('ElementArgDoc', { v: elementBytes(element) });
}

export function heapPushArgument(field: string, entryId: string, priority: number | bigint, element: unknown): Uint8Array {
  checkKey('entry id', field, entryId);
  const whole = heapPriority(priority);
  return writeCanonical('HeapPushArgDoc', { p: whole, e: entryId, v: elementBytes(element) });
}

/** A heap priority is one whole int64 from -2^63+1 to 2^63-1 (all of them but the lowest). */
function heapPriority(priority: number | bigint): bigint {
  const whole = typeof priority === 'number' && Number.isSafeInteger(priority) ? BigInt(priority) : typeof priority === 'bigint' ? priority : undefined;
  if (whole === undefined || whole <= INT64_MIN || whole > INT64_MAX) {
    throw refuseRequest(`a heap priority is a whole number from -2^63+1 to 2^63-1 (a bigint past 2^53), and this one is ${String(priority)}`);
  }
  return whole;
}

export function putArgument(field: string, key: string, element: unknown): Uint8Array {
  checkKey('key', field, key);
  return writeCanonical('PutArgDoc', { k: key, v: elementBytes(element) });
}

export function takeArgument(field: string, key: string): Uint8Array {
  checkKey('key', field, key);
  return writeCanonical('TakeKeyArgDoc', { k: key });
}

export function popArgument(count: number): Uint8Array {
  if (!Number.isInteger(count) || count < 1 || count > MAX_POP) throw refuseRequest(`popN asks for ${String(count)} elements; ask for 1 to ${MAX_POP}`);
  return writeCanonical('PopArgDoc', { n: count });
}

/** The most elements one many-element verb carries, and the most argument bytes. */
const MAX_MANY = LIMIT.MaxManyElements;
const MAX_ARG = LIMIT.MaxVerbArgBytes;

/** One element of a many-element call: the list it came from, its place and a reason it is refused. */
function elementBytesOf(verb: string, list: string, index: number, element: unknown): Uint8Array {
  try {
    return elementBytes(element);
  } catch (error) {
    throw manyElementRefusal(verb, list, index, error instanceof Error ? error.message : String(error));
  }
}

/** A many-element call's count: 1 to 1000, refused before an element is read or a byte is written. */
function checkManyCount(verb: string, count: number): void {
  if (count > MAX_MANY) {
    throw refuseRequest(`${verb} takes 1 to ${MAX_MANY} elements in one call, and this one has ${count} elements. Nothing was written. Split the elements into calls of at most ${MAX_MANY} each; the elements of one call are written together or not at all`);
  }
}

/** A many-element call's bounds: 1 to 1000 elements and an argument of at most 1 MiB, refused before it is written. */
function checkManyBounds(verb: string, count: number, argBytes: number): void {
  if (count === 0) {
    throw refuseRequest(`${verb} takes 1 to ${MAX_MANY} elements and this one has none. Nothing was written. Send at least one element, or leave the call out`);
  }
  if (count > MAX_MANY || argBytes > MAX_ARG) {
    throw refuseRequest(`${verb} takes 1 to ${MAX_MANY} elements and an arg of at most ${MAX_ARG} bytes in one call, and this one has ${count} elements in ${argBytes} bytes. Nothing was written. Split the elements into calls of at most ${MAX_MANY} elements and 1 MiB each; the elements of one call are written together or not at all`);
  }
}

/** One element of a many-element call is refused for `reason`, naming the list and the place. */
function manyElementRefusal(verb: string, list: string, index: number, reason: string): Error {
  return refuseRequest(`${verb}: element ${index} (${list}[${index}]): ${reason}. Nothing was written: no element of this call is stored. Fix element ${index} and send the whole call again`);
}

/** The {vs: [v, ...]} argument of a pushMany: 1 to 1000 elements, each one BSON document, in list order. */
export function pushManyArgument(elements: readonly unknown[]): Uint8Array {
  checkManyCount('push many', elements.length);
  const vs = elements.map((element, index) => elementBytesOf('push many', 'vs', index, element));
  const arg = writeCanonical('ElementsArgDoc', { vs });
  checkManyBounds('push many', elements.length, arg.length);
  return arg;
}

/** One entry of a pushHeapMany: the element under an entry id and a priority, as pushHeap takes them. */
export interface RingHeapEntry {
  entryId: string;
  priority: number | bigint;
  element: unknown;
}

/** One element of a putMany: the element under its key, as put takes them. */
export interface RingKeyedEntry {
  key: string;
  element: unknown;
}

/** The {es: [{p, e, v}, ...]} argument of a pushHeapMany: each entry is what pushHeap takes. */
export function pushHeapManyArgument(entries: readonly RingHeapEntry[]): Uint8Array {
  checkManyCount('push many', entries.length);
  const es = entries.map((entry, index) => {
    let priority: bigint;
    try {
      priority = heapPriority(entry.priority);
      checkKey('entry id', 'es', entry.entryId);
    } catch (error) {
      throw manyElementRefusal('push many', 'es', index, error instanceof Error ? error.message : String(error));
    }
    return { p: priority, e: entry.entryId, v: elementBytesOf('push many', 'es', index, entry.element) };
  });
  const arg = writeCanonical('HeapElementsArgDoc', { es });
  checkManyBounds('push many', entries.length, arg.length);
  return arg;
}

/** The {kvs: [{k, v}, ...]} argument of a putMany: each item is what put takes. */
export function putManyArgument(entries: readonly RingKeyedEntry[]): Uint8Array {
  checkManyCount('put many', entries.length);
  const kvs = entries.map((entry, index) => {
    try {
      checkKey('key', 'kvs', entry.key);
    } catch (error) {
      throw manyElementRefusal('put many', 'kvs', index, error instanceof Error ? error.message : String(error));
    }
    return { k: entry.key, v: elementBytesOf('put many', 'kvs', index, entry.element) };
  });
  const arg = writeCanonical('KeyedElementsArgDoc', { kvs });
  checkManyBounds('put many', entries.length, arg.length);
  return arg;
}

/** The increments document of an inc: the paths in byte order, so one call has one byte form, each with a number the owner can add. */
function incrementsDocument(increments: Record<string, unknown>): Uint8Array {
  const paths = Object.keys(increments).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  if (paths.length === 0) throw refuseRequest('inc names no path; send at least one dotted path and the amount to add');
  const parts: Uint8Array[] = [];
  for (const path of paths) {
    const amount = increments[path];
    if (!(typeof amount === 'number' && Number.isFinite(amount)) && typeof amount !== 'bigint') {
      throw refuseRequest(`the amount for "${path}" is ${typeof amount === 'object' ? 'not a number' : `a ${typeof amount}`}. inc takes numbers; a decimal is refused, store money in integer minor units`);
    }
    if (path.includes('\0') || path.length === 0) throw refuseRequest(`an inc path is text with no zero byte and at least one character, and this one is ${JSON.stringify(path)}`);
    const typed = typedValue('number', amount, path);
    parts.push(Uint8Array.of(typed[0] as number), TEXT.encode(path), Uint8Array.of(0), typed.subarray(1));
  }
  const body = Buffer.concat(parts);
  const out = Buffer.alloc(body.length + 5);
  out.writeInt32LE(out.length, 0);
  body.copy(out, 4);
  return out;
}

export function incArgument(field: string, key: string, increments: Record<string, unknown>, returnAfter: boolean): Uint8Array {
  checkKey('key', field, key);
  return writeCanonical('IncArgDoc', { k: key, v: incrementsDocument(increments), r: returnAfter ? true : undefined });
}
