// SPDX-License-Identifier: Apache-2.0
//
// The document methods of a RingBucket (insert, get, update, upsert, delete) over a fake ring node. Each
// method must send the frame the frozen vector row names: the test compares the bytes of the body (the
// prologue is the client's and holds the view's epoch, so it is left out) with the row's payload. The
// rest is what a caller sees: the write's answer, a missing document, and a request the client refuses
// before a byte goes out.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError, NotFoundError } from '../../src/errors.js';
import { RingError } from '../../src/ring/errors.js';
import { bytesToHex } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { answering, describing, refusing, USER_FIELDS, useDocScenes, type FieldSpec } from '../helpers/ring-doc-scene.js';

const scene = useDocScenes();
const inputs = loadRingInputs();

/** The payload of a vector row after the 20-byte prologue, as hex. */
function rowBody(name: string): string {
  const row = inputs.rows.find((candidate) => candidate.row === name);
  assert.ok(row !== undefined, `the vector row "${name}" exists`);
  return row.payload_hex.slice(40);
}

const sentBody = (frames: Uint8Array[], at = 0): string => bytesToHex(frames[at] as Uint8Array);

// ---- the frames the vectors name ----------------------------------------------------------------------

test('insert sends the frame of the row "insert one document"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering()] });
  const result = await bucket.insert('ada', { Name: 'Ada' });
  assert.equal(sentBody(bodies()), rowBody('ring keyed: insert one document'));
  assert.equal(result.notApplied, false);
});

test('upsert sends the frame of the row "upsert"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering()] });
  await bucket.upsert('ada', { Name: 'Ada' });
  assert.equal(sentBody(bodies()), rowBody('ring keyed: upsert'));
});

test('delete sends the frame of the row "delete"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering()] });
  await bucket.delete('ada');
  assert.equal(sentBody(bodies()), rowBody('ring keyed: delete'));
});

test('get sends the frame of the row "get one document" and returns the document', async () => {
  const stored = Uint8Array.of(5, 0, 0, 0, 0);
  const { bucket, bodies } = await scene({ keyed: [answering({ found: true, elements: [stored] })] });
  const document = await bucket.get('ada');
  assert.equal(sentBody(bodies()), rowBody('ring keyed: get one document'));
  assert.deepEqual(Array.from(document), Array.from(stored));
});

test('an update with a guard and return after sends the frame of the row "update guard applied"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ write_outcome: 'applied', document: Uint8Array.of(5, 0, 0, 0, 0) })] });
  const result = await bucket.update('ada', { set: { Name: 'shipped' } }, { if: { Name: 'processing' }, return: 'after' });
  assert.equal(sentBody(bodies()), rowBody('ring update guard applied'));
  assert.deepEqual(Array.from(result.document ?? []), [5, 0, 0, 0, 0]);
});

test('a delete with return before carries the return bits and nothing else', async () => {
  const { bucket, keyed } = await scene({ keyed: [answering()] });
  await bucket.delete('ada', { return: 'before' });
  const write = keyed()[0]?.write;
  assert.equal(write?.class, 4);
  assert.equal(write?.returnMode, 2);
});

const OPERATOR_FIELDS: FieldSpec[] = [
  { id: 1, name: '_id_', type: 'any' },
  { id: 2, name: 'Gone', type: 'any' },
  { id: 3, name: 'Count', type: 'int' },
  { id: 4, name: 'Factor', type: 'int' },
  { id: 5, name: 'Tags', type: 'array' },
  { id: 6, name: 'Seen', type: 'array' },
  { id: 7, name: 'Low', type: 'int' },
  { id: 8, name: 'High', type: 'int' },
  { id: 9, name: 'Old', type: 'any' },
  { id: 10, name: 'Status', type: 'string' },
];

test('every operator of an update carries its code and its field, in field-id order', async () => {
  const { bucket, keyed } = await scene({ fields: OPERATOR_FIELDS, keyed: [answering()] });
  await bucket.update('ada', {
    set: { Status: 'shipped' }, unset: ['Gone'], inc: { Count: 2 }, mul: { Factor: 3 }, push: { Tags: 'c' }, addToSet: { Seen: 'd' },
    min: { Low: 1 }, max: { High: 9 }, rename: { Old: 'Status' },
  });
  const row = inputs.rows.find((candidate) => candidate.row === 'ring update: every operator code');
  assert.ok(row !== undefined);
  const expected = (row.input['write'] as { fields: { id: number; op: number; value_hex: string }[] }).fields;
  const sent = keyed()[0]?.write?.fields ?? [];
  assert.deepEqual(sent.map((field) => [field.fieldId, field.updateOp]), expected.map((field) => [field.id, field.op]));
  const valueOf = (id: number): string => bytesToHex(sent.find((field) => field.fieldId === id)?.value ?? new Uint8Array(0));
  for (const id of [3, 4, 7, 8, 9, 10]) assert.equal(valueOf(id), (expected.find((field) => field.id === id) as { value_hex: string }).value_hex, `field ${id}`);
  assert.equal(valueOf(2), '', 'an unset carries no operand');
  assert.equal(valueOf(5).slice(0, 2), '02', 'a push of a string is a typed string, not an array');
  assert.equal(valueOf(6).slice(0, 2), '02', 'an addToSet of a string is a typed string, not an array');
});

test('a guard of two fields is sent in field-id order whatever order it was written in', async () => {
  const { bucket, keyed } = await scene({ keyed: [answering()] });
  await bucket.update('ada', { set: { Name: 'x' } }, { if: { Age: 3, Name: 'y' } });
  assert.deepEqual(keyed()[0]?.write?.guard?.map((term) => term.fieldId), [2, 3]);
});

test('the declared type decides the width: an int field takes Int32 when it fits and Int64 when it does not', async () => {
  const { bucket, keyed } = await scene({ keyed: [answering(), answering()] });
  await bucket.insert('a', { Age: 7 });
  await bucket.insert('b', { Age: 2n ** 40n });
  const [small, large] = keyed().map((request) => request.write?.fields?.[0]?.value);
  assert.equal(small?.[0], 0x10);
  assert.equal(large?.[0], 0x12);
});

// ---- what a caller gets back -----------------------------------------------------------------------------

test('a write answer carries the outcome, the copies, the position and the dedupe flag', async () => {
  const { bucket } = await scene({ keyed: [answering({ write_outcome: 'applied_degraded', copies_confirmed: 1, position: '4:17', deduped: true })] });
  const result = await bucket.insert('ada', { Name: 'Ada' });
  assert.deepEqual({ ...result }, { outcome: 'applied_degraded', copies: 1, position: '4:17', deduped: true, notApplied: false, documentTruncated: false });
});

test('a write held back by its guard is not applied, and says which field', async () => {
  const { bucket } = await scene({ keyed: [answering({ write_outcome: 'not_applied', reason: 'guard_failed', guard_field: 'Name' })] });
  const result = await bucket.update('ada', { set: { Name: 'x' } }, { if: { Name: 'y' } });
  assert.equal(result.notApplied, true);
  assert.equal(result.reason, 'guard_failed');
  assert.equal(result.guardField, 'Name');
});

test('a get of a document that is not there is a NotFoundError that names the document and the bucket', async () => {
  const { bucket } = await scene({ keyed: [answering({ found: false })] });
  await assert.rejects(bucket.get('ghost'), (error: unknown) => error instanceof NotFoundError && /"ghost"/.test(error.message) && /app\.User/.test(error.message));
});

test('a get answered found with no document is refused as unreadable, not read as a document', async () => {
  const { bucket } = await scene({ keyed: [answering({ found: true })] });
  await assert.rejects(bucket.get('ada'), NotFoundError);
});

test('a request id the caller names is the one the frame carries, so a retry is a retry', async () => {
  const { bucket, frames } = await scene({ keyed: [answering()] });
  const requestId = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
  await bucket.insert('ada', { Name: 'Ada' }, { requestId });
  assert.deepEqual(Array.from(frames[1]?.requestId ?? []), Array.from(requestId));
});

test('a refusal from the node comes back as a RingError', async () => {
  const { bucket } = await scene({ keyed: [refusing('DOCUMENT_EXISTS', 'document "ada" exists')] });
  await assert.rejects(bucket.insert('ada', { Name: 'Ada' }), (error: unknown) => error instanceof RingError && error.code === 'DOCUMENT_EXISTS');
});

// ---- refused before a byte goes out ----------------------------------------------------------------------

const refusedWith = (pattern: RegExp) => (error: unknown): boolean => error instanceof InvalidArgumentError && pattern.test(error.message);

test('a field the bucket does not declare is refused after the header is learned again once, and names the scalars', async () => {
  const { bucket, describes, keyed } = await scene({ admin: [describing(USER_FIELDS)], keyed: [] });
  await assert.rejects(bucket.insert('ada', { Ghost: 1 }), (error: unknown) => error instanceof RingError && error.code === 'FIELD_TYPE' && /Ghost/.test(error.message) && /Name/.test(error.message));
  assert.equal(keyed().length, 0, 'nothing was sent');
  assert.equal(describes(), 2, 'the header was learned, then learned again once');
});

test('a store field in a document is refused naming the store methods', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.insert('ada', { Purchases: [] }), refusedWith(/fifoStore.*push/is));
  assert.equal(keyed().length, 0);
});

test('an insert and an upsert refuse a guard and a return, and nothing is sent', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.insert('ada', { Name: 'Ada' }, { if: { Name: 'x' } } as never), refusedWith(/insert.*no if/i));
  await assert.rejects(bucket.upsert('ada', { Name: 'Ada' }, { return: 'after' } as never), refusedWith(/upsert.*no if/i));
  assert.equal(keyed().length, 0);
});

test('a delete cannot return after, and nothing is sent', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.delete('ada', { return: 'after' }), refusedWith(/delete.*after/i));
  assert.equal(keyed().length, 0);
});

test('an update that names one field twice, a store, or a rename to an undeclared field is refused', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.update('ada', { set: { Name: 'a' }, unset: ['Name'] }), refusedWith(/two operations/));
  await assert.rejects(bucket.update('ada', { set: { Purchases: 1 } }), refusedWith(/store.*Push, Put, Pop or Take/is));
  await assert.rejects(bucket.update('ada', { rename: { Name: 'Nope' } }), refusedWith(/rename.*Nope.*not a declared field/is));
  await assert.rejects(bucket.update('ada', { rename: { Name: 7 as never } }), refusedWith(/rename.*string/is));
  assert.equal(keyed().length, 0);
});

test('a value the declared type cannot hold is refused naming the field', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.insert('ada', { Name: 7 }), refusedWith(/Name/));
  await assert.rejects(bucket.update('ada', { inc: { Age: 'one' } }), refusedWith(/Age/));
  assert.equal(keyed().length, 0);
});

test('a guard that names a store is refused', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.update('ada', { set: { Name: 'a' } }, { if: { Purchases: 1 } }), refusedWith(/guard.*Purchases.*store/is));
  assert.equal(keyed().length, 0);
});

test('a guard that names the id is not a field: the header is learned again once, then the refusal names the id', async () => {
  const { bucket, keyed } = await scene({ admin: [describing(USER_FIELDS)] });
  await assert.rejects(bucket.update('ada', { set: { Name: 'a' } }, { if: { _id_: 'x' } }), (error: unknown) => error instanceof RingError && error.code === 'FIELD_TYPE' && /_id_/.test(error.message));
  assert.equal(keyed().length, 0);
});

test('an id that is not text is refused', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.get(7 as never), InvalidArgumentError);
  assert.equal(keyed().length, 0);
});
