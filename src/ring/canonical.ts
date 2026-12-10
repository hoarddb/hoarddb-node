// SPDX-License-Identifier: Apache-2.0
//
// Canonical documents: the BSON bodies of RING_LIST, RING_COUNT, the reply and the admin commands have
// exactly one byte layout, so the writer and the reader are driven by the member tables compiled in
// from ring-constants.json (name, order, BSON type, optional, written when empty, written at a present
// zero, what an array holds) and not by a general BSON encoder, which writes in insertion order and
// refuses nothing.
//
// Requests are written strictly: a member the table does not have, a value of the wrong width or type,
// and an optional member written at its zero are refused before any byte is sent. A reply is read
// strictly except for one thing: a top-level member the table does not know is skipped, so a server one
// version ahead can add an optional member. Order, width, a written default, a repeated member and
// trailing bytes are refused in both directions.

import { DOCUMENTS, LIMIT, VALUE_RULES, type DocumentSpec, type MemberSpec, type MemberType } from './constants.js';
import { isWellFormedText } from './primitives.js';
import { ProtocolError } from '../errors.js';
import { refuseBytes, refuseRequest } from './refusal.js';

/** How strictly a document is read: a request body is exact; a reply skips a member it does not know. */
export type Strictness = 'request' | 'reply';

const TEXT = new TextEncoder();
const STRICT_TEXT = new TextDecoder('utf-8', { fatal: true });

const BSON_TYPE: Record<Exclude<MemberType, 'any'>, number> = { double: 0x01, string: 0x02, document: 0x03, array: 0x04, binary: 0x05, bool: 0x08, int32: 0x10, int64: 0x12 };
const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

function documentSpec(name: string): DocumentSpec {
  const spec = DOCUMENTS[name];
  if (spec === undefined) throw new Error(`the ring constants hold no document named ${name}; run npm run gen:ring-constants`);
  return spec;
}

// ---- writing --------------------------------------------------------------------------------------

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function documentOf(elements: Uint8Array[]): Uint8Array {
  const body = concat(elements);
  const out = new Uint8Array(4 + body.length + 1);
  new DataView(out.buffer).setInt32(0, out.length, true);
  out.set(body, 4);
  return out;
}

function nameOf(name: string): Uint8Array {
  return concat([TEXT.encode(name), Uint8Array.of(0)]);
}

/** Whether `bytes` is one BSON document by its framing: the length it states, and its terminator. */
function isFramedDocument(bytes: Uint8Array): boolean {
  if (bytes.length < 5) return false;
  const stated = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(0, true);
  return stated === bytes.length && bytes[bytes.length - 1] === 0;
}

/** The value bytes of one member (or array element) of `type`, or the refusal naming `where`. */
function valueOf(type: MemberType, value: unknown, where: string, member: MemberSpec | undefined, arrayElement: boolean): Uint8Array {
  switch (type) {
    case 'string': {
      if (typeof value !== 'string' || !isWellFormedText(value)) throw refuseRequest(`${where} is a string and ${describe(value)} is not text that is valid UTF-8. Send a string`);
      const text = TEXT.encode(value);
      const out = new Uint8Array(4 + text.length + 1);
      new DataView(out.buffer).setInt32(0, text.length + 1, true);
      out.set(text, 4);
      return out;
    }
    case 'int32': {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < INT32_MIN || value > INT32_MAX) {
        throw refuseRequest(`${where} is an int32 and ${describe(value)} is not a whole number from ${INT32_MIN} to ${INT32_MAX}. The wire does not widen it`);
      }
      const out = new Uint8Array(4);
      new DataView(out.buffer).setInt32(0, value, true);
      return out;
    }
    case 'int64': {
      const whole = typeof value === 'bigint' ? value : typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : undefined;
      if (whole === undefined || whole < INT64_MIN || whole > INT64_MAX) throw refuseRequest(`${where} is an int64 and ${describe(value)} is not a whole number in range. Send a whole number, as a bigint past 2^53`);
      const out = new Uint8Array(8);
      new DataView(out.buffer).setBigInt64(0, whole, true);
      return out;
    }
    case 'double': {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw refuseRequest(`${where} is a double and ${describe(value)} is not a finite number`);
      const out = new Uint8Array(8);
      new DataView(out.buffer).setFloat64(0, value, true);
      return out;
    }
    case 'bool':
      if (typeof value !== 'boolean') throw refuseRequest(`${where} is a boolean and ${describe(value)} is not. Send true or false`);
      return Uint8Array.of(value ? 1 : 0);
    case 'binary': {
      if (!(value instanceof Uint8Array)) throw refuseRequest(`${where} is binary and ${describe(value)} is not a Uint8Array. Send the bytes`);
      const out = new Uint8Array(5 + value.length);
      new DataView(out.buffer).setInt32(0, value.length, true);
      out.set(value, 5);
      return out;
    }
    case 'document': {
      if (member?.element_document !== undefined && arrayElement) {
        if (typeof value !== 'object' || value === null || Array.isArray(value) || value instanceof Uint8Array) throw refuseRequest(`${where} is a document and ${describe(value)} is not an object`);
        return writeCanonical(member.element_document, value as Record<string, unknown>);
      }
      if (!(value instanceof Uint8Array) || !isFramedDocument(value)) throw refuseRequest(`${where} is a BSON document and ${describe(value)} is not one. Send the document's bytes`);
      return value;
    }
    case 'array': {
      if (!Array.isArray(value)) throw refuseRequest(`${where} is an array and ${describe(value)} is not. Send an array`);
      const element = member?.element;
      if (element === undefined) throw new Error(`the table of ${where} gives no element type`);
      const elements = value.map((entry, index) => {
        const at = `${where}[${index}]`;
        return concat([Uint8Array.of(typeByte(element)), nameOf(String(index)), valueOf(element, entry, at, member, true)]);
      });
      return documentOf(elements);
    }
    case 'any':
      throw refuseRequest(`${where} is a typed value, which this writer does not form. Use typedValue`);
  }
}

function typeByte(type: MemberType): number {
  if (type === 'any') throw new Error('an any member has no one type byte');
  return BSON_TYPE[type];
}

function describe(value: unknown): string {
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'string') return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}...` : value);
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return 'an array';
  if (value instanceof Uint8Array) return `${value.length} bytes`;
  return typeof value === 'object' ? 'an object' : typeof value;
}

/** Whether a value is its type's zero: the value an optional member leaves out. */
function isZero(type: MemberType, value: unknown): boolean {
  switch (type) {
    case 'string':
      return value === '';
    case 'int32':
    case 'int64':
    case 'double':
      return value === 0 || value === 0n;
    case 'bool':
      return value === false;
    case 'binary':
      return value instanceof Uint8Array && value.length === 0;
    case 'array':
      return Array.isArray(value) && value.length === 0;
    default:
      return false;
  }
}

/**
 * The canonical bytes of one document: members in table order, each its table's BSON type. A member
 * left undefined is absent; an optional member given its zero is refused (leave it out), except a
 * member the wire holds as a pointer, whose present zero is written. A required array is written
 * even when empty.
 */
export function writeCanonical(documentName: string, input: Record<string, unknown>): Uint8Array {
  const spec = documentSpec(documentName);
  const known = new Set(spec.members.map((member) => member.name));
  for (const key of Object.keys(input)) {
    if (!known.has(key) && input[key] !== undefined) {
      throw refuseRequest(`"${key}" is not a member of this request (${documentName} has ${spec.members.map((member) => member.name).join(', ')}). Remove it`);
    }
  }
  const elements: Uint8Array[] = [];
  for (const member of spec.members) {
    const value = input[member.name];
    const where = `"${member.name}"`;
    if (value === undefined) {
      if (member.optional === true) continue;
      if (member.type === 'array' && member.written_when_empty === true) {
        elements.push(concat([Uint8Array.of(0x04), nameOf(member.name), documentOf([])]));
        continue;
      }
      throw refuseRequest(`the member ${where} is required and was not given`);
    }
    if (member.optional === true && member.present_zero_written !== true && isZero(member.type, value)) {
      throw refuseRequest(`the member ${where} is optional and is absent, not written as ${describe(value)}. Leave it out`);
    }
    elements.push(concat([Uint8Array.of(typeByte(member.type)), nameOf(member.name), valueOf(member.type, value, where, member, false)]));
  }
  return documentOf(elements);
}

// ---- reading --------------------------------------------------------------------------------------

/** What a member of type `any` reads as: its BSON type byte and the bytes of its value. */
export interface TypedBytes {
  type: number;
  bytes: Uint8Array;
}

class Reader {
  readonly view: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
}

/** The bytes a value of this BSON type takes at `at`, or a refusal for a type this reader does not know. */
function widthOf(type: number, reader: Reader, at: number, where: string): number {
  const need = (width: number): number => {
    if (at + width > reader.bytes.length) throw refuseBytes(`${where} is cut off`);
    return width;
  };
  switch (type) {
    case 0x01:
    case 0x09:
    case 0x11:
    case 0x12:
      return need(8);
    case 0x02:
    case 0x0d:
    case 0x0e: {
      need(4);
      return need(4 + Math.max(0, reader.view.getInt32(at, true)));
    }
    case 0x03:
    case 0x04: {
      need(4);
      return need(Math.max(5, reader.view.getInt32(at, true)));
    }
    case 0x05: {
      need(4);
      return need(5 + Math.max(0, reader.view.getInt32(at, true)));
    }
    case 0x06:
    case 0x0a:
    case 0x7f:
    case 0xff:
      return 0;
    case 0x07:
      return need(12);
    case 0x08:
      return need(1);
    case 0x10:
      return need(4);
    case 0x13:
      return need(16);
    default:
      throw refuseBytes(`${where} has BSON type 0x${type.toString(16).padStart(2, '0')}, which this reader cannot step over`);
  }
}

function readCString(reader: Reader, at: number, where: string): { text: string; next: number } {
  let end = at;
  while (end < reader.bytes.length && reader.bytes[end] !== 0) end += 1;
  if (end >= reader.bytes.length) throw refuseBytes(`${where} has a member name with no end`);
  try {
    return { text: STRICT_TEXT.decode(reader.bytes.subarray(at, end)), next: end + 1 };
  } catch {
    throw refuseBytes(`${where} has a member name that is not valid UTF-8`);
  }
}

/** One value of the table's type, read from `at` for exactly `width` bytes. */
function readValue(member: MemberSpec, type: MemberType, reader: Reader, at: number, width: number, where: string, mode: Strictness, arrayElement: boolean): unknown {
  const raw = reader.bytes.subarray(at, at + width);
  switch (type) {
    case 'string': {
      const length = reader.view.getInt32(at, true);
      if (length < 1 || width !== 4 + length || raw[raw.length - 1] !== 0) throw refuseBytes(`${where} is not a well-formed string`);
      try {
        return STRICT_TEXT.decode(raw.subarray(4, raw.length - 1));
      } catch {
        throw refuseBytes(`${where} is not valid UTF-8`);
      }
    }
    case 'int32':
      return reader.view.getInt32(at, true);
    case 'int64': {
      const whole = reader.view.getBigInt64(at, true);
      return whole >= BigInt(Number.MIN_SAFE_INTEGER) && whole <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(whole) : whole;
    }
    case 'double':
      return reader.view.getFloat64(at, true);
    case 'bool': {
      const flag = raw[0];
      if (flag !== 0 && flag !== 1) throw refuseBytes(`${where} is a boolean written as 0x${(flag ?? 0).toString(16)}, not 0 or 1`);
      return flag === 1;
    }
    case 'binary': {
      if (raw[4] !== 0) throw refuseBytes(`${where} is binary of subtype ${raw[4]}, and the wire writes subtype 0`);
      return Uint8Array.from(raw.subarray(5));
    }
    case 'document': {
      if (member.element_document !== undefined && arrayElement) return readCanonical(member.element_document, Uint8Array.from(raw), mode);
      if (!isFramedDocument(raw)) throw refuseBytes(`${where} is not one BSON document`);
      return Uint8Array.from(raw);
    }
    case 'array': {
      if (!isFramedDocument(raw)) throw refuseBytes(`${where} is not one BSON array`);
      const element = member.element;
      if (element === undefined) throw new Error(`the table of ${where} gives no element type`);
      const inner = new Reader(raw);
      const values: unknown[] = [];
      let position = 4;
      while (position < raw.length - 1) {
        const expected = typeByte(element);
        if (raw[position] !== expected) throw refuseBytes(`${where}[${values.length}] has BSON type 0x${(raw[position] ?? 0).toString(16).padStart(2, '0')} and the table says ${element}`);
        const name = readCString(inner, position + 1, where);
        if (name.text !== String(values.length)) throw refuseBytes(`${where} has an element named "${name.text}" where "${values.length}" belongs`);
        const elementWidth = widthOf(expected, inner, name.next, `${where}[${values.length}]`);
        values.push(readValue(member, element, inner, name.next, elementWidth, `${where}[${values.length}]`, mode, true));
        position = name.next + elementWidth;
      }
      return values;
    }
    case 'any':
      // readCanonical keeps the type byte with an any member and never asks this function for one.
      throw new Error(`${where} is a typed value, which is read by readCanonical itself`);
  }
}

/** One top-level member of a BSON document: its type byte, name and where its value sits. */
export interface RawElement {
  type: number;
  name: string;
  start: number;
  width: number;
}

/**
 * The top-level members of one BSON document, in order, with no table: the framing is checked (the
 * length it states, its terminator) and every value is stepped over, so a caller can look at members
 * by name and position. `where` names the document in a refusal.
 */
export function elementsOf(bytes: Uint8Array, where: string): RawElement[] {
  if (bytes.length < 5) throw refuseBytes(`${where} is ${bytes.length} bytes and a document is at least 5`);
  const reader = new Reader(bytes);
  const stated = reader.view.getInt32(0, true);
  if (stated !== bytes.length) throw refuseBytes(`${where} states ${stated} bytes and ${bytes.length} arrived (cut short, or a byte after the document)`);
  if (bytes[bytes.length - 1] !== 0) throw refuseBytes(`${where} does not end in a zero byte`);
  const members: RawElement[] = [];
  let position = 4;
  while (position < bytes.length - 1) {
    const type = bytes[position] as number;
    const name = readCString(reader, position + 1, where);
    const width = widthOf(type, reader, name.next, `${where}.${name.text}`);
    if (name.next + width > bytes.length - 1) throw refuseBytes(`${where}.${name.text} runs past the end of the document`);
    members.push({ type, name: name.text, start: name.next, width });
    position = name.next + width;
  }
  return members;
}

/**
 * Why `bytes` is not one BSON document nested at most `maxDepth` deep (the document itself is depth 1),
 * or undefined when it is. It checks the structure only: lengths, terminators, names, and the types a
 * value can have.
 */
export function documentProblem(bytes: Uint8Array, maxDepth: number): string | undefined {
  try {
    return nestingProblem(bytes, maxDepth, 1);
  } catch (error) {
    if (error instanceof ProtocolError) return error.message;
    throw error;
  }
}

function nestingProblem(bytes: Uint8Array, maxDepth: number, depth: number): string | undefined {
  if (depth > maxDepth) return `the document nests deeper than ${maxDepth} levels`;
  for (const member of elementsOf(bytes, 'the document')) {
    if (member.type === 0x08 && bytes[member.start] !== 0 && bytes[member.start] !== 1) {
      return `a boolean's byte is neither 0 nor 1 (member "${member.name}")`;
    }
    if (member.type !== 0x03 && member.type !== 0x04) continue;
    const problem = nestingProblem(bytes.subarray(member.start, member.start + member.width), maxDepth, depth + 1);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/**
 * Why a valid document is not the one canonical byte layout of what it holds, or undefined when it is.
 * Writing a document back from what was read must give the same bytes, and the one place a valid
 * document can differ is an array, whose elements are named 0, 1, 2 in order. Nested documents and
 * arrays are held to the same rule. The caller has already checked the document with documentProblem.
 */
export function nonCanonicalProblem(bytes: Uint8Array): string | undefined {
  for (const member of elementsOf(bytes, 'the document')) {
    if (member.type !== 0x03 && member.type !== 0x04) continue;
    const inner = bytes.subarray(member.start, member.start + member.width);
    if (member.type === 0x04) {
      const named = elementsOf(inner, `array "${member.name}"`);
      const wrong = named.findIndex((entry, position) => entry.name !== String(position));
      if (wrong >= 0) return `array "${member.name}" has an element named "${(named[wrong] as RawElement).name}" where "${wrong}" belongs`;
    }
    const problem = nonCanonicalProblem(inner);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/**
 * Reads one canonical document against its table. A request is read exactly; a reply skips a top-level
 * member the table does not know. Either way a member out of order or repeated, one of the wrong
 * width or type, an optional member written at its zero, a required member missing, a short document
 * and a byte after it are refused with a ProtocolError.
 */
export function readCanonical(documentName: string, bytes: Uint8Array, mode: Strictness): Record<string, unknown> {
  const spec = documentSpec(documentName);
  const where = documentName;
  if (bytes.length < 5) throw refuseBytes(`${where} is ${bytes.length} bytes and a document is at least 5`);
  const reader = new Reader(bytes);
  const stated = reader.view.getInt32(0, true);
  if (stated !== bytes.length) throw refuseBytes(`${where} states ${stated} bytes and ${bytes.length} arrived (cut short, or a byte after the document)`);
  if (bytes[bytes.length - 1] !== 0) throw refuseBytes(`${where} does not end in a zero byte`);

  const out: Record<string, unknown> = {};
  let next = 0;
  let position = 4;
  const absent = (upTo: number): void => {
    for (let index = next; index < upTo; index += 1) {
      const skipped = spec.members[index] as MemberSpec;
      if (skipped.optional !== true) {
        throw refuseBytes(`${where} lacks the required member "${skipped.name}"`);
      }
    }
  };
  while (position < bytes.length - 1) {
    const type = bytes[position] as number;
    const name = readCString(reader, position + 1, where);
    const start = name.next;
    const index = spec.members.findIndex((member) => member.name === name.text);
    const width = widthOf(type, reader, start, `${where}.${name.text}`);
    if (start + width > bytes.length - 1) throw refuseBytes(`${where}.${name.text} runs past the end of the document`);
    if (index < 0) {
      if (mode === 'request') throw refuseBytes(`${where} has a member "${name.text}", which the table does not define. A request has one byte layout`);
      position = start + width;
      continue;
    }
    if (index < next) throw refuseBytes(`${where}.${name.text} is out of order or repeated: the layout is ${spec.members.map((member) => member.name).join(', ')}`);
    absent(index);
    const member = spec.members[index] as MemberSpec;
    const label = `${where}.${member.name}`;
    if (member.type !== 'any' && type !== BSON_TYPE[member.type]) {
      throw refuseBytes(`${label} has BSON type 0x${type.toString(16).padStart(2, '0')} and the table says ${member.type}: a widened or changed type is refused`);
    }
    const value = member.type === 'any' ? ({ type, bytes: Uint8Array.from(bytes.subarray(start, start + width)) } satisfies TypedBytes) : readValue(member, member.type, reader, start, width, label, mode, false);
    if (member.optional === true && member.present_zero_written !== true && isZero(member.type, value)) {
      throw refuseBytes(`${label} is optional and is absent, not written as ${describe(value)}`);
    }
    out[member.name] = value;
    next = index + 1;
    position = start + width;
  }
  absent(spec.members.length);
  return out;
}

// ---- RING_LIST and RING_COUNT -----------------------------------------------------------------------

/** One expansion of a list: which scalar field holds ids of another bucket, and what to read there. */
export interface RingExpand {
  field?: string;
  database?: string;
  bucket?: string;
  fields?: string[];
  where?: Uint8Array;
}

/** The RING_LIST request. Members left out are absent on the wire. */
export interface RingListRequest {
  database: string;
  bucket: string;
  /** One BSON document of equality matches. */
  filter?: Uint8Array;
  /** The scalar fields to return besides _id_, 1 to 64 names. */
  fields?: string[];
  /** The page size; 0 and a negative value are carried to the node, which answers for them. */
  limit?: number;
  cursor?: Uint8Array;
  epoch?: number | bigint;
  local?: boolean;
  expand?: RingExpand[];
}

/** The RING_COUNT request. */
export interface RingCountRequest {
  database: string;
  bucket: string;
  filter?: Uint8Array;
}

const MAX_NAME = LIMIT.MaxName;
const MAX_AFTER = LIMIT.MaxAfter;
const MAX_FIELDS = LIMIT.MaxFields;
const MAX_FIELD_NAME = VALUE_RULES.field_name_max_bytes;

/** The database name is judged before the bucket name, so a request with both wrong always names the database. */
export function checkBucketName(database: unknown, bucket: unknown): void {
  for (const [what, name] of [['database', database], ['bucket', bucket]] as const) {
    const bytes = typeof name === 'string' && isWellFormedText(name) ? TEXT.encode(name).length : -1;
    if (bytes < 1 || bytes > MAX_NAME) {
      throw refuseRequest(`the ${what} name is ${bytes < 0 ? 'not text' : `${bytes} bytes`} and must be 1 to ${MAX_NAME}. Send the name 'show ${what}s' lists`);
    }
  }
}

function checkFilter(filter: Uint8Array | undefined): void {
  if (filter === undefined) return;
  if (!(filter instanceof Uint8Array) || !isFramedDocument(filter)) {
    throw refuseRequest('the filter is not one valid BSON document. Send one document of equality matches such as {City: "Oslo"}');
  }
}

/** The names of a fields member: 1 to 64, each 1 to 255 bytes of text, none twice. */
export function checkFieldNames(member: string, names: unknown): void {
  if (!Array.isArray(names)) throw refuseRequest(`${member} is an array of field names and ${describe(names)} is not. Send an array such as ["Name"]`);
  if (names.length === 0) throw refuseRequest(`${member} is empty. Send at least one field name such as ["Name"], or leave ${member} out to get every field`);
  if (names.length > MAX_FIELDS) throw refuseRequest(`${member} has ${names.length} names and at most ${MAX_FIELDS} are taken. Send the names you need, or leave ${member} out to get every field`);
  const seen = new Set<string>();
  for (const name of names) {
    if (typeof name !== 'string') throw refuseRequest(`a name in ${member} is ${describe(name)} and a field name is text. Send names that 'describe bucket <name>' lists`);
    const bytes = isWellFormedText(name) ? TEXT.encode(name).length : -1;
    if (bytes < 0) throw refuseRequest(`a name in ${member} is not valid UTF-8. Send field names as text`);
    if (bytes < 1 || bytes > MAX_FIELD_NAME) throw refuseRequest(`a name in ${member} is ${bytes} bytes and a field name is 1 to ${MAX_FIELD_NAME}. Send names that 'describe bucket <name>' lists`);
    if (seen.has(name)) throw refuseRequest(`${member} names ${JSON.stringify(name)} twice. Send each field name once`);
    seen.add(name);
  }
}

/**
 * The RING_LIST body for a request. It refuses what the wire refuses: a name outside 1 to 1021 bytes,
 * a filter that is not one document, fields that are empty, repeated or too many, a cursor past 2059
 * bytes, a negative epoch. The options trailer's own rules (expand) are the keyed-read unit's.
 */
export function encodeRingList(request: RingListRequest): Uint8Array {
  checkBucketName(request.database, request.bucket);
  checkFilter(request.filter);
  if (request.fields !== undefined) checkFieldNames('fields', request.fields);
  if (request.cursor !== undefined && request.cursor instanceof Uint8Array && request.cursor.length > MAX_AFTER) {
    throw refuseRequest(`the list cursor is ${request.cursor.length} bytes and at most ${MAX_AFTER} are taken`);
  }
  if (request.epoch !== undefined && request.epoch < 0) throw refuseRequest(`epoch is ${String(request.epoch)} and an epoch counts from 0`);
  return writeCanonical('ringListDoc', { ...request });
}

/** The RING_COUNT body for a request. A count takes no limit: a limited count is a wrong number. */
export function encodeRingCount(request: RingCountRequest): Uint8Array {
  checkBucketName(request.database, request.bucket);
  checkFilter(request.filter);
  return writeCanonical('ringCountDoc', { ...request });
}
