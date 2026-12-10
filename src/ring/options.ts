// SPDX-License-Identifier: Apache-2.0
//
// The read options trailer: what a get, a store list and a get_fields carry after their class form.
// It is a 2-byte big-endian length and one canonical BSON document of `local` and `expand`, the last
// two members of a list request in the same order. A read that asks for neither carries no trailer at
// all; an empty one has no encoding.

import { LIMIT } from './constants.js';
import { checkBucketName, checkFieldNames, documentProblem, readCanonical, writeCanonical } from './canonical.js';
import { asWireRefusal, refuseBytes, refuseRequest } from './refusal.js';

const MAX_TRAILER = LIMIT.MaxOptionsTrailer;
const MAX_EXPAND = LIMIT.MaxExpandFields;
const MAX_NAME = LIMIT.MaxName;
/** The nesting a where filter may have: the same bound a list request's filter has. */
const FILTER_DEPTH = 4;
const BYTE = 256;

/**
 * One expansion of a read: which scalar field holds the id of another bucket's document, and what to
 * read there. On a store list `field` is left out, because the element keys are the ids. `database`
 * and `bucket` name the far bucket and are both left out when the declaration names the reference.
 */
export interface RingExpandSpec {
  field?: string;
  database?: string;
  bucket?: string;
  /** The far document's scalar fields to return; left out for every scalar. */
  fields?: string[];
  /** One BSON document of equalities on the far document's declared scalars. */
  where?: Uint8Array;
}

/** What a read carries besides its class form: `local` asks the owner to answer from its own copy. */
export interface RingReadOptions {
  local?: boolean;
  expand?: RingExpandSpec[];
}

/** Whether `options` names nothing, which is a request with no trailer. */
export function isEmptyReadOptions(options: RingReadOptions | undefined): boolean {
  return options === undefined || (options.local !== true && (options.expand === undefined || options.expand.length === 0));
}

function checkExpandSpec(index: number, spec: RingExpandSpec): void {
  const database = spec.database ?? '';
  const bucket = spec.bucket ?? '';
  if (database !== '' && bucket === '') {
    throw refuseRequest(`expand[${index}] names database ${JSON.stringify(database)} and no bucket. Name the bucket with it, or leave both empty and expand the field the declaration names as a reference`);
  }
  if (bucket !== '' && database !== '') checkBucketName(database, bucket);
  else if (new TextEncoder().encode(bucket).length > MAX_NAME) {
    throw refuseRequest(`expand[${index}] names a bucket of ${new TextEncoder().encode(bucket).length} bytes and a bucket name is at most ${MAX_NAME}`);
  }
  if (spec.field !== undefined && spec.field !== '') checkFieldNames(`expand[${index}].field`, [spec.field]);
  if (spec.fields !== undefined) {
    if (spec.fields.length === 0) {
      throw refuseRequest(`expand[${index}].fields is empty, and an empty list has no encoding: it would arrive as every scalar field. Leave fields out for every field, or name the ones you want`);
    }
    checkFieldNames(`expand[${index}].fields`, spec.fields);
  }
  if (spec.where !== undefined && spec.where.length > 0) {
    const problem = documentProblem(spec.where, FILTER_DEPTH);
    if (problem !== undefined) throw refuseRequest(`the filter is not a valid BSON document: ${problem}. Send one document of equality matches such as {City: "Oslo"}`);
  }
}

/** Holds options to what a trailer can carry: at most 8 expansions, a database only with its bucket, a where that is one document. */
export function checkReadOptions(options: RingReadOptions): void {
  const expand = options.expand ?? [];
  if (expand.length > MAX_EXPAND) {
    throw refuseRequest(`expand names ${expand.length} fields and a call takes at most ${MAX_EXPAND}. Run the read with fewer fields in expand, or run it twice`);
  }
  expand.forEach((spec, index) => checkExpandSpec(index, spec));
}

function documentOfOptions(options: RingReadOptions): Record<string, unknown> {
  const document: Record<string, unknown> = {};
  if (options.local === true) document['local'] = true;
  else if (options.local !== undefined && options.local !== false) throw refuseRequest('"local" is true or false');
  if (options.expand !== undefined && options.expand.length > 0) {
    document['expand'] = options.expand.map((spec) => ({ ...spec }));
  }
  return document;
}

/**
 * The trailer [length:2 BE][BSON document] for `options`, or no bytes when they name nothing. It
 * refuses more than 8 expansions, a database with no bucket and a trailer over 4096 bytes.
 */
export function encodeRingReadOptions(options: RingReadOptions | undefined): Uint8Array {
  if (options === undefined || isEmptyReadOptions(options)) return new Uint8Array(0);
  checkReadOptions(options);
  const document = writeCanonical('ringOptionsDoc', documentOfOptions(options));
  if (2 + document.length > MAX_TRAILER) {
    throw refuseRequest(`the read options trailer is ${2 + document.length} bytes and at most ${MAX_TRAILER} are taken. Drop local and expand, or ask for fewer fields`);
  }
  const out = new Uint8Array(2 + document.length);
  out[0] = Math.floor(document.length / BYTE);
  out[1] = document.length % BYTE;
  out.set(document, 2);
  return out;
}

/**
 * Reads a trailer that starts `tail` and says how many bytes it used. It refuses a length that lies,
 * a document that is not the canonical layout of `local` and `expand`, and an empty set of options.
 */
export function decodeRingReadOptions(tail: Uint8Array): { options: RingReadOptions; used: number } {
  if (tail.length === 0) return { options: {}, used: 0 };
  if (tail.length < 2) {
    throw refuseBytes(`a read options trailer after the last field is a 2-byte length and a BSON document, and ${tail.length} bytes remain. Drop local and expand (the fields names of a get_fields end before it)`);
  }
  const size = (tail[0] as number) * BYTE + (tail[1] as number);
  if (2 + size > MAX_TRAILER) throw refuseBytes(`the read options trailer claims ${size} bytes and at most ${MAX_TRAILER - 2} are taken. Drop local and expand, or ask for fewer fields`);
  if (size > tail.length - 2) throw refuseBytes(`the read options trailer claims ${size} bytes and ${tail.length - 2} follow its length. Drop local and expand`);
  const raw = tail.subarray(2, 2 + size);
  const problem = documentProblem(raw, FILTER_DEPTH + 1);
  if (problem !== undefined) throw refuseBytes(`the read options trailer is not a valid BSON document: ${problem}. Send local and expand only`);
  const read = readCanonical('ringOptionsDoc', raw, 'request');
  const options: RingReadOptions = {};
  if (read['local'] === true) options.local = true;
  if (read['expand'] !== undefined) options.expand = read['expand'] as RingExpandSpec[];
  if (isEmptyReadOptions(options)) {
    throw refuseBytes('the read options trailer is present and names neither local nor expand; leave the trailer off, as an empty one has no encoding. Drop local and expand');
  }
  asWireRefusal(() => checkReadOptions(options));
  return { options, used: 2 + size };
}
