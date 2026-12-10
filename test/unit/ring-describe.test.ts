// SPDX-License-Identifier: Apache-2.0
//
// describe_bucket: the request the client writes and the header it reads out of the reply. The rows of
// the corpus are the reference: the request writes the payload_hex of "ring admin: describe a bucket",
// and the reply row reads as the bucket the corpus says it is. A reply that is not for describe_bucket,
// or whose bucket id is not 16 lowercase hex digits, is refused by name.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ProtocolError } from '../../src/errors.js';
import { decodeDescribeBucket, encodeDescribeBucket, isStoreType } from '../../src/ring/describe.js';
import { writeCanonical } from '../../src/ring/canonical.js';
import { bytesToHex, hexToBytes, loadDriverVectors } from '../helpers/vectors.js';

type Row = { name: string; request?: { payload_hex: string }; response?: { payload_hex: string } };
const rows = loadDriverVectors().vectors as unknown as Row[];
const rowNamed = (name: string): Row => rows.find((row) => row.name === name) as Row;
const describeRow = rowNamed('ring admin: describe a bucket');

test('the describe_bucket request writes the bytes of the corpus row', () => {
  assert.equal(bytesToHex(encodeDescribeBucket('app', 'User')), (describeRow.request as { payload_hex: string }).payload_hex);
});

test('the describe_bucket reply row reads as the header and the field table it states', () => {
  const info = decodeDescribeBucket(hexToBytes((describeRow.response as { payload_hex: string }).payload_hex), 'app', 'User');
  assert.equal(info.database, 'app');
  assert.equal(info.name, 'User');
  assert.equal(info.id, 0x1f4a2c9b7de30015n);
  assert.equal(info.state, 'active');
  assert.equal(info.declVersion, 1);
  assert.equal(info.schemaVersionSeen, 1);
  assert.deepEqual(info.fields.map((field) => [field.id, field.name, field.type]), [[1, '_id_', 'any'], [2, 'Name', 'string'], [3, 'Purchases', 'fifoStore']]);
  assert.deepEqual(info.aggregates, []);
});

test('the aggregates of a reply are read with the store they belong to', () => {
  const payload = writeCanonical('adminBucketReplyDoc', {
    cmd: 'describe_bucket', bucket_id: '1f4a2c9b7de30016', state: 'active', decl_version: 1, schema_version_seen: 1,
    fields: [{ id: 1, name: '_id_', type: 'any' }, { id: 3, name: 'Expenses', type: 'btreeStore' }],
    aggregates: [{ store: 'Expenses', id: 1, kind: 'sum', field: 'Amount', state: 'ready' }, { store: 'Expenses', id: 2, kind: 'count by', by: 'Category', state: 'ready' }],
  });
  const info = decodeDescribeBucket(payload, 'app', 'Order');
  assert.deepEqual(info.aggregates, [
    { store: 'Expenses', id: 1, kind: 'sum', field: 'Amount', state: 'ready' },
    { store: 'Expenses', id: 2, kind: 'count by', by: 'Category', state: 'ready' },
  ]);
});

test('a store type is a word ending in Store, and _id_ is not one', () => {
  for (const word of ['fifoStore', 'lifoStore', 'hashStore', 'btreeStore', 'heapStore', 'blobStore']) assert.equal(isStoreType(word), true, word);
  for (const word of ['string', 'int', 'any', 'Store ']) assert.equal(isStoreType(word), false, word);
});

const replyOf = (overrides: Record<string, unknown>): Uint8Array =>
  writeCanonical('adminBucketReplyDoc', {
    cmd: 'describe_bucket', bucket_id: '1f4a2c9b7de30015', state: 'active', decl_version: 1, schema_version_seen: 1,
    fields: [{ id: 1, name: '_id_', type: 'any' }], ...overrides,
  });

test('a reply for another command is refused, naming both', () => {
  assert.throws(() => decodeDescribeBucket(replyOf({ cmd: 'alter_bucket' }), 'app', 'User'),
    (error: unknown) => error instanceof ProtocolError && /asked describe_bucket/.test(error.message) && /alter_bucket/.test(error.message));
});

test('a bucket id that is not 16 lowercase hex digits is refused', () => {
  for (const id of ['1F4A2C9B7DE30015', '1f4a2c9b7de3001', '1f4a2c9b7de300150', 'zzzzzzzzzzzzzzzz', '']) {
    assert.throws(() => decodeDescribeBucket(replyOf({ bucket_id: id }), 'app', 'User'), ProtocolError, JSON.stringify(id));
  }
});

test('a state that is neither active nor dropping is refused', () => {
  assert.throws(() => decodeDescribeBucket(replyOf({ state: 'gone' }), 'app', 'User'), (error: unknown) => error instanceof ProtocolError && /state/.test(error.message));
});

test('a reply cut short is refused', () => {
  const bytes = hexToBytes((describeRow.response as { payload_hex: string }).payload_hex);
  assert.throws(() => decodeDescribeBucket(bytes.subarray(0, bytes.length - 3), 'app', 'User'), ProtocolError);
});
