// SPDX-License-Identifier: Apache-2.0
//
// The differential check of unit 14: the seeded requests the Node encoders are held to, and the report
// that compares them with the bytes ringvec writes for the same request data. A request carries the
// ringvec input object and the Node encoder, so both sides are formed from one set of values and a
// difference is a codec difference, not a generator difference.
//
// Every encoder that has a ringvec form is here: the nine keyed writes, the seven keyed reads, list,
// count, get-many, and the three admin commands this driver writes. The topology request is not, because
// hoarddb-wire has no request codec for it and ringvec refuses it by name.

import { encodeCreateBucket, encodeCreateDatabase, type RingFieldDecl } from '../../src/ring/admin.js';
import { encodeRingCount, encodeRingList, type RingCountRequest, type RingListRequest } from '../../src/ring/canonical.js';
import { encodeDescribeBucket } from '../../src/ring/describe.js';
import { encodeRingGetMany } from '../../src/ring/get-many.js';
import { encodeRingKeyed } from '../../src/ring/keyed.js';
import { encodeStringId } from '../../src/ring/primitives.js';
import { keyedRequestOf, readOf } from './ring-keyed-rows.js';
import { hexToBytes } from './vectors.js';

/** One seeded request: the reference's input, the Node encoder's bytes, and which encoder formed them. */
export interface DifferentialRequest {
  /** The encoder that answers, for the report: `keyed write 0x02`, `list`, ... */
  label: string;
  /** The request as data, exactly the object `ringvec encode` reads. */
  json: Record<string, unknown>;
  /** The Node driver's payload for `json`. */
  encode(): Uint8Array;
}

/** One request whose two encodings differ. */
export interface EncodingMismatch {
  index: number;
  label: string;
  request: string;
  nodeHex: string;
  checkHex: string;
}

type Form = Record<string, unknown>;

/** mulberry32: a small seeded generator, so the 20,000 requests are the same on every run and on every machine. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function whole(next: () => number, low: number, high: number): number {
  return low + Math.floor(next() * (high - low + 1));
}

function pick<T>(next: () => number, items: readonly T[]): T {
  return items[whole(next, 0, items.length - 1)] as T;
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/** A name of 1 to `most` letters: a database, a bucket, a field or a document id. */
function name(next: () => number, most = 8): string {
  let text = '';
  for (let index = 0, length = whole(next, 1, most); index < length; index += 1) text += LETTERS[whole(next, 0, LETTERS.length - 1)];
  return text;
}

function bytes(next: () => number, low: number, high = low): Uint8Array {
  const out = new Uint8Array(whole(next, Math.min(low, high), Math.max(low, high)));
  for (let index = 0; index < out.length; index += 1) out[index] = whole(next, 0, 255);
  return out;
}

const hex = (value: Uint8Array): string => Buffer.from(value).toString('hex');

/** A typed value of the wire: its type byte and the BSON bytes of the value. */
function typedValue(next: () => number): Uint8Array {
  const out = new DataView(new ArrayBuffer(16));
  switch (whole(next, 0, 3)) {
    case 0: {
      const text = new TextEncoder().encode(name(next));
      const value = new Uint8Array(1 + 4 + text.length + 1);
      value[0] = 0x02;
      out.setInt32(0, text.length + 1, true);
      value.set(new Uint8Array(out.buffer, 0, 4), 1);
      value.set(text, 5);
      return value;
    }
    case 1: {
      const value = new Uint8Array(5);
      value[0] = 0x10;
      out.setInt32(0, whole(next, -1000, 1000), true);
      value.set(new Uint8Array(out.buffer, 0, 4), 1);
      return value;
    }
    case 2: {
      const value = new Uint8Array(9);
      value[0] = 0x12;
      out.setBigInt64(0, BigInt(whole(next, -1e12, 1e12)), true);
      value.set(new Uint8Array(out.buffer, 0, 8), 1);
      return value;
    }
    default: {
      const value = new Uint8Array(9);
      value[0] = 0x01;
      out.setFloat64(0, whole(next, -1e6, 1e6) / 7, true);
      value.set(new Uint8Array(out.buffer, 0, 8), 1);
      return value;
    }
  }
}

/** Distinct field names: the wire refuses a list that names one field twice. */
function fieldNames(next: () => number): string[] {
  const used = new Set<string>();
  return Array.from({ length: whole(next, 1, 3) }, () => {
    let text = `f${whole(next, 1, 40)}`;
    while (used.has(text)) text = `f${whole(next, 1, 40)}`;
    used.add(text);
    return text;
  });
}

const PUSH_ARG = hexToBytes('0e00000002760002000000780000'); // {v: "x"}
const PUT_ARG = hexToBytes('17000000026b0002000000610002760002000000620000'); // {k: "a", v: "b"}
const STORE_FIELDS = ['fifoStore', 'lifoStore', 'hashStore', 'btreeStore', 'heapStore', 'blobStore'] as const;
const SCALAR_FIELDS = ['string', 'int', 'double', 'bool', 'datetime', 'binary'] as const;

function withPrologue(next: () => number): Form {
  return { epoch: whole(next, 0, 1 << 20), state_seq: whole(next, 0, 1 << 20), deadline_ms: whole(next, 0, 60_000) };
}

/** The header every keyed request names: the bucket it was formed against and the document it is for. */
function keyedHeader(next: () => number): Form {
  return { bucket_id: whole(next, 1, 2 ** 40), decl_version: whole(next, 0, 2 ** 31), schema_seen: whole(next, 0, 2 ** 31), id_hex: hex(encodeStringId(name(next))) };
}

/** The fields of an insert or an upsert: an id, a typed value, no update code. */
function insertFields(next: () => number): Form[] {
  const used = new Set<number>();
  return Array.from({ length: whole(next, 0, 4) }, () => {
    let id = whole(next, 1, 300);
    while (used.has(id)) id = whole(next, 1, 300);
    used.add(id);
    return { id, value_hex: hex(typedValue(next)) };
  });
}

/** The fields of an update: a code 1 to 9, and the two-byte field id a rename moves to. */
function updateFields(next: () => number): Form[] {
  const used = new Set<number>();
  return Array.from({ length: whole(next, 0, 4) }, () => {
    let id = whole(next, 1, 300);
    while (used.has(id)) id = whole(next, 1, 300);
    used.add(id);
    const op = whole(next, 1, 9);
    const value = op === 9 ? new Uint8Array([0, whole(next, 1, 40)]) : whole(next, 0, 3) === 0 ? new Uint8Array(0) : typedValue(next);
    return { id, op, value_hex: hex(value) };
  });
}

/** A guard of ascending field ids and a return mode, which only an update or a delete carries. */
function guardAndReturn(next: () => number, form: Form, klass: number): void {
  if (whole(next, 0, 2) === 0) return;
  const terms = Array.from({ length: whole(next, 1, 4) }, (_, index) => ({ id: index + 2, value_hex: hex(typedValue(next)) }));
  form['guard'] = terms;
  form['return'] = klass === 4 ? pick(next, [0, 2]) : whole(next, 0, 2);
}

function keyedWrite(next: () => number): DifferentialRequest {
  const klass = pick(next, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const form: Form = { class: klass, ...keyedHeader(next) };
  if (klass === 1 || klass === 3) {
    form['id_value_hex'] = hex(typedValue(next));
    form['fields'] = insertFields(next);
  } else if (klass === 2) {
    form['fields'] = updateFields(next);
    guardAndReturn(next, form, klass);
  } else if (klass === 4) {
    guardAndReturn(next, form, klass);
  } else if (klass === 5) {
    const verb = whole(next, 1, 7);
    form['fields'] = [{ id: whole(next, 1, 300), verb, value_hex: verb === 2 ? hex(new Uint8Array(0)) : hex(verb === 4 ? PUT_ARG : PUSH_ARG) }];
  } else if (klass === 6) {
    form['fields'] = [{ id: whole(next, 1, 300) }];
    form['count'] = whole(next, 1, 65_535);
  } else if (klass === 7 || klass === 8) {
    form['fields'] = [{ id: whole(next, 1, 300) }];
    form['lease_hex'] = hex(nonZeroLease(next));
  } else {
    form['fields'] = [{ id: whole(next, 1, 300) }];
    form['lease_hex'] = hex(nonZeroLease(next));
    form['until'] = whole(next, 1, 2 ** 40);
  }
  const json = { opcode: 220, prologue: withPrologue(next), write: form };
  const request = keyedRequestOf(json);
  return { label: `keyed write 0x0${klass}`, json, encode: () => encodeRingKeyed(request) };
}

function nonZeroLease(next: () => number): Uint8Array {
  const lease = bytes(next, 16, 16);
  const out = new Uint8Array(16);
  out.set(lease);
  if (out.every((byte) => byte === 0)) out[0] = 1;
  return out;
}

/** A read options trailer: local, and up to two expansions (a get, a store list and a get_fields carry one). */
function readOptions(next: () => number, klass: number): Form | undefined {
  if (whole(next, 0, 2) === 0) return undefined;
  const options: Form = {};
  if (whole(next, 0, 1) === 1) options['local'] = true;
  if (whole(next, 0, 1) === 1) {
    options['expand'] = Array.from({ length: whole(next, 1, 2) }, () => {
      const spec: Form = {};
      // A store list expands the field declaration, never a scalar of the element, so it names no field.
      if (klass !== 0x83 && whole(next, 0, 1) === 1) spec['field'] = name(next);
      if (whole(next, 0, 2) === 0) {
        spec['database'] = name(next);
        spec['bucket'] = name(next);
      }
      if (whole(next, 0, 1) === 1) spec['fields'] = Array.from({ length: whole(next, 1, 3) }, () => name(next));
      return spec;
    });
  }
  return options;
}

function keyedRead(next: () => number): DifferentialRequest {
  const klass = pick(next, [0x81, 0x82, 0x83, 0x84, 0x87, 0x88, 0x89]);
  const form: Form = { class: klass, ...keyedHeader(next) };
  if (klass === 0x81 || klass === 0x89) {
    const options = readOptions(next, klass);
    if (options !== undefined) form['options'] = options;
  }
  if (klass === 0x89) form['fields'] = fieldNames(next);
  if (klass === 0x82) {
    form['field_id'] = whole(next, 1, 300);
    form['limit'] = whole(next, 1, 100);
  }
  if (klass === 0x83) {
    form['field_id'] = whole(next, 1, 300);
    form['limit'] = whole(next, 1, 1000);
    if (whole(next, 0, 1) === 1) form['after_hex'] = hex(bytes(next, 1, 40));
    const options = readOptions(next, klass);
    if (options !== undefined) form['options'] = options;
  }
  if (klass === 0x84) form['field_id'] = whole(next, 1, 300);
  if (klass === 0x87) {
    form['field_id'] = whole(next, 1, 300);
    form['lease_hex'] = hex(nonZeroLease(next));
  }
  if (klass === 0x88) {
    form['field_id'] = whole(next, 1, 300);
    form['key'] = name(next, 32);
  }
  const json = { opcode: 220, prologue: withPrologue(next), read: form };
  const request = keyedRequestOf(json);
  return { label: `keyed read 0x${klass.toString(16)}`, json, encode: () => encodeRingKeyed(request) };
}

function listRequest(next: () => number): DifferentialRequest {
  const list: Form = { database: name(next), bucket: name(next) };
  if (whole(next, 0, 1) === 1) list['fields'] = fieldNames(next);
  if (whole(next, 0, 2) !== 0) list['limit'] = whole(next, -2, 2000);
  if (whole(next, 0, 3) === 0) list['cursor_hex'] = hex(bytes(next, 1, 40));
  if (whole(next, 0, 1) === 1) list['epoch'] = whole(next, 0, 2 ** 31);
  if (whole(next, 0, 2) === 0) list['local'] = true;
  const json = { opcode: 218, list };
  const request: RingListRequest = { database: list['database'] as string, bucket: list['bucket'] as string };
  if (list['fields'] !== undefined) request.fields = list['fields'] as string[];
  if (list['limit'] !== undefined) request.limit = list['limit'] as number;
  if (list['cursor_hex'] !== undefined) request.cursor = hexToBytes(list['cursor_hex'] as string);
  if (list['epoch'] !== undefined) request.epoch = list['epoch'] as number;
  if (list['local'] === true) request.local = true;
  return { label: 'list', json, encode: () => encodeRingList(request) };
}

function countRequest(next: () => number): DifferentialRequest {
  const count = { database: name(next), bucket: name(next) };
  const json = { opcode: 219, count };
  const request: RingCountRequest = { database: count.database, bucket: count.bucket };
  return { label: 'count', json, encode: () => encodeRingCount(request) };
}

function getManyRequest(next: () => number): DifferentialRequest {
  const reads = Array.from({ length: whole(next, 1, 6) }, () => {
    const klass = pick(next, [0x81, 0x89]);
    const form: Form = { class: klass, ...keyedHeader(next) };
    if (klass === 0x89) form['fields'] = fieldNames(next);
    if (whole(next, 0, 2) === 0) form['options'] = { local: true };
    return form;
  });
  const prologue = withPrologue(next);
  const json = { opcode: 225, prologue, reads };
  const request = {
    prologue: { epoch: prologue['epoch'] as number, stateSeq: prologue['state_seq'] as number, deadlineMs: prologue['deadline_ms'] as number },
    reads: reads.map((form) => readOf(form)),
  };
  return { label: 'get-many', json, encode: () => encodeRingGetMany(request) };
}

function adminRequest(next: () => number): DifferentialRequest {
  switch (whole(next, 0, 2)) {
    case 0: {
      const database = name(next);
      const rf = whole(next, 0, 2) === 0 ? undefined : whole(next, 1, 5);
      const json = { opcode: 221, admin: { cmd: 'create_database', name: database, ...(rf === undefined ? {} : { rf }) } };
      return { label: 'admin create_database', json, encode: () => encodeCreateDatabase(database, rf) };
    }
    case 1: {
      const database = name(next);
      const bucket = name(next);
      const fields = Array.from({ length: whole(next, 1, 6) }, (_, index) => ({
        name: `F${index}`,
        type: whole(next, 0, 1) === 0 ? pick(next, SCALAR_FIELDS) : pick(next, STORE_FIELDS),
      }));
      const json = { opcode: 221, admin: { cmd: 'create_bucket', database, name: bucket, fields } };
      const declared: RingFieldDecl[] = fields.map((field) => ({ name: field.name, type: field.type }));
      return { label: 'admin create_bucket', json, encode: () => encodeCreateBucket(database, bucket, declared) };
    }
    default: {
      const database = name(next);
      const bucket = name(next);
      const json = { opcode: 221, admin: { cmd: 'describe_bucket', database, bucket } };
      return { label: 'admin describe_bucket', json, encode: () => encodeDescribeBucket(database, bucket) };
    }
  }
}

/** The seeded requests of the report: `count` of them, the same `count` for one seed on every run. */
export function seededRequests(seed: number, count: number): DifferentialRequest[] {
  const next = random(seed);
  const builders = [keyedWrite, keyedRead, listRequest, countRequest, getManyRequest, adminRequest, adminRequest, adminRequest];
  return Array.from({ length: count }, (_, index) => (builders[index % builders.length] as (next: () => number) => DifferentialRequest)(next));
}

/** Every request whose Node encoding and ringvec encoding differ, in request order. */
export function encodingMismatches(requests: readonly DifferentialRequest[], nodeHexes: readonly string[], checkHexes: readonly string[]): EncodingMismatch[] {
  const mismatches: EncodingMismatch[] = [];
  requests.forEach((request, index) => {
    const nodeHex = nodeHexes[index];
    const checkHex = checkHexes[index];
    if (nodeHex === checkHex) return;
    mismatches.push({
      index,
      label: request.label,
      request: JSON.stringify(request.json),
      nodeHex: nodeHex ?? 'missing',
      checkHex: checkHex ?? 'missing',
    });
  });
  return mismatches;
}

/** The hex with the byte at `at` (the first by default) changed, so one byte of one encoding is wrong. */
export function flipOneByte(hex: string, at = 0): string {
  const flipped = hex.split('');
  const pair = flipped.slice(at * 2, at * 2 + 2).join('');
  if (!/^[0-9a-f]{2}$/.test(pair)) throw new Error(`no byte ${at} in an encoding of ${hex.length / 2} bytes`);
  flipped.splice(at * 2, 2, ...(pair === '00' ? ['f', 'f'] : ['0', '0']));
  return flipped.join('');
}
