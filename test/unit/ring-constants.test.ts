// SPDX-License-Identifier: Apache-2.0
//
// The numbers and document tables of the ring wire are compiled into src/ring/constants.ts from
// clients/testdata/driver-vectors/ring-constants.json, because the package ships without the testdata
// directory. This holds the compiled copy to the file, so a constant the wire module changes fails here
// until `npm run gen:ring-constants` is run.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as constants from '../../src/ring/constants.js';
import { loadRingConstants } from '../helpers/ring-vectors.js';

const file = loadRingConstants();

function byName(rows: { name: string; value: number }[]): Record<string, number> {
  return Object.fromEntries(rows.map((row) => [row.name, row.value]));
}

test('constants equal ring-constants.json', () => {
  assert.equal(constants.RING_CONSTANTS_FORMAT, file.format);
  assert.deepEqual(constants.OPCODE, byName(file.opcodes));
  assert.deepEqual(constants.WRITE_CLASS, byName(file.write_classes));
  assert.deepEqual(constants.READ_CLASS, byName(file.read_classes));
  assert.deepEqual(constants.VERB, byName(file.verbs));
  assert.deepEqual(constants.UPDATE_OPERATOR, byName(file.update_operators));
  assert.deepEqual(constants.KEY_TAG, byName(file.key_tags));
  assert.deepEqual(constants.AGGREGATE_KIND, byName(file.aggregate_kinds));
  assert.deepEqual(constants.METRIC, byName(file.metrics));
  assert.deepEqual(constants.LIMIT, byName(file.limits));
  assert.deepEqual(constants.TRAILER, file.trailer);
  assert.deepEqual(constants.VALUE_RULES, file.value_rules);
  assert.deepEqual(constants.TYPE_WORDS, file.type_words);
  assert.deepEqual(constants.CODES, file.codes);
  assert.deepEqual(
    constants.WORDS,
    Object.fromEntries(Object.entries(file.words).map(([family, rows]) => [family, Object.fromEntries(rows.map((row) => [row.name, row.value]))])),
  );
});

test('every canonical document table equals the file, member by member and in order', () => {
  assert.deepEqual(Object.keys(constants.DOCUMENTS).sort(), file.documents.map((document) => document.name).sort());
  for (const document of file.documents) {
    assert.deepEqual(constants.DOCUMENTS[document.name], document, `document ${document.name}`);
  }
});

test('the four numbers the codec leans on are what the wire module says', () => {
  assert.equal(constants.OPCODE.OpRingList, 218);
  assert.equal(constants.OPCODE.OpRingCount, 219);
  assert.equal(constants.LIMIT.HeaderLen, 40);
  assert.equal(constants.LIMIT.MaxEncodedID, 1024);
});

test('the file marks the pointer members, whose present zero is written', () => {
  const limit = constants.DOCUMENTS['ringListDoc']?.members.find((member) => member.name === 'limit');
  assert.equal(limit?.present_zero_written, true);
  const epoch = constants.DOCUMENTS['ringListDoc']?.members.find((member) => member.name === 'epoch');
  assert.equal(epoch?.present_zero_written, undefined);
});
