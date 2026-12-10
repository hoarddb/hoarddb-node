// SPDX-License-Identifier: Apache-2.0
//
// get_fields and the expanded document read: the named scalars, the whole scalar set, the documents a
// field points at, and what a missing document is. The frames are held to the corpus rows; the rest is
// what the caller gets back. The Go driver's GetFields and GetExpanded (clients/go/ring/docs.go) are the
// reference.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError, NotFoundError } from '../../src/errors.js';
import { bytesToHex } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { document, stringElement } from '../helpers/raw-bson.js';
import { answering, useDocScenes } from '../helpers/ring-doc-scene.js';

const scene = useDocScenes();
const inputs = loadRingInputs();

function rowBody(name: string): string {
  const row = inputs.rows.find((candidate) => candidate.row === name);
  assert.ok(row !== undefined, `the vector row "${name}" exists`);
  return row.payload_hex.slice(40);
}

const refusedWith = (pattern: RegExp) => (error: unknown): boolean => error instanceof InvalidArgumentError && pattern.test(error.message);

// ---- the frames the vectors name ----------------------------------------------------------------------

test('getFields sends the frame of the row "get only the named fields"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ found: true, elements: [document(stringElement('Name', 'Ada'))] })] });
  const found = await bucket.getFields('ada', ['Name']);
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring keyed: get only the named fields (get_fields)'));
  assert.deepEqual(Array.from(found), Array.from(document(stringElement('Name', 'Ada'))));
});

test('getFields sends the frame of a row that names a store field, which the owner refuses', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ found: true, elements: [document(stringElement('Name', 'Ada'))] })] });
  await bucket.getFields('ada', ['Friends']);
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring keyed: get_fields names a store field'));
});

test('getExpanded sends the frame of the row "a get_fields with expand and local"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ found: true, elements: [document(stringElement('Name', 'Ada'))] })] });
  await bucket.getExpanded('ada', { fields: ['Author'], expand: [{ field: 'Author' }], local: true });
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring keyed: a get_fields with expand and local'));
});

// ---- what a caller gets back --------------------------------------------------------------------------

test('getExpanded returns the document and the expansion, and asks for every scalar when none is named', async () => {
  const expanded = document(stringElement('Name', 'Grace'));
  const { bucket, keyed } = await scene({ keyed: [answering({ found: true, elements: [document(stringElement('Name', 'Ada'))], expanded: [expanded] })] });
  const answer = await bucket.getExpanded('ada');
  assert.deepEqual(keyed()[0]?.read?.fieldNames, ['Name', 'Age'], 'every declared scalar, and no store or _id_');
  assert.deepEqual(Array.from(answer.document), Array.from(document(stringElement('Name', 'Ada'))));
  assert.deepEqual(Array.from(answer.expanded ?? []), Array.from(expanded));
});

test('getExpanded without an expansion answers no expansion document', async () => {
  const { bucket } = await scene({ keyed: [answering({ found: true, elements: [document(stringElement('Name', 'Ada'))] })] });
  const answer = await bucket.getExpanded('ada', { fields: ['Name'] });
  assert.equal(answer.expanded, undefined);
});

test('a get_fields or an expanded get of a missing document is a NotFoundError naming the bucket', async () => {
  const { bucket } = await scene({ keyed: [answering({ found: false }), answering({ found: false })] });
  await assert.rejects(bucket.getFields('ada', ['Name']), (error: unknown) => error instanceof NotFoundError && /ada/.test(error.message) && /app\.User/.test(error.message));
  await assert.rejects(bucket.getExpanded('ada'), (error: unknown) => error instanceof NotFoundError && /ada/.test(error.message));
});

test('the entity handle sends the same frames as the bucket', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ found: true, elements: [document(stringElement('Name', 'Ada'))] }), answering({ found: true, elements: [document(stringElement('Name', 'Ada'))] })] });
  const ada = bucket.entity('ada');
  await ada.getFields(['Name']);
  await ada.getExpanded({ fields: ['Author'], expand: [{ field: 'Author' }], local: true });
  const bodies_ = bodies();
  assert.equal(bytesToHex(bodies_[0] as Uint8Array), rowBody('ring keyed: get only the named fields (get_fields)'));
  assert.equal(bytesToHex(bodies_[1] as Uint8Array), rowBody('ring keyed: a get_fields with expand and local'));
});

// ---- the checks before a byte goes out ----------------------------------------------------------------

test('getFields takes 1 to 64 names and refuses an empty list before a byte goes out', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.getFields('ada', []), refusedWith(/fields/));
  await assert.rejects(bucket.getFields('ada', Array.from({ length: 65 }, (_unused, at) => `F${at}`)), refusedWith(/fields/));
  assert.equal(keyed().length, 0);
});

test('getExpanded refuses an empty fields list and an expand of more than eight fields before a byte goes out', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.getExpanded('ada', { fields: [] }), refusedWith(/fields/));
  await assert.rejects(bucket.getExpanded('ada', { expand: Array.from({ length: 9 }, (_unused, at) => ({ field: `F${at}` })) }), refusedWith(/at most 8/));
  assert.equal(keyed().length, 0);
});
