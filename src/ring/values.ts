// SPDX-License-Identifier: Apache-2.0
//
// Value classes: the BSON type a declared type word writes for a JavaScript value, as one type byte
// followed by the bytes of the value (the form a keyed write carries for a field). The server stores
// the sender's width and no vector checks the choice, so the rule here is the design's table, pinned
// by the type byte each word writes:
//
//   int32  a whole number in int32 range, Int32; anything else is refused
//   int    a whole number or bigint in int64 range, Int32 when it fits and Int64 when it does not
//   double any finite number, Double always
//   number, any, and numbers inside object and array: a whole value is Int32 when it fits and Int64
//          when it does not, a fraction or asDouble(n) is Double, decimal(text) is Decimal128
//
// A whole number past 2^53 is never guessed at: it is refused, and a bigint is the way to write it.

import { decimal128Bytes } from '../codec/index.js';
import { isOpaque, isWireDouble, opaqueTypeByte, type OpaqueType } from '../codec/values.js';
import { TYPE_WORDS } from './constants.js';
import { isWellFormedText } from './primitives.js';
import { refuseRequest } from './refusal.js';

const TEXT = new TextEncoder();

/** The BSON type bytes this module writes. */
const T = { double: 0x01, string: 0x02, document: 0x03, array: 0x04, binary: 0x05, objectid: 0x07, bool: 0x08, datetime: 0x09, null: 0x0a, regex: 0x0b, int32: 0x10, timestamp: 0x11, int64: 0x12, decimal: 0x13 } as const;

/** The nesting the server reads (the root document is depth 1); the corpus's limits.max_depth. */
const MAX_DEPTH = 100;
const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** Brands the wrappers by identity, so a look-alike object is written as the plain object it is. */
const MADE = new WeakSet<object>();
function made<V extends object>(value: V): Readonly<V> {
  const frozen = Object.freeze(value);
  MADE.add(frozen);
  return frozen;
}

export interface DecimalValue {
  readonly kind: 'decimal';
  readonly bytes: Uint8Array;
}
export interface BinaryValue {
  readonly kind: 'binary';
  readonly bytes: Uint8Array;
  readonly subtype: number;
}
export interface UuidValue {
  readonly kind: 'uuid';
  readonly bytes: Uint8Array;
}
export interface ObjectIdValue {
  readonly kind: 'objectid';
  readonly bytes: Uint8Array;
}
export interface TimestampValue {
  readonly kind: 'timestamp';
  readonly time: number;
  readonly increment: number;
}
export interface RegexValue {
  readonly kind: 'regex';
  readonly pattern: string;
  readonly flags: string;
}

/** A decimal written as text, kept exact as Decimal128: decimal("19.99"). */
export function decimal(text: string): DecimalValue {
  const bytes = typeof text === 'string' ? decimal128Bytes(text) : undefined;
  if (bytes === undefined) throw refuseRequest(`${JSON.stringify(text)} is not a decimal. Send text such as "19.99" or "-0.01"`);
  return made({ kind: 'decimal', bytes });
}

/** Bytes with a binary subtype (0 unless given; 4 is a uuid, which has its own wrapper). */
export function binary(bytes: Uint8Array, subtype = 0): BinaryValue {
  if (!(bytes instanceof Uint8Array)) throw refuseRequest('binary() takes a Uint8Array. Send the bytes');
  if (!Number.isInteger(subtype) || subtype < 0 || subtype > 255) throw refuseRequest(`binary subtype ${String(subtype)} is not a byte. Send 0 to 255`);
  if (subtype === 4) throw refuseRequest('binary subtype 4 is a uuid. Use uuid(text) for it');
  return made({ kind: 'binary', bytes: Uint8Array.from(bytes), subtype });
}

/** A uuid from its text, with or without hyphens: binary subtype 4. */
export function uuid(text: string): UuidValue {
  const plain = typeof text === 'string' ? text.replaceAll('-', '') : '';
  if (!/^[0-9a-fA-F]{32}$/.test(plain) || (text.includes('-') && !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(text))) {
    throw refuseRequest(`${JSON.stringify(text)} is not a uuid. Send 32 hex digits, hyphenated as 8-4-4-4-12 or not`);
  }
  return made({ kind: 'uuid', bytes: hexBytes(plain) });
}

/** An object id from its 24 hex digits. */
export function objectId(hex: string): ObjectIdValue {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]{24}$/.test(hex)) {
    throw refuseRequest(`${JSON.stringify(hex)} is not an object id. Send 24 hex digits`);
  }
  return made({ kind: 'objectid', bytes: hexBytes(hex) });
}

/** A BSON timestamp: seconds and an ordinal, each an unsigned 32-bit number. */
export function timestamp(time: number, increment: number): TimestampValue {
  for (const [what, part] of [['time', time], ['increment', increment]] as const) {
    if (!Number.isInteger(part) || part < 0 || part > 0xffffffff) throw refuseRequest(`a timestamp ${what} of ${String(part)} is not an unsigned 32-bit whole number. Send 0 to 4294967295`);
  }
  return made({ kind: 'timestamp', time, increment });
}

/** A regular expression as its pattern and flags; neither may hold a zero byte. */
export function regex(pattern: string, flags = ''): RegexValue {
  if (typeof pattern !== 'string' || typeof flags !== 'string' || pattern.includes('\u0000') || flags.includes('\u0000')) {
    throw refuseRequest('a regex pattern and its flags are text without a zero byte. Send them as plain strings');
  }
  return made({ kind: 'regex', pattern, flags });
}

function hexBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let at = 0; at < bytes.length; at += 1) bytes[at] = Number.parseInt(hex.slice(at * 2, at * 2 + 2), 16);
  return bytes;
}

function describe(value: unknown): string {
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'string') return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}...` : value);
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return 'a Date';
  if (Array.isArray(value)) return 'an array';
  if (isOpaque(value)) return `a ${value.bsonType} value as a read returned it`;
  return typeof value === 'object' ? 'an object' : typeof value;
}

/** The text a refusal opens with: the field (or the path inside it) and the word it is declared as. */
function subject(path: string, word: string): string {
  return `field "${path}" is declared ${word} and`;
}

function int32Bytes(value: number): Uint8Array {
  const out = new Uint8Array(5);
  out[0] = T.int32;
  new DataView(out.buffer).setInt32(1, value, true);
  return out;
}

function int64Bytes(value: bigint): Uint8Array {
  const out = new Uint8Array(9);
  out[0] = T.int64;
  new DataView(out.buffer).setBigInt64(1, value, true);
  return out;
}

function doubleBytes(value: number): Uint8Array {
  const out = new Uint8Array(9);
  out[0] = T.double;
  new DataView(out.buffer).setFloat64(1, value, true);
  return out;
}

/** A whole value as Int32 when it fits, else Int64. */
function wholeBytes(value: bigint): Uint8Array {
  return value >= BigInt(INT32_MIN) && value <= BigInt(INT32_MAX) ? int32Bytes(Number(value)) : int64Bytes(value);
}

/** A whole number or a bigint as a bigint, refusing a fraction, an unsafe number and an int64 overflow. */
function wholeOf(value: unknown, path: string, word: string): bigint {
  if (typeof value === 'bigint') {
    if (value < INT64_MIN || value > INT64_MAX) throw refuseRequest(`${subject(path, word)} ${value}n does not fit 64 bits. Send a value from -2^63 to 2^63-1`);
    return value;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw refuseRequest(`${subject(path, word)} ${describe(value)} is not a number. Send a whole number`);
  }
  if (!Number.isInteger(value)) {
    throw refuseRequest(`${subject(path, word)} ${value} has a fraction. Send a whole number, or declare the field double`);
  }
  if (!Number.isSafeInteger(value)) {
    throw refuseRequest(`${subject(path, word)} ${value} is past 2^53, where a number is no longer exact. Pass a bigint, as in ${BigInt(value)}n`);
  }
  return BigInt(value);
}

/** A string as its BSON string: int32 length with the zero, the UTF-8 bytes, the zero. */
function stringBytes(value: string, path: string, word: string): Uint8Array {
  if (typeof value !== 'string' || !isWellFormedText(value)) {
    throw refuseRequest(`${subject(path, word)} ${describe(value)} is not text that is valid UTF-8. Send a string`);
  }
  const text = TEXT.encode(value);
  const out = new Uint8Array(1 + 4 + text.length + 1);
  out[0] = T.string;
  new DataView(out.buffer).setInt32(1, text.length + 1, true);
  out.set(text, 5);
  return out;
}

function withType(type: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + body.length);
  out[0] = type;
  out.set(body, 1);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function cstring(text: string, path: string): Uint8Array {
  if (text.includes('\u0000') || !isWellFormedText(text)) throw refuseRequest(`a member name under "${path}" holds a zero byte or is not valid UTF-8. Use plain member names`);
  return concat([TEXT.encode(text), Uint8Array.of(0)]);
}

/** One element of an embedded document or array: the type byte, the name, the value's bytes. */
function element(name: string, typed: Uint8Array, path: string): Uint8Array {
  return concat([typed.subarray(0, 1), cstring(name, path), typed.subarray(1)]);
}

function documentOf(elements: Uint8Array[]): Uint8Array {
  const body = concat(elements);
  const out = new Uint8Array(4 + body.length + 1);
  new DataView(out.buffer).setInt32(0, out.length, true);
  out.set(body, 4);
  return out;
}

/** A value of any BSON form this driver writes, the numbers by the `number` rule. */
function anyBytes(value: unknown, path: string, word: string, depth: number): Uint8Array {
  switch (typeof value) {
    case 'string':
      return stringBytes(value, path, word);
    case 'boolean':
      return Uint8Array.of(T.bool, value ? 1 : 0);
    case 'bigint':
      return wholeBytes(wholeOf(value, path, word));
    case 'number':
      if (!Number.isFinite(value)) throw refuseRequest(`${subject(path, word)} ${value} is not a finite number. Send a finite number`);
      return Number.isInteger(value) ? wholeBytes(wholeOf(value, path, word)) : doubleBytes(value);
    case 'object':
      break;
    default:
      throw refuseRequest(`${subject(path, word)} ${describe(value)} has no stored form. Send a string, number, bigint, boolean, null, Date, Uint8Array, object or array`);
  }
  if (value === null) return Uint8Array.of(T.null);
  if (isWireDouble(value)) return doubleBytes(value.double);
  if (value instanceof Date) return dateBytes(value, path, word);
  if (value instanceof Uint8Array) return withType(T.binary, binaryBody(value, 0));
  if (MADE.has(value)) return wrapperBytes(value as DecimalValue | BinaryValue | UuidValue | ObjectIdValue | TimestampValue | RegexValue);
  // A value readDocument() returned for a type with no JavaScript form is a plain frozen object to
  // look at; written as one it would be stored as an embedded document and its type lost.
  if (isOpaque(value)) return withType(opaqueTypeByte(value), value.bytes);
  if (Array.isArray(value)) return arrayBytes(value, path, word, depth);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw refuseRequest(`${subject(path, word)} ${describe(value)} is not a plain object, so it has no stored form. Send a plain object or array`);
  }
  return objectBytes(value as Record<string, unknown>, path, word, depth);
}

function enter(path: string, word: string, depth: number): void {
  if (depth > MAX_DEPTH) throw refuseRequest(`${subject(path, word)} its value is nested deeper than ${MAX_DEPTH} levels, which hoardDB refuses. Flatten it, or keep the inner part as its own document or bucket`);
}

function objectBytes(value: Record<string, unknown>, path: string, word: string, depth: number): Uint8Array {
  enter(path, word, depth);
  const elements: Uint8Array[] = [];
  for (const [name, member] of Object.entries(value)) {
    if (member === undefined) continue;
    elements.push(element(name, anyBytes(member, `${path}.${name}`, word, depth + 1), path));
  }
  return withType(T.document, documentOf(elements));
}

function arrayBytes(value: unknown[], path: string, word: string, depth: number): Uint8Array {
  enter(path, word, depth);
  const elements = value.map((member, index) => {
    if (member === undefined) throw refuseRequest(`${subject(`${path}[${index}]`, word)} an array element is undefined. Send null, or leave the element out`);
    return element(String(index), anyBytes(member, `${path}[${index}]`, word, depth + 1), path);
  });
  return withType(T.array, documentOf(elements));
}

function dateBytes(value: Date, path: string, word: string): Uint8Array {
  const millis = value.getTime();
  if (Number.isNaN(millis)) throw refuseRequest(`${subject(path, word)} this Date is invalid. Send a valid Date`);
  const out = new Uint8Array(9);
  out[0] = T.datetime;
  new DataView(out.buffer).setBigInt64(1, BigInt(millis), true);
  return out;
}

function binaryBody(bytes: Uint8Array, subtype: number): Uint8Array {
  const out = new Uint8Array(4 + 1 + bytes.length);
  new DataView(out.buffer).setInt32(0, bytes.length, true);
  out[4] = subtype;
  out.set(bytes, 5);
  return out;
}

function wrapperBytes(value: DecimalValue | BinaryValue | UuidValue | ObjectIdValue | TimestampValue | RegexValue): Uint8Array {
  switch (value.kind) {
    case 'decimal':
      return withType(T.decimal, value.bytes);
    case 'binary':
      return withType(T.binary, binaryBody(value.bytes, value.subtype));
    case 'uuid':
      return withType(T.binary, binaryBody(value.bytes, 4));
    case 'objectid':
      return withType(T.objectid, value.bytes);
    case 'timestamp': {
      const body = new Uint8Array(8);
      const view = new DataView(body.buffer);
      view.setUint32(0, value.increment, true);
      view.setUint32(4, value.time, true);
      return withType(T.timestamp, body);
    }
    case 'regex':
      return withType(T.regex, concat([cstring(value.pattern, 'regex'), cstring(value.flags, 'regex')]));
  }
}

/** What readDocument() returns for a stored value of each wrapper kind. */
const READ_AS: Readonly<Record<string, OpaqueType>> = { decimal: 'decimal128', binary: 'binary', uuid: 'binary', objectid: 'objectId', timestamp: 'timestamp', regex: 'regex' };
const UUID_SUBTYPE = 4;
/** Where the subtype sits in the bytes of a binary value: behind its int32 length. */
const SUBTYPE_AT = 4;

/** The wrapper of this kind, or the same type as a read returned it, or a refusal that says which one the word wants. */
function wrapped<K extends string>(value: unknown, kind: K, path: string, word: string, how: string): Uint8Array {
  if (typeof value === 'object' && value !== null && MADE.has(value) && (value as { kind: string }).kind === kind) {
    return wrapperBytes(value as DecimalValue);
  }
  if (isOpaque(value) && value.bsonType === READ_AS[kind] && (kind !== 'uuid' || value.bytes[SUBTYPE_AT] === UUID_SUBTYPE)) {
    return withType(opaqueTypeByte(value), value.bytes);
  }
  throw refuseRequest(`${subject(path, word)} ${describe(value)} is not a ${kind}. Send ${how}`);
}

/** Whether a word is one a document field can be declared with (a scalar word, not a store). */
export function isScalarWord(word: string): boolean {
  return (TYPE_WORDS.scalar as readonly string[]).includes(word);
}

/**
 * The typed value of `value` for a field declared `word`: one type byte and the bytes of the value.
 * `field` names the field in every refusal. A word that is not canonical, a store word, or a value
 * the word cannot hold is an InvalidArgumentError, raised before any byte is sent.
 */
export function typedValue(word: string, value: unknown, field: string): Uint8Array {
  switch (word) {
    case 'int32':
      if (typeof value === 'number' && Number.isInteger(value) && value >= INT32_MIN && value <= INT32_MAX) return int32Bytes(value);
      throw refuseRequest(`${subject(field, word)} ${describe(value)} is not a whole number from ${INT32_MIN} to ${INT32_MAX}. Send one in range, or declare the field int`);
    case 'int':
      return wholeBytes(wholeOf(value, field, word));
    case 'double':
      if (typeof value === 'number' && Number.isFinite(value)) return doubleBytes(value);
      throw refuseRequest(`${subject(field, word)} ${describe(value)} is not a finite number. Send a number`);
    case 'number':
    case 'any':
      return anyBytes(value, field, word, 1);
    case 'decimal':
      return wrapped(value, 'decimal', field, word, 'decimal("19.99")');
    case 'string':
      return stringBytes(value as string, field, word);
    case 'bool':
      if (typeof value === 'boolean') return Uint8Array.of(T.bool, value ? 1 : 0);
      throw refuseRequest(`${subject(field, word)} ${describe(value)} is not a boolean. Send true or false`);
    case 'null':
      if (value === null) return Uint8Array.of(T.null);
      throw refuseRequest(`${subject(field, word)} ${describe(value)} is not null. Send null`);
    case 'datetime':
      if (value instanceof Date) return dateBytes(value, field, word);
      throw refuseRequest(`${subject(field, word)} ${describe(value)} is not a Date. Send a Date`);
    case 'binary':
      if (value instanceof Uint8Array) return withType(T.binary, binaryBody(value, 0));
      return wrapped(value, 'binary', field, word, 'a Uint8Array, or binary(bytes, subtype)');
    case 'uuid':
      return wrapped(value, 'uuid', field, word, 'uuid("123e4567-e89b-42d3-a456-426614174000")');
    case 'objectid':
      return wrapped(value, 'objectid', field, word, 'objectId("507f1f77bcf86cd799439011")');
    case 'bsontimestamp':
      return wrapped(value, 'timestamp', field, word, 'timestamp(seconds, ordinal)');
    case 'regex':
      return wrapped(value, 'regex', field, word, 'regex(pattern, flags)');
    case 'object':
      if (typeof value === 'object' && value !== null && !Array.isArray(value) && !MADE.has(value) && !isOpaque(value) && !(value instanceof Date) && !(value instanceof Uint8Array)) return anyBytes(value, field, word, 1);
      throw refuseRequest(`${subject(field, word)} ${describe(value)} is not a plain object. Send an object`);
    case 'array':
      if (Array.isArray(value)) return anyBytes(value, field, word, 1);
      throw refuseRequest(`${subject(field, word)} ${describe(value)} is not an array. Send an array`);
    default:
      break;
  }
  const synonym = (TYPE_WORDS.synonyms as Record<string, string>)[word];
  if (synonym !== undefined) throw refuseRequest(`field "${field}" is declared "${word}", which hoardDB does not use. The type word is "${synonym}"`);
  if ((TYPE_WORDS.store as readonly string[]).includes(word)) {
    throw refuseRequest(`field "${field}" is a ${word}, a store and not a scalar. Write to it with the store's own methods after the document exists`);
  }
  throw refuseRequest(`field "${field}" is declared "${word}", which is not a type word. The words are: ${TYPE_WORDS.scalar.join(', ')}`);
}
