// SPDX-License-Identifier: Apache-2.0
//
// RING_KEYED: the payload of every call that names one document. It is a 20-byte prologue, a class
// byte, the 40-byte header and the form of the class, all binary and big endian, so the layout is
// written by hand from the wire module and held to the frozen rows of ring-inputs.json byte for byte.
//
// This codec writes the document writes (insert, update, upsert, delete), the store verb, the four lease
// writes (claim, ack, release, extend), and the reads of one document, one page of a store field, a store
// field's count, a lease, one element by key, named fields and an aggregate read. Nearest is a later unit's
// and is refused by name.
// One definition of a well-formed request serves the writer and the reader: what the reader accepts
// writes back to the same bytes.

import { LIMIT, READ_CLASS, TRAILER, WRITE_CLASS } from './constants.js';
import { checkFieldNames, documentProblem, elementsOf, nonCanonicalProblem } from './canonical.js';
import { decodeRingReadOptions, encodeRingReadOptions, isEmptyReadOptions, checkReadOptions, type RingReadOptions } from './options.js';
import { decodePrologue, encodedComponentWidth, encodeHeader, encodePrologue, isWellFormedText, type Prologue } from './primitives.js';
import { asWireRefusal, refuseBytes, refuseRequest } from './refusal.js';

const HEADER_LEN = LIMIT.HeaderLen;
const PROLOGUE_LEN = LIMIT.RingPrologueLen;
const MAX_ID = LIMIT.MaxEncodedID;
const MAX_KEY = LIMIT.MaxVerbKeyBytes;
const MAX_PEEK = LIMIT.MaxPeek;
/** The most elements a store list page holds. The wire module holds this bound outside the generated table. */
const MAX_STORE_PAGE = 1000;
const MAX_AFTER = LIMIT.MaxAfter;
const MAX_FRAME = LIMIT.MaxSubScanBody;
const MAX_GUARD = LIMIT.MaxGuardTerms;
const MAX_VERB_ARG = LIMIT.MaxVerbArgBytes;
const VERB_ARG_DEPTH = LIMIT.VerbArgDepth;
const INT64_MAX = 2n ** 63n - 1n;
const TEXT = new TextEncoder();
const STRICT_TEXT = new TextDecoder('utf-8', { fatal: true });

const INSERT = WRITE_CLASS.OpInsert;
const UPDATE = WRITE_CLASS.OpUpdate;
const UPSERT = WRITE_CLASS.OpUpsert;
const DELETE = WRITE_CLASS.OpDelete;
const STORE_VERB = WRITE_CLASS.OpStoreVerb;
const CLAIM = WRITE_CLASS.OpClaim;
const ACK = WRITE_CLASS.OpAck;
const RELEASE = WRITE_CLASS.OpRelease;
const EXTEND = WRITE_CLASS.OpExtend;
const GET = READ_CLASS.RingClassGet;
const PEEK = READ_CLASS.RingClassPeek;
const STORE_LIST = READ_CLASS.RingClassStoreList;
const STORE_COUNT = READ_CLASS.RingClassStoreCount;
const STORE_GET = READ_CLASS.RingClassStoreGet;
const LEASE_GET = READ_CLASS.RingClassLeaseGet;
const GET_FIELDS = READ_CLASS.RingClassGetFields;
const AGGREGATE = READ_CLASS.RingClassAggregate;
const LEASE_LEN = 16;
/** The most messages one claim leases: its count is two bytes. */
const MAX_CLAIM = 0xffff;
/** The longest aggregate path: its length is one byte. */
const MAX_AGGREGATE_PATH = 255;
const MAX_AGGREGATE_LIMIT = LIMIT.AggregateMaxLimit;
const VERB_POP = 2;
const VERB_PUSH_MANY = 6;
const VERB_PUT_MANY = 7;
/** The most elements one push many or put many carries; the owner's own constant is in server-limits.json. */
const MAX_MANY_ELEMENTS = LIMIT.MaxManyElements;
const VERB_FIRST = 1;
const VERB_LAST = 7;
const UPDATE_RENAME_TO = 9;
const UPDATE_LAST = 9;
const RETURN_AFTER = 1;
const RETURN_BEFORE = 2;
const GUARD_FIRST_FIELD = 2;

/** The classes this driver writes; nearest is a later unit's. */
const WRITTEN_WRITES: readonly number[] = [INSERT, UPDATE, UPSERT, DELETE, STORE_VERB, CLAIM, ACK, RELEASE, EXTEND];
const WRITTEN_READS: readonly number[] = [GET, PEEK, STORE_LIST, STORE_COUNT, LEASE_GET, STORE_GET, GET_FIELDS, AGGREGATE];
/** The writes that name one store field and carry no document, value or verb. */
const LEASE_WRITES: readonly number[] = [CLAIM, ACK, RELEASE, EXTEND];

/** One field entry of a write. Which members a class reads: insert and upsert `fieldId` and `value`; update also `updateOp`; a store verb `fieldId`, `verb` and `value` (the argument). */
export interface RingFieldEntry {
  fieldId: number;
  /** The update operator, 1 to 9 (update only). */
  updateOp?: number;
  /** The store verb, 1 to 7 (store verb only). */
  verb?: number;
  /** A typed value (its type byte, then the BSON bytes), or a store verb's argument document. */
  value?: Uint8Array;
}

/** One equality of a guard: the stored value of the field must equal `value`, a typed value. */
export interface RingGuardTerm {
  fieldId: number;
  value: Uint8Array;
}

/** What every keyed request names about the bucket it was formed against and the document it is for. */
export interface RingKeyedTarget {
  bucketId: number | bigint;
  declVersion: number | bigint;
  schemaSeen: number | bigint;
  /** The document id in its key-component encoding: for a string, the tag 0x50, the text with each zero as 00 FF, then 00 00. */
  encodedId: Uint8Array;
}

/** A write class and its form. */
export interface RingWrite extends RingKeyedTarget {
  /** 0x01 insert, 0x02 update, 0x03 upsert, 0x04 delete, 0x05 store verb. */
  class: number;
  /** The id as a typed value (insert and upsert only). */
  idValue?: Uint8Array;
  fields?: RingFieldEntry[];
  /** Equalities the stored document must satisfy before the write applies (update and delete only), ascending field ids from 2. */
  guard?: RingGuardTerm[];
  /** 0 none, 1 the document after, 2 the document before (update and delete only; a delete cannot return after). */
  returnMode?: number;
  /** How many messages a claim leases, 1 to 65535 (claim only). */
  count?: number;
  /** The 16-byte lease a claim returned (ack, release and extend). */
  lease?: Uint8Array;
  /** How long an extended lease lasts from now, in milliseconds (extend only). */
  until?: number | bigint;
}

/**
 * A read class and its form. Members a class does not use are left out, and one given is refused:
 * get (`encodedId`), peek (`fieldId`, `limit` 1 to 100), store list (`fieldId`, `limit` 1 to 1000, `after`),
 * store count (`fieldId`), store get (`fieldId`, `key`), get_fields (`fieldNames`), aggregate (`fieldId`,
 * `aggregate`, `limit` 0 to 10000, `after`).
 */
export interface RingRead extends RingKeyedTarget {
  /** 0x81 get, 0x82 peek, 0x83 store list, 0x84 store count, 0x88 store get, 0x89 get_fields, 0x8B aggregate. */
  class: number;
  fieldId?: number;
  limit?: number;
  /** The store list cursor, exclusive; left out for the first page. */
  after?: Uint8Array;
  /** The element key of a hash or btree store, or the entry id of a heap. */
  key?: string;
  /** The scalar fields a get_fields returns besides _id_, 1 to 64 names. */
  fieldNames?: string[];
  /** The 16-byte lease a claim returned (lease_get only). */
  lease?: Uint8Array;
  /** The maintained aggregate an aggregate read names (aggregate only). */
  aggregate?: RingAggregateRead;
  /** What a get, a store list and a get_fields carry after the class form. */
  options?: RingReadOptions;
}

/** The kind and the element paths of an aggregate read: a sum, a sum per value, a count per value, or the declaration. */
export interface RingAggregateRead {
  /** 0 describe, 1 sum, 2 sum by, 3 count by. */
  kind: number;
  /** The summed element path of a sum or a sum by; empty otherwise. */
  field: string;
  /** The grouped-by element path of a sum by or a count by; empty otherwise. */
  by: string;
}

/** One RING_KEYED payload: a prologue and exactly one of a write and a read. */
export interface RingKeyedRequest {
  prologue: Prologue;
  write?: RingWrite;
  read?: RingRead;
}

const hexByte = (value: number): string => `0x${value.toString(16).padStart(2, '0')}`;

/** The refusal of a class byte that is neither a write nor a read. */
function classRefusal(klass: number): Error {
  return refuseRequest(`request class ${hexByte(klass)} is neither a write (0x01 to 0x09) nor a read (0x81 to 0x84, 0x87 to 0x8B). Send a class from one of those ranges`);
}

function isKnownClass(klass: number): boolean {
  return (klass >= INSERT && klass <= WRITE_CLASS.OpExtend) || (klass >= GET && klass <= STORE_COUNT) || (klass >= READ_CLASS.RingClassLeaseGet && klass <= READ_CLASS.RingClassAggregate);
}

/** A class the wire has but this driver does not send yet. */
function notWrittenYet(klass: number): Error {
  return refuseRequest(`this driver does not write class ${hexByte(klass)} yet. The classes it writes are ${[...WRITTEN_WRITES, ...WRITTEN_READS].map(hexByte).join(', ')}`);
}

function checkClass(klass: number, written: readonly number[]): void {
  if (typeof klass !== 'number' || !isKnownClass(klass)) throw classRefusal(klass);
  if (!written.includes(klass)) throw notWrittenYet(klass);
}

/** The id in its key-component encoding, 1 to 1024 bytes, one whole component of any of the seven tags. */
function checkEncodedId(encodedId: unknown): asserts encodedId is Uint8Array {
  if (!(encodedId instanceof Uint8Array) || encodedId.length === 0 || encodedId.length > MAX_ID) {
    throw refuseRequest(`document id encoding is ${encodedId instanceof Uint8Array ? encodedId.length : 'not bytes'} bytes, want 1 to ${MAX_ID}`);
  }
  let width: number;
  try {
    width = encodedComponentWidth(encodedId);
  } catch (error) {
    throw refuseRequest(`document id encoding is not an EncodeComponent value: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (width !== encodedId.length) throw refuseRequest(`document id encoding is ${encodedId.length} bytes but its component is ${width}`);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function u16(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value);
  return out;
}

function u64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value);
  return out;
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

/** [length:4 BE][bytes]. */
function withLength(bytes: Uint8Array | undefined): Uint8Array {
  const body = bytes ?? new Uint8Array(0);
  return concat([u32(body.length), body]);
}

// ---- writes -----------------------------------------------------------------------------------------

/** The many-element refusals, in the words the server's edge gives them, so both say the same of the same list. */
function manyRefusal(verb: number, count: number, size: number): Error {
  const name = verb === VERB_PUSH_MANY ? 'push many' : 'put many';
  if (count === 0) return refuseRequest(`${name} takes 1 to ${MAX_MANY_ELEMENTS} elements and this one has none. Send at least one element, or leave the call out`);
  return refuseRequest(
    `${name} takes 1 to ${MAX_MANY_ELEMENTS} elements and an arg of at most ${MAX_VERB_ARG} bytes in one call, and this one has ${count} elements in ${size} bytes. ` +
      `Split the elements into calls of at most ${MAX_MANY_ELEMENTS} elements and 1 MiB each; the elements of one call are written together or not at all`,
  );
}

/**
 * The edge's count of a many-element argument: its one member holds a list of 1 to 1000 items. The
 * items' layout is the owner's to check, so a document of any other shape passes.
 */
function checkManyCount(verb: number, arg: Uint8Array): void {
  const members = elementsOf(arg, 'the arg');
  const only = members[0];
  if (members.length !== 1 || only === undefined) return;
  if (only.type === 0x0a) throw manyRefusal(verb, 0, arg.length);
  if (only.type !== 0x04) return;
  const count = elementsOf(arg.subarray(only.start, only.start + only.width), 'the list').length;
  if (count === 0 || count > MAX_MANY_ELEMENTS) throw manyRefusal(verb, count, arg.length);
}

/**
 * The store verb argument rule that needs no store type: a pop may send none, any other verb one BSON
 * document of at most 1 MiB that re-encodes to the same bytes, and a push many or put many carries 1 to
 * 1000 elements.
 */
function checkVerbArg(verb: number, arg: Uint8Array): void {
  if (verb === VERB_POP && arg.length === 0) return;
  if (arg.length === 0) {
    throw refuseRequest(`store verb ${verb} needs a BSON arg and this one is empty. Send the arg document of the verb, for example {v: <element>} for a push or {k: <key>, v: <element>} for a put`);
  }
  if (arg.length > MAX_VERB_ARG) throw refuseRequest(`the arg is ${arg.length} bytes and at most ${MAX_VERB_ARG} bytes are taken`);
  const problem = documentProblem(arg, VERB_ARG_DEPTH);
  if (problem !== undefined) throw refuseRequest(`the arg is not a valid BSON document: ${problem}`);
  const layout = nonCanonicalProblem(arg);
  if (layout !== undefined) throw refuseRequest(`the arg is not one canonical BSON document (${layout}). Send arrays whose elements are named 0, 1, 2 in order`);
  if (verb === VERB_PUSH_MANY || verb === VERB_PUT_MANY) checkManyCount(verb, arg);
}

function checkGuard(write: RingWrite): void {
  const guard = write.guard ?? [];
  const mode = write.returnMode ?? 0;
  if (guard.length === 0 && mode === 0) return;
  if (write.class !== UPDATE && write.class !== DELETE) {
    throw refuseRequest(`operation class ${hexByte(write.class)} takes no guard and no return; both belong to UPDATE and DELETE only. Drop the guard and the return mode`);
  }
  if (!Number.isInteger(mode) || mode < 0 || mode > RETURN_BEFORE) throw refuseRequest(`return mode ${String(mode)} is not one of 0 none, 1 after or 2 before`);
  if (write.class === DELETE && mode === RETURN_AFTER) throw refuseRequest('DELETE cannot return the document after it is gone; use return before to get the document as it was');
  if (guard.length > MAX_GUARD) throw refuseRequest(`guard has ${guard.length} terms, more than the ${MAX_GUARD} a guard may name`);
  let previous = 0;
  guard.forEach((term, index) => {
    if (!Number.isInteger(term.fieldId) || term.fieldId < GUARD_FIRST_FIELD || term.fieldId > 0xffff) {
      throw refuseRequest(`guard names field id ${String(term.fieldId)}; ids 0 and 1 are reserved, so guards name fields from id ${GUARD_FIRST_FIELD}`);
    }
    if (index > 0 && term.fieldId <= previous) throw refuseRequest(`guard field id ${term.fieldId} follows ${previous}; guard terms ascend by field id with no repeats`);
    if (!(term.value instanceof Uint8Array) || term.value.length === 0) throw refuseRequest(`guard field ${term.fieldId} has no value; a value is its type byte then the BSON bytes`);
    previous = term.fieldId;
  });
}

function checkFieldEntry(klass: number, field: RingFieldEntry): void {
  const usesOp = klass === UPDATE;
  const usesVerb = klass === STORE_VERB;
  const usesValue = klass === INSERT || klass === UPSERT || klass === UPDATE || klass === STORE_VERB;
  const valueLength = field.value?.length ?? 0;
  if (!usesOp && field.updateOp !== undefined) throw refuseRequest(`operation class ${hexByte(klass)} does not use an update code on field ${field.fieldId}`);
  if (!usesVerb && field.verb !== undefined) throw refuseRequest(`operation class ${hexByte(klass)} does not use a store verb on field ${field.fieldId}`);
  if (!usesValue && valueLength !== 0) throw refuseRequest(`operation class ${hexByte(klass)} does not carry a value on field ${field.fieldId}`);
  if (klass === INSERT || klass === UPSERT) {
    if (valueLength === 0) throw refuseRequest(`field ${field.fieldId} has no value; a value is its type byte then the BSON bytes`);
  } else if (klass === UPDATE) {
    const code = field.updateOp ?? 0;
    if (!Number.isInteger(code) || code < 1 || code > UPDATE_LAST) throw refuseRequest(`field ${field.fieldId} has update code ${hexByte(code)}, want 0x01 to 0x09`);
    if (code === UPDATE_RENAME_TO && valueLength !== 2) throw refuseRequest(`field ${field.fieldId} renames to a 2-byte field id, got ${valueLength} bytes`);
  } else if (klass === STORE_VERB) {
    const verb = field.verb ?? 0;
    if (!Number.isInteger(verb) || verb < VERB_FIRST || verb > VERB_LAST) {
      throw refuseRequest(`field ${field.fieldId} has store verb ${String(verb)}, want 1 push, 2 pop, 3 take, 4 put, 5 inc, 6 push many or 7 put many`);
    }
    checkVerbArg(verb, field.value ?? new Uint8Array(0));
  }
}

function checkWriteFields(write: RingWrite): void {
  const fields = write.fields ?? [];
  if (write.class === DELETE) {
    if (fields.length !== 0) throw refuseRequest(`DELETE carries no fields, got ${fields.length}`);
    return;
  }
  if ((write.class === STORE_VERB || LEASE_WRITES.includes(write.class)) && fields.length !== 1) throw refuseRequest(`operation class ${hexByte(write.class)} names exactly one store field, got ${fields.length}`);
  if (fields.length > 0xffff) throw refuseRequest(`operation class ${hexByte(write.class)} carries ${fields.length} fields, more than the 65535 a field count can hold`);
  const seen = new Set<number>();
  for (const field of fields) {
    if (!Number.isInteger(field.fieldId) || field.fieldId < 1 || field.fieldId > 0xffff) throw refuseRequest('field id 0 is never allocated; fields are named by id from 1 to 65535');
    if (seen.has(field.fieldId)) throw refuseRequest(`field id ${field.fieldId} appears twice; an operation carries one entry per field id, so combine them into one`);
    seen.add(field.fieldId);
    checkFieldEntry(write.class, field);
  }
}

/** The one definition of a well-formed write, shared by the writer and the reader. */
function checkWrite(write: RingWrite): void {
  checkClass(write.class, WRITTEN_WRITES);
  checkEncodedId(write.encodedId);
  const usesId = write.class === INSERT || write.class === UPSERT;
  if (usesId) {
    if (!(write.idValue instanceof Uint8Array) || write.idValue.length === 0) throw refuseRequest(`operation class ${hexByte(write.class)} needs a non-empty id value`);
  } else if (write.idValue !== undefined && write.idValue.length !== 0) {
    throw refuseRequest(`operation class ${hexByte(write.class)} does not carry an id value; drop idValue`);
  }
  checkGuard(write);
  checkWriteFields(write);
  checkLeaseMembers(write);
}

/** The members only the lease writes carry: a claim its count, ack, release and extend their lease, an extend its deadline. */
function checkLeaseMembers(write: RingWrite): void {
  const klass = write.class;
  if (klass === CLAIM) {
    const count = write.count;
    if (count === undefined || !Number.isInteger(count) || count < 1 || count > MAX_CLAIM) {
      throw refuseRequest(`a claim asks for count ${String(count ?? 0)}; it must be 1 to ${MAX_CLAIM}`);
    }
  } else if (write.count !== undefined) {
    throw refuseRequest(`operation class ${hexByte(klass)} does not use a count; only a claim has one. Drop count`);
  }
  if (klass === ACK || klass === RELEASE || klass === EXTEND) {
    if (!(write.lease instanceof Uint8Array) || write.lease.length !== LEASE_LEN) {
      throw refuseRequest(`operation class ${hexByte(klass)} names the 16-byte lease id a claim returned and this one is ${write.lease instanceof Uint8Array ? `${write.lease.length} bytes` : 'missing'}. Send the lease of the claim's result`);
    }
  } else if (write.lease !== undefined) {
    throw refuseRequest(`operation class ${hexByte(klass)} does not name a lease; only an ack, a release and an extend do. Drop the lease`);
  }
  if (klass === EXTEND) {
    const until = write.until;
    const whole = typeof until === 'number' && Number.isSafeInteger(until) ? BigInt(until) : typeof until === 'bigint' ? until : undefined;
    if (whole === undefined || whole < 1n || whole > INT64_MAX) {
      throw refuseRequest(`an extend needs until, how long the lease lasts from now in milliseconds, as a whole number above 0; this one is ${String(until)}`);
    }
  } else if (write.until !== undefined) {
    throw refuseRequest(`operation class ${hexByte(klass)} does not use until; only an extend has a deadline. Drop until`);
  }
}

function trailerOf(write: RingWrite): Uint8Array {
  const guard = write.guard ?? [];
  const trailer = ((write.returnMode ?? 0) << TRAILER.return_shift) | (guard.length > 0 ? TRAILER.guard_bit : 0);
  if (guard.length === 0) return Uint8Array.of(trailer);
  const terms = guard.map((term) => concat([u16(term.fieldId), withLength(term.value)]));
  return concat([Uint8Array.of(trailer, guard.length), ...terms]);
}

/** [class][header:40][form] of one write: the body a RING_BATCH carries per operation and a RING_KEYED after its prologue. */
export function encodeRingWrite(write: RingWrite): Uint8Array {
  checkWrite(write);
  const parts: Uint8Array[] = [Uint8Array.of(write.class), encodeHeader(write), write.encodedId];
  const fields = write.fields ?? [];
  switch (write.class) {
    case INSERT:
    case UPSERT:
      parts.push(withLength(write.idValue), u16(fields.length));
      for (const field of fields) parts.push(u16(field.fieldId), withLength(field.value));
      break;
    case UPDATE:
      parts.push(u16(fields.length));
      for (const field of fields) parts.push(Uint8Array.of(field.updateOp as number), u16(field.fieldId), withLength(field.value));
      parts.push(trailerOf(write));
      break;
    case DELETE:
      parts.push(trailerOf(write));
      break;
    case CLAIM:
      // The owner stamps the clock and the nonce; a client sends zeros.
      parts.push(u16((fields[0] as RingFieldEntry).fieldId), u16(write.count as number), u64(0n), new Uint8Array(LEASE_LEN));
      break;
    case ACK:
    case RELEASE:
      parts.push(u16((fields[0] as RingFieldEntry).fieldId), write.lease as Uint8Array, u64(0n));
      break;
    case EXTEND:
      parts.push(u16((fields[0] as RingFieldEntry).fieldId), write.lease as Uint8Array, u64(0n), u64(BigInt(write.until as number | bigint)));
      break;
    default: {
      const field = fields[0] as RingFieldEntry;
      parts.push(u16(field.fieldId), Uint8Array.of(field.verb as number), withLength(field.value));
    }
  }
  return concat(parts);
}

// ---- reads ------------------------------------------------------------------------------------------

function limitName(klass: number): string {
  return klass === PEEK ? 'count' : 'limit';
}

/** The aggregate kinds and the paths each names; the owner refuses the same mismatches with its own text. */
function checkAggregate(read: RingRead): void {
  const aggregate = read.aggregate;
  if (read.class !== AGGREGATE) {
    if (aggregate !== undefined) throw refuseRequest(`read class ${hexByte(read.class)} names no aggregate; drop it (only an aggregate read, ${hexByte(AGGREGATE)}, carries one)`);
    return;
  }
  if (aggregate === undefined) {
    throw refuseRequest('an aggregate read names a kind and this one has none. Send 0 (describe), 1 (sum), 2 (sum by) or 3 (count by)');
  }
  const { kind, field, by } = aggregate;
  if (!Number.isInteger(kind) || kind < 0 || kind > 3) {
    throw refuseRequest(`an aggregate read names kind ${String(kind)}; send 0 (describe), 1 (sum), 2 (sum by) or 3 (count by)`);
  }
  const pathBytes = (path: unknown): number => (typeof path === 'string' && isWellFormedText(path) ? TEXT.encode(path).length : -1);
  if (pathBytes(field) > MAX_AGGREGATE_PATH || pathBytes(by) > MAX_AGGREGATE_PATH) {
    throw refuseRequest(`an aggregate path is at most ${MAX_AGGREGATE_PATH} bytes of text`);
  }
  if (kind === 0 && (field !== '' || by !== '')) throw refuseRequest('a describe names no field or by; drop them');
  if ((kind === 1 || kind === 2) && field === '') throw refuseRequest('a sum names the element field to sum; send its path');
  if ((kind === 2 || kind === 3) && by === '') throw refuseRequest('a by form names the element field to group by; send its path');
  if ((kind === 1 && by !== '') || (kind === 3 && field !== '')) {
    throw refuseRequest('this aggregate kind takes no such path; a sum has no by and a count by has no field');
  }
}

/** A by page's limit is 0 (the server's default of 100) to 10000, and its cursor at most the wire's. */
function checkAggregatePage(read: RingRead): void {
  const limit = read.limit ?? 0;
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_AGGREGATE_LIMIT) {
    throw refuseRequest(`an aggregate page asks for limit ${String(limit)}; ask for 0 (the default 100) to ${MAX_AGGREGATE_LIMIT}`);
  }
  if (read.after !== undefined && read.after.length > MAX_AFTER) throw refuseRequest(`the aggregate cursor is ${read.after.length} bytes and at most ${MAX_AFTER} are taken`);
}

/** The one definition of a well-formed read, shared by the writer and the reader. */
function checkRead(read: RingRead): void {
  checkClass(read.class, WRITTEN_READS);
  checkEncodedId(read.encodedId);
  const klass = read.class;
  const usesNames = klass === GET_FIELDS;
  const usesField = klass !== GET && !usesNames;
  const usesLimit = klass === PEEK || klass === STORE_LIST;
  const usesKey = klass === STORE_GET;
  const usesLease = klass === LEASE_GET;
  const carriesOptions = klass === GET || klass === STORE_LIST || klass === GET_FIELDS;
  if (usesNames) {
    checkFieldNames('fields', read.fieldNames ?? []);
    if (read.fieldId !== undefined) throw refuseRequest(`a get_fields names scalar fields in fields and no store field; drop field id ${read.fieldId}`);
  } else if (read.fieldNames !== undefined) {
    throw refuseRequest(`read class ${hexByte(klass)} names no scalar fields to return; drop fields (only a get_fields, 0x89, carries them)`);
  }
  if (usesField) {
    if (read.fieldId === undefined || !Number.isInteger(read.fieldId) || read.fieldId < 1 || read.fieldId > 0xffff) {
      throw refuseRequest(`read class ${hexByte(klass)} names a store field and field id ${String(read.fieldId ?? 0)} is never allocated; send the field's id from 1`);
    }
  } else if (!usesNames && read.fieldId !== undefined) {
    throw refuseRequest(`a document get names no store field; drop field id ${read.fieldId}`);
  }
  if (usesLease) {
    const lease = read.lease;
    if (!(lease instanceof Uint8Array) || lease.length !== LEASE_LEN) {
      throw refuseRequest(`a lease_get names the 16-byte lease id a claim returned and this one is ${lease instanceof Uint8Array ? `${lease.length} bytes` : 'missing'}. Send the lease of the claim's result`);
    }
    if (lease.every((byte) => byte === 0)) {
      throw refuseRequest("a lease_get names the lease id of a claim and this one is all zeros, which is what a claim returns when the field had nothing to lease. There is nothing to lease and nothing to read; claim first and send the lease of its result");
    }
  } else if (read.lease !== undefined) {
    throw refuseRequest(`read class ${hexByte(klass)} names no lease; drop the lease id (only a lease_get, ${hexByte(LEASE_GET)}, carries one)`);
  }
  if (usesKey) {
    const key = read.key;
    if (typeof key !== 'string' || !isWellFormedText(key)) {
      if (typeof key === 'string') throw refuseRequest('the store_get key is not valid UTF-8. Send a key and an entry id as text; encode binary values as hex or base64 first');
      throw refuseRequest(`a store_get names the element key (a hashStore or btreeStore) or entry id (a heapStore) to read and this one is missing; it must be 1 to ${MAX_KEY} bytes`);
    }
    const bytes = TEXT.encode(key).length;
    if (bytes < 1 || bytes > MAX_KEY) {
      throw refuseRequest(`a store_get names the element key (a hashStore or btreeStore) or entry id (a heapStore) to read and this one is ${bytes} bytes; it must be 1 to ${MAX_KEY}`);
    }
  } else if (read.key !== undefined) {
    throw refuseRequest(`read class ${hexByte(klass)} names no element key; drop ${JSON.stringify(read.key)} (only a store_get, 0x88, carries one)`);
  }
  if (usesLimit) {
    const max = klass === PEEK ? MAX_PEEK : MAX_STORE_PAGE;
    const limit = read.limit;
    if (limit === undefined || !Number.isInteger(limit) || limit < 1 || limit > max) {
      throw refuseRequest(`read class ${hexByte(klass)} asks for ${limitName(klass)} ${String(limit ?? 0)} and it must be 1 to ${max}`);
    }
  } else if (klass !== AGGREGATE && read.limit !== undefined) {
    throw refuseRequest(`read class ${hexByte(klass)} takes no count or limit; drop ${read.limit}`);
  }
  if (klass !== STORE_LIST && klass !== AGGREGATE && read.after !== undefined && read.after.length !== 0) {
    throw refuseRequest(`read class ${hexByte(klass)} takes no cursor; only a store list and an aggregate page do`);
  }
  checkAggregate(read);
  if (klass === AGGREGATE) checkAggregatePage(read);
  if (read.after !== undefined && read.after.length > MAX_AFTER) throw refuseRequest(`the store list cursor is ${read.after.length} bytes and at most ${MAX_AFTER} are taken`);
  if (!carriesOptions && !isEmptyReadOptions(read.options)) {
    throw refuseRequest(`read class ${hexByte(klass)} takes no options; drop local and expand (only get 0x81, store list 0x83 and get_fields 0x89 carry them)`);
  }
  if (read.options !== undefined) checkReadOptions(read.options);
}

/** [class][header:40][form][options trailer] of one read: the body a get-many carries per key. */
export function encodeRingRead(read: RingRead): Uint8Array {
  checkRead(read);
  const parts: Uint8Array[] = [Uint8Array.of(read.class), encodeHeader(read), read.encodedId];
  if (read.class === GET_FIELDS) {
    parts.push(Uint8Array.of((read.fieldNames as string[]).length));
    for (const name of read.fieldNames as string[]) {
      const bytes = TEXT.encode(name);
      parts.push(Uint8Array.of(bytes.length), bytes);
    }
  } else if (read.class !== GET) {
    parts.push(u16(read.fieldId as number));
    if (read.class === LEASE_GET) {
      parts.push(read.lease as Uint8Array);
    } else if (read.class === STORE_GET) {
      const key = TEXT.encode(read.key as string);
      parts.push(u16(key.length), key);
    } else if (read.class === PEEK) {
      parts.push(u16(read.limit as number));
    } else if (read.class === STORE_LIST) {
      const after = read.after ?? new Uint8Array(0);
      parts.push(u16(read.limit as number), u16(after.length), after);
    } else if (read.class === AGGREGATE) {
      const aggregate = read.aggregate as RingAggregateRead;
      const field = TEXT.encode(aggregate.field);
      const by = TEXT.encode(aggregate.by);
      const after = read.after ?? new Uint8Array(0);
      parts.push(Uint8Array.of(aggregate.kind, field.length), field, Uint8Array.of(by.length), by, u16(read.limit ?? 0), u16(after.length), after);
    }
  }
  parts.push(encodeRingReadOptions(read.options));
  return concat(parts);
}

/**
 * The RING_KEYED payload of a request: the prologue, then the class byte, the 40-byte header and the
 * form of the class. It refuses what decodeRingKeyed would not accept, before any byte is sent.
 */
export function encodeRingKeyed(request: RingKeyedRequest): Uint8Array {
  if (request.write !== undefined && request.read !== undefined) {
    throw refuseRequest(`a request is a read or a write, not both: read is set and the write class is ${hexByte(request.write.class)}`);
  }
  const body = request.write !== undefined ? encodeRingWrite(request.write) : request.read !== undefined ? encodeRingRead(request.read) : undefined;
  if (body === undefined) throw refuseRequest('a request names a write or a read and this one names neither');
  if (PROLOGUE_LEN + body.length > MAX_FRAME) throw refuseRequest(`a keyed request would be ${PROLOGUE_LEN + body.length} bytes and a frame holds at most ${MAX_FRAME}`);
  return concat([encodePrologue(request.prologue), body]);
}

/** One RING_BATCH payload: the client prologue once, a count byte and 1 to 255 write operations. */
export interface RingBatchRequest {
  prologue: Prologue;
  ops: RingWrite[];
}

/**
 * The RING_BATCH payload of `request`: the prologue, a count byte, then each write as the class byte, the
 * 40-byte header and the class form a keyed write carries. It refuses the batch the wire would refuse (no
 * operation, more than 255, a class that is not a write, a frame over the limit) before any byte is sent.
 */
export function encodeRingBatch(request: RingBatchRequest): Uint8Array {
  if (request.ops.length === 0) {
    throw refuseRequest('a batch carries at least one operation and this one has none. Nothing was sent; queue one to 255 write operations, or send a read on its own');
  }
  if (request.ops.length > LIMIT.MaxBatchOps) {
    throw refuseRequest(`a batch carries at most ${LIMIT.MaxBatchOps} operations and this one has ${request.ops.length}. Send it as several frames`);
  }
  const parts: Uint8Array[] = [encodePrologue(request.prologue), Uint8Array.of(request.ops.length)];
  let size = PROLOGUE_LEN + 1;
  request.ops.forEach((op, index) => {
    let body: Uint8Array;
    try {
      body = encodeRingWrite(op);
    } catch (error) {
      throw refuseRequest(`operation ${index} of the batch: ${error instanceof Error ? error.message : String(error)}`);
    }
    parts.push(body);
    size += body.length;
    if (size > MAX_FRAME) throw refuseRequest(`the batch is over ${MAX_FRAME} bytes at operation ${index} and a frame holds at most that. Send it as several smaller batches`);
  });
  return concat(parts);
}

// ---- reading ----------------------------------------------------------------------------------------

class Cursor {
  private at: number;
  private readonly view: DataView;
  constructor(readonly bytes: Uint8Array, start: number) {
    this.at = start;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.length - this.at;
  }

  take(count: number, what: string): Uint8Array {
    if (count > this.remaining) throw refuseBytes(`operation body is truncated: ${what} needs ${count} bytes, ${this.remaining} remain`);
    const taken = this.bytes.subarray(this.at, this.at + count);
    this.at += count;
    return taken;
  }

  byte(what: string): number {
    return this.take(1, what)[0] as number;
  }

  u16(what: string): number {
    this.take(2, what);
    return this.view.getUint16(this.at - 2);
  }

  u32(what: string): number {
    this.take(4, what);
    return this.view.getUint32(this.at - 4);
  }

  /** [length:4 BE][bytes], copied; an empty one is no bytes. */
  lengthPrefixed(what: string): Uint8Array {
    const length = this.u32(`${what} length`);
    return Uint8Array.from(this.take(length, what));
  }

  /** What follows, unread. */
  rest(): Uint8Array {
    return this.bytes.subarray(this.at);
  }

  skip(count: number): void {
    this.at += count;
  }
}

function decodeTarget(cursor: Cursor): RingKeyedTarget {
  const header = cursor.take(HEADER_LEN, 'payload header');
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const declVersion = view.getBigUint64(8);
  const schemaSeen = view.getBigUint64(16);
  if (declVersion > INT64_MAX || schemaSeen > INT64_MAX) throw refuseBytes('the header carries a version above the int64 range');
  if (header.subarray(24, 40).some((byte) => byte !== 0)) throw refuseBytes('a client request carries prevEnd; only the ordering node sets it. Send 0:0');
  const width = encodedComponentWidth(cursor.rest());
  const encodedId = Uint8Array.from(cursor.take(width, 'document id encoding'));
  return { bucketId: view.getBigUint64(0), declVersion, schemaSeen, encodedId };
}

function decodeWrite(klass: number, cursor: Cursor): RingWrite {
  if (!WRITTEN_WRITES.includes(klass)) asWireRefusal(() => { throw notWrittenYet(klass); });
  const write: RingWrite = { class: klass, ...decodeTarget(cursor) };
  switch (klass) {
    case INSERT:
    case UPSERT: {
      write.idValue = cursor.lengthPrefixed('id value');
      const count = cursor.u16('field count');
      if (count * 6 > cursor.remaining) throw refuseBytes(`field count ${count} cannot fit in the ${cursor.remaining} bytes that remain`);
      write.fields = [];
      for (let index = 0; index < count; index += 1) {
        const fieldId = cursor.u16('field id');
        write.fields.push({ fieldId, value: cursor.lengthPrefixed('field value') });
      }
      break;
    }
    case UPDATE: {
      const count = cursor.u16('operation count');
      if (count * 7 > cursor.remaining) throw refuseBytes(`operation count ${count} cannot fit in the ${cursor.remaining} bytes that remain`);
      write.fields = [];
      for (let index = 0; index < count; index += 1) {
        const updateOp = cursor.byte('update code');
        const fieldId = cursor.u16('field id');
        write.fields.push({ fieldId, updateOp, value: cursor.lengthPrefixed('field value') });
      }
      decodeTrailer(cursor, write);
      break;
    }
    case DELETE:
      decodeTrailer(cursor, write);
      break;
    case CLAIM:
    case ACK:
    case RELEASE:
    case EXTEND:
      decodeLease(klass, cursor, write);
      break;
    default: {
      const fieldId = cursor.u16('field id');
      const verb = cursor.byte('verb');
      write.fields = [{ fieldId, verb, value: cursor.lengthPrefixed('verb argument') }];
    }
  }
  if (cursor.remaining !== 0) throw refuseBytes(`operation body has ${cursor.remaining} bytes after its last field`);
  asWireRefusal(() => checkWrite(write));
  return write;
}

/** The form of a claim, an ack, a release and an extend; the owner's clock and a claim's nonce must be the zeros a client sends. */
function decodeLease(klass: number, cursor: Cursor, write: RingWrite): void {
  write.fields = [{ fieldId: cursor.u16('field id') }];
  if (klass === CLAIM) write.count = cursor.u16('count');
  else write.lease = Uint8Array.from(cursor.take(LEASE_LEN, 'lease id'));
  const now = cursor.take(8, 'clock');
  const nonce = klass === CLAIM ? cursor.take(LEASE_LEN, 'nonce') : new Uint8Array(0);
  if (now.some((byte) => byte !== 0) || nonce.some((byte) => byte !== 0)) {
    throw refuseBytes('a client request carries the owner\'s clock or nonce; only the owner stamps them. Send zeros');
  }
  if (klass === EXTEND) {
    const until = new DataView(cursor.take(8, 'until').slice().buffer).getBigUint64(0);
    write.until = until <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(until) : until;
  }
}

/** The trailer byte that ends an update and a delete, and the guard it announces. */
function decodeTrailer(cursor: Cursor, write: RingWrite): void {
  const trailer = cursor.byte('trailer');
  const known = TRAILER.guard_bit | TRAILER.return_mask;
  if (trailer & ~known) throw refuseBytes(`operation trailer ${hexByte(trailer)} sets a bit this driver does not know; the body is from a newer build, so it is refused rather than read as today's`);
  const mode = (trailer & TRAILER.return_mask) >> TRAILER.return_shift;
  if (mode !== 0) write.returnMode = mode;
  if ((trailer & TRAILER.guard_bit) === 0) return;
  const count = cursor.byte('guard count');
  if (count === 0 || count > MAX_GUARD) throw refuseBytes(`guard has ${count} terms, want 1 to ${MAX_GUARD}`);
  write.guard = [];
  for (let index = 0; index < count; index += 1) {
    const fieldId = cursor.u16('guard field id');
    write.guard.push({ fieldId, value: cursor.lengthPrefixed('guard value') });
  }
}

function decodeNames(cursor: Cursor): string[] {
  if (cursor.remaining < 1) throw refuseBytes(`a get_fields needs a 1-byte count of the names in fields after the document id and no bytes remain. Send 1 to ${LIMIT.MaxFields} field names`);
  const count = cursor.byte('field name count');
  const names: string[] = [];
  while (names.length < count) {
    if (cursor.remaining < 1) throw refuseBytes(`a get_fields says ${count} names in fields and the bytes end after ${names.length}. Send each name as a 1-byte length and the name`);
    const length = cursor.byte('field name length');
    if (length > cursor.remaining) throw refuseBytes(`a name in fields claims ${length} bytes and ${cursor.remaining} remain`);
    try {
      names.push(STRICT_TEXT.decode(cursor.take(length, 'field name')));
    } catch {
      throw refuseBytes('a name in fields is not valid UTF-8. Send field names as text');
    }
  }
  return names;
}

/** The aggregate form after the field id: the kind, a 1-byte-length field path, a 1-byte-length by path, the limit and the cursor. */
function decodeAggregate(cursor: Cursor, read: RingRead): RingAggregateRead {
  if (cursor.remaining < 2) throw refuseBytes(`an aggregate read needs a 1-byte kind and a 1-byte field length and ${cursor.remaining} bytes remain`);
  const kind = cursor.byte('aggregate kind');
  const field = oneByteText(cursor, 'aggregate field');
  const by = oneByteText(cursor, 'aggregate by');
  if (cursor.remaining < 4) throw refuseBytes(`an aggregate read needs a 2-byte limit and a 2-byte cursor length and ${cursor.remaining} bytes remain`);
  read.limit = cursor.u16('limit');
  const length = cursor.u16('cursor length');
  if (length > cursor.remaining) throw refuseBytes(`the aggregate cursor claims ${length} bytes and ${cursor.remaining} remain`);
  if (length > 0) read.after = Uint8Array.from(cursor.take(length, 'cursor'));
  return { kind, field, by };
}

/** A path written as a 1-byte length and its text. */
function oneByteText(cursor: Cursor, what: string): string {
  const length = cursor.byte(`${what} length`);
  if (length > cursor.remaining) throw refuseBytes(`the ${what} claims ${length} bytes and ${cursor.remaining} remain`);
  try {
    return STRICT_TEXT.decode(cursor.take(length, what));
  } catch {
    throw refuseBytes(`the ${what} is not valid UTF-8. Send an element path as text`);
  }
}

function decodeRead(klass: number, cursor: Cursor): RingRead {
  if (!WRITTEN_READS.includes(klass)) asWireRefusal(() => { throw notWrittenYet(klass); });
  const read: RingRead = { class: klass, ...decodeTarget(cursor) };
  if (klass === GET_FIELDS) read.fieldNames = decodeNames(cursor);
  if (klass !== GET && klass !== GET_FIELDS) {
    if (cursor.remaining < 2) throw refuseBytes(`read class ${hexByte(klass)} needs a 2-byte field id and ${cursor.remaining} bytes remain`);
    read.fieldId = cursor.u16('field id');
  }
  if (klass === LEASE_GET) {
    if (cursor.remaining < LEASE_LEN) throw refuseBytes(`a lease_get needs the 16-byte lease id a claim returned after the field id and ${cursor.remaining} bytes remain. Send the lease of the claim's result`);
    read.lease = Uint8Array.from(cursor.take(LEASE_LEN, 'lease id'));
  }
  if (klass === STORE_GET) {
    if (cursor.remaining < 2) throw refuseBytes(`a store_get needs a 2-byte key length after the field id and ${cursor.remaining} bytes remain`);
    const length = cursor.u16('key length');
    if (length > cursor.remaining) throw refuseBytes(`the store_get key claims ${length} bytes and ${cursor.remaining} remain`);
    try {
      read.key = STRICT_TEXT.decode(cursor.take(length, 'key'));
    } catch {
      throw refuseBytes('the store_get key is not valid UTF-8');
    }
  }
  if (klass === PEEK || klass === STORE_LIST) {
    if (cursor.remaining < 2) throw refuseBytes(`read class ${hexByte(klass)} needs a 2-byte ${limitName(klass)} and ${cursor.remaining} bytes remain`);
    read.limit = cursor.u16('limit');
  }
  if (klass === STORE_LIST) {
    if (cursor.remaining < 2) throw refuseBytes(`a store list needs a 2-byte cursor length and ${cursor.remaining} bytes remain`);
    const length = cursor.u16('cursor length');
    if (length > cursor.remaining) throw refuseBytes(`the store list cursor claims ${length} bytes and ${cursor.remaining} remain`);
    if (length > 0) read.after = Uint8Array.from(cursor.take(length, 'cursor'));
  }
  if (klass === AGGREGATE) read.aggregate = decodeAggregate(cursor, read);
  if (klass === GET || klass === STORE_LIST || klass === GET_FIELDS) {
    const { options, used } = decodeRingReadOptions(cursor.rest());
    cursor.skip(used);
    if (used > 0) read.options = options;
  }
  if (cursor.remaining !== 0) throw refuseBytes(`read class ${hexByte(klass)} has ${cursor.remaining} bytes after its last field`);
  asWireRefusal(() => checkRead(read));
  return read;
}

/**
 * Reads a RING_KEYED payload written by encodeRingKeyed. Every length is checked against the bytes
 * left before anything is taken, bytes after the last member are refused, and what it accepts writes
 * back to the same bytes.
 */
export function decodeRingKeyed(payload: Uint8Array): RingKeyedRequest {
  if (payload.length > MAX_FRAME) throw refuseBytes(`a keyed request is ${payload.length} bytes and a frame holds at most ${MAX_FRAME}`);
  if (payload.length < PROLOGUE_LEN) throw refuseBytes(`a keyed request starts with a ${PROLOGUE_LEN}-byte client prologue and this one is ${payload.length} bytes`);
  const prologue = decodePrologue(payload);
  const request: RingKeyedRequest = { prologue: { epoch: prologue.epoch, stateSeq: prologue.stateSeq, deadlineMs: prologue.deadlineMs } };
  if (payload.length === PROLOGUE_LEN) throw refuseBytes('a keyed request has a prologue and no class byte');
  const klass = payload[PROLOGUE_LEN] as number;
  const cursor = new Cursor(payload, PROLOGUE_LEN + 1);
  if (!isKnownClass(klass)) asWireRefusal(() => { throw classRefusal(klass); });
  if (klass >= GET) request.read = decodeRead(klass, cursor);
  else request.write = decodeWrite(klass, cursor);
  return request;
}

/**
 * Reads one read body: [class][header:40][form][options trailer], the unit a get-many carries per key,
 * with nothing after it. What it accepts writes back to the same bytes through encodeRingRead.
 */
export function decodeRingRead(body: Uint8Array): RingRead {
  if (body.length === 0) throw refuseBytes('a read body is empty: it starts with its class byte');
  const klass = body[0] as number;
  if (klass < GET || !isKnownClass(klass)) asWireRefusal(() => { throw classRefusal(klass); });
  return decodeRead(klass, new Cursor(body, 1));
}
