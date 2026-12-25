// SPDX-License-Identifier: Apache-2.0
//
// A value read with readDocument() and handed back to a ring write keeps its stored type. The values
// with no JavaScript form (decimal, object id, uuid, timestamp, regex, a binary subtype) come back from
// a read as the driver's own opaque values; a write must store each as the type it was read as.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError } from '../../src/errors.js';
import { readDocument } from '../../src/ring/read-document.js';
import { binary, decimal, objectId, regex, timestamp, typedValue, uuid } from '../../src/ring/values.js';
import { bytesToHex } from '../helpers/vectors.js';

/** [what it is, the word a field holding it is declared with, the value as the program first wrote it]. */
const STORED: [string, string, unknown][] = [
  ['decimal', 'decimal', decimal('19.99')],
  ['object id', 'objectid', objectId('507f1f77bcf86cd799439011')],
  ['uuid', 'uuid', uuid('123e4567-e89b-42d3-a456-426614174000')],
  ['timestamp', 'bsontimestamp', timestamp(1700000000, 7)],
  ['regex', 'regex', regex('^a.*z$', 'i')],
  ['binary subtype', 'binary', binary(Uint8Array.from([1, 2, 3]), 0x80)],
];

/** The value as readDocument() returns it from a stored document. */
function readBack(written: unknown): unknown {
  const stored = typedValue('object', { V: written }, 'doc').subarray(1);
  return readDocument(stored)['V'];
}

for (const [what, word, written] of STORED) {
  test(`a ${what} read from a document is written back as a ${what}`, () => {
    const first = bytesToHex(typedValue('any', written, 'V'));
    const read = readBack(written);
    assert.equal(bytesToHex(typedValue('any', read, 'V')), first, 'as a field declared any');
    assert.equal(bytesToHex(typedValue(word, read, 'V')), first, `as a field declared ${word}`);
    assert.equal(bytesToHex(typedValue('any', { inner: [read] }, 'V')), bytesToHex(typedValue('any', { inner: [written] }, 'V')), 'nested');
  });
}

test('a whole document read and written back is the same bytes', () => {
  const doc = Object.fromEntries(STORED.map(([what, , written]) => [what, written]));
  const stored = typedValue('object', doc, 'doc');
  assert.equal(bytesToHex(typedValue('object', readDocument(stored.subarray(1)), 'doc')), bytesToHex(stored));
});

test('a value read as one type is refused by a field declared another', () => {
  const read = readBack(decimal('19.99'));
  for (const word of ['object', 'objectid', 'uuid', 'bsontimestamp', 'regex', 'binary', 'string']) {
    assert.throws(() => typedValue(word, read, 'V'), InvalidArgumentError, word);
  }
  assert.throws(() => typedValue('uuid', readBack(binary(Uint8Array.from([1]), 0x80)), 'V'), InvalidArgumentError);
});
