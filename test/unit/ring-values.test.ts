// SPDX-License-Identifier: Apache-2.0
//
// Value classes: what a declared type word writes for a JavaScript value. The server stores the sender's
// width, so no vector checks the choice; these tests read the type byte back from the bytes the driver
// wrote, and pin the bytes of every word. The layout is the Go driver's outcome: one type byte, then the
// bytes of the BSON value.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { asDouble } from '../../src/codec/values.js';
import { InvalidArgumentError } from '../../src/errors.js';
import { binary, decimal, objectId, regex, timestamp, typedValue, uuid } from '../../src/ring/values.js';
import { bytesToHex } from '../helpers/vectors.js';

const TYPE = { double: 0x01, string: 0x02, document: 0x03, array: 0x04, binary: 0x05, objectid: 0x07, bool: 0x08, datetime: 0x09, null: 0x0a, regex: 0x0b, int32: 0x10, timestamp: 0x11, int64: 0x12, decimal: 0x13 };

const OBJECT_ID = '507f1f77bcf86cd799439011';
const UUID_TEXT = '123e4567-e89b-42d3-a456-426614174000';

/** [declared word, the value, the type byte it must write, the whole typed value in hex]. */
const WORDS: [string, unknown, number, string][] = [
  ['int32', 5, TYPE.int32, '10' + '05000000'],
  ['int32', -2147483648, TYPE.int32, '10' + '00000080'],
  ['int', 5, TYPE.int32, '10' + '05000000'],
  ['int', 2147483647, TYPE.int32, '10' + 'ffffff7f'],
  ['int', 2147483648, TYPE.int64, '12' + '0000008000000000'],
  ['int', 3000000000, TYPE.int64, '12' + '005ed0b200000000'],
  ['int', -3000000000, TYPE.int64, '12' + '00a22f4dffffffff'],
  ['int', 2n ** 40n, TYPE.int64, '12' + '0000000000010000'],
  ['int', 7n, TYPE.int32, '10' + '07000000'],
  ['double', 5, TYPE.double, '01' + '0000000000001440'],
  ['double', 1.5, TYPE.double, '01' + '000000000000f83f'],
  ['number', 5, TYPE.int32, '10' + '05000000'],
  ['number', 3000000000, TYPE.int64, '12' + '005ed0b200000000'],
  ['number', 1.5, TYPE.double, '01' + '000000000000f83f'],
  ['number', asDouble(5), TYPE.double, '01' + '0000000000001440'],
  ['number', 9007199254740993n, TYPE.int64, '12' + '0100000000002000'],
  ['number', decimal('1.5'), TYPE.decimal, '13' + '0f000000000000000000000000003e30'],
  ['decimal', decimal('1.5'), TYPE.decimal, '13' + '0f000000000000000000000000003e30'],
  ['string', 'Ada', TYPE.string, '02' + '04000000' + '41646100'],
  ['string', '', TYPE.string, '02' + '01000000' + '00'],
  ['bool', true, TYPE.bool, '08' + '01'],
  ['bool', false, TYPE.bool, '08' + '00'],
  ['null', null, TYPE.null, '0a'],
  ['datetime', new Date(0), TYPE.datetime, '09' + '0000000000000000'],
  ['datetime', new Date(1000), TYPE.datetime, '09' + 'e803000000000000'],
  ['binary', Uint8Array.from([1, 2]), TYPE.binary, '05' + '02000000' + '00' + '0102'],
  ['binary', binary(Uint8Array.from([9]), 0x80), TYPE.binary, '05' + '01000000' + '80' + '09'],
  ['uuid', uuid(UUID_TEXT), TYPE.binary, '05' + '10000000' + '04' + '123e4567e89b42d3a456426614174000'],
  ['objectid', objectId(OBJECT_ID), TYPE.objectid, '07' + OBJECT_ID],
  ['bsontimestamp', timestamp(1, 2), TYPE.timestamp, '11' + '02000000' + '01000000'],
  ['regex', regex('a', 'i'), TYPE.regex, '0b' + '6100' + '6900'],
  ['object', { a: 1 }, TYPE.document, '03' + '0c000000' + '10' + '6100' + '01000000' + '00'],
  ['array', [1, 'x'], TYPE.array, '04' + '15000000' + '10' + '3000' + '01000000' + '02' + '3100' + '02000000' + '7800' + '00'],
  ['any', 'Ada', TYPE.string, '02' + '04000000' + '41646100'],
  ['any', 2.5, TYPE.double, '01' + '0000000000000440'],
  ['any', { a: 1.5, big: 3000000000, n: null, ok: true }, TYPE.document, ''],
];

test('each declared word writes the wire type of the design table', () => {
  for (const [word, value, wireType, hex] of WORDS) {
    const written = typedValue(word, value, 'Field');
    assert.equal(written[0], wireType, `${word} of ${String(value)}: the type byte read back from its own bytes`);
    if (hex !== '') assert.equal(bytesToHex(written), hex, `${word} of ${String(value)}`);
  }
});

test('3000000000 for an int field is written as int64', () => {
  const written = typedValue('int', 3000000000, 'Age');
  assert.equal(written[0], TYPE.int64);
  assert.equal(bytesToHex(written), '12' + '005ed0b200000000');
});

test('a whole number that fits int32 is written as int32 for an int field', () => {
  assert.equal(typedValue('int', 41, 'Age')[0], TYPE.int32);
});

test('a fraction for an int field is refused naming the field', () => {
  assert.throws(
    () => typedValue('int', 1.5, 'Age'),
    (error: unknown) => error instanceof InvalidArgumentError && /"Age"/.test(error.message) && /1\.5/.test(error.message) && /whole number/.test(error.message),
  );
  assert.throws(() => typedValue('int32', 1.5, 'Age'), /"Age"/);
});

test('a number past what a double holds exactly is refused, and the message says to pass a bigint', () => {
  for (const word of ['int', 'number', 'any']) {
    assert.throws(() => typedValue(word, 2 ** 60, 'Big'), (error: unknown) => error instanceof InvalidArgumentError && /"Big"/.test(error.message) && /bigint/.test(error.message), word);
  }
  assert.throws(() => typedValue('int', 2n ** 63n, 'Big'), /"Big"/);
  assert.throws(() => typedValue('int', -(2n ** 63n) - 1n, 'Big'), /"Big"/);
  assert.equal(typedValue('int', -(2n ** 63n), 'Big')[0], TYPE.int64);
});

test('int32 takes only a whole number in range', () => {
  assert.throws(() => typedValue('int32', 3000000000, 'Age'), (error: unknown) => error instanceof InvalidArgumentError && /"Age"/.test(error.message) && /int32/.test(error.message));
  assert.throws(() => typedValue('int32', -2147483649, 'Age'), InvalidArgumentError);
  assert.throws(() => typedValue('int32', 5n, 'Age'), InvalidArgumentError);
});

test('double takes a finite number and always writes a double', () => {
  assert.equal(typedValue('double', 3, 'Price')[0], TYPE.double);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '1', 1n, null]) {
    assert.throws(() => typedValue('double', bad, 'Price'), (error: unknown) => error instanceof InvalidArgumentError && /"Price"/.test(error.message), String(bad));
  }
  for (const bad of [Number.NaN, Number.NEGATIVE_INFINITY]) assert.throws(() => typedValue('number', bad, 'Price'), /"Price"/);
});

test('a value that is not of the declared word is refused naming the field and the word', () => {
  const refused: [string, unknown][] = [
    ['string', 5],
    ['string', 'a\ud800'],
    ['bool', 1],
    ['null', undefined],
    ['null', 0],
    ['datetime', 'now'],
    ['datetime', new Date(Number.NaN)],
    ['binary', 'abc'],
    ['uuid', 'not-a-uuid'],
    ['objectid', 'xyz'],
    ['decimal', 1.5],
    ['object', [1]],
    ['object', 'x'],
    ['array', { a: 1 }],
    ['regex', 'a'],
    ['bsontimestamp', 5],
  ];
  for (const [word, value] of refused) {
    assert.throws(
      () => typedValue(word, value, 'Thing'),
      (error: unknown) => error instanceof InvalidArgumentError && /"Thing"/.test(error.message),
      `${word} of ${String(value)}`,
    );
  }
});

test('the wrappers refuse what cannot be written', () => {
  assert.throws(() => decimal('not a number'), InvalidArgumentError);
  assert.throws(() => objectId('12'), InvalidArgumentError);
  assert.throws(() => uuid('123'), InvalidArgumentError);
  assert.throws(() => binary(Uint8Array.from([1]), 256), InvalidArgumentError);
  assert.throws(() => binary(Uint8Array.from([1]), 4), InvalidArgumentError);
  assert.throws(() => timestamp(2 ** 32, 0), InvalidArgumentError);
  assert.throws(() => timestamp(0, -1), InvalidArgumentError);
  assert.throws(() => regex('a\u0000', ''), InvalidArgumentError);
  assert.throws(() => regex('a', 'i\u0000'), InvalidArgumentError);
});

test('a uuid may be written with or without its hyphens', () => {
  assert.equal(bytesToHex(typedValue('uuid', uuid(UUID_TEXT.replaceAll('-', '')), 'Id')), bytesToHex(typedValue('uuid', uuid(UUID_TEXT), 'Id')));
});

test('numbers inside an object or an array follow the number rule, wherever they sit', () => {
  const written = typedValue('object', { small: 1, big: 3000000000, half: 1.5, fixed: asDouble(2), exact: 5n, list: [1, 2.5], when: new Date(0) }, 'Meta');
  const hex = bytesToHex(written);
  assert.equal(written[0], TYPE.document);
  assert.ok(hex.includes('10' + '736d616c6c00' + '01000000'), 'small is int32');
  assert.ok(hex.includes('12' + '62696700' + '005ed0b200000000'), 'big is int64');
  assert.ok(hex.includes('01' + '6861 6c66 00'.replaceAll(' ', '') + '000000000000f83f'), 'half is a double');
  assert.ok(hex.includes('01' + '666978656400' + '0000000000000040'), 'asDouble is a double');
  assert.ok(hex.includes('10' + '657861637400' + '05000000'), 'a bigint that fits is int32');
  assert.throws(() => typedValue('object', { deep: { n: 2 ** 60 } }, 'Meta'), /"Meta\.deep\.n"/);
  assert.throws(() => typedValue('object', { fn: () => 1 }, 'Meta'), /"Meta\.fn"/);
  assert.throws(() => typedValue('object', { map: new Map() }, 'Meta'), /"Meta\.map"/);
  assert.throws(() => typedValue('array', [undefined], 'Meta'), /"Meta\[0\]"/);
});

test('an object member that is undefined is left out, as the caller left it out', () => {
  assert.equal(bytesToHex(typedValue('object', { a: 1, b: undefined }, 'Meta')), '03' + '0c000000' + '10' + '6100' + '01000000' + '00');
});

test('a value nested past 100 levels is refused', () => {
  let nested: Record<string, unknown> = {};
  for (let level = 1; level < 99; level += 1) nested = { a: nested };
  assert.doesNotThrow(() => typedValue('object', nested, 'Deep'));
  assert.throws(() => typedValue('object', { a: { a: nested } }, 'Deep'), /nested deeper than 100 levels/);
  assert.throws(() => typedValue('any', (() => { const loop: Record<string, unknown> = {}; loop['self'] = loop; return loop; })(), 'Deep'), /nested deeper than 100 levels/);
});

test('a word that is not canonical is refused with the word to use', () => {
  assert.throws(() => typedValue('integer', 5, 'Age'), (error: unknown) => error instanceof InvalidArgumentError && /"integer"/.test(error.message) && /"int"/.test(error.message));
  assert.throws(() => typedValue('boolean', true, 'Ok'), /"bool"/);
  assert.throws(() => typedValue('float', 1, 'Ok'), /"double"/);
  assert.throws(() => typedValue('int64', 1, 'Ok'), /"int"/);
  assert.throws(() => typedValue('date', new Date(), 'Ok'), /"datetime"/);
  assert.throws(() => typedValue('timestamp', 1, 'Ok'), /"datetime"/);
  assert.throws(() => typedValue('fifoStore', 1, 'Purchases'), /"Purchases"[^]*store/);
  assert.throws(() => typedValue('widget', 1, 'Thing'), /"widget"/);
});
