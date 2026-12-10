// SPDX-License-Identifier: Apache-2.0
//
// The store verbs of a RingBucket (push, pushHeap, put, inc, incAfter, pop, popN, take) over a fake ring
// node. Each verb sends the frame the frozen vector row names, compared byte for byte after the
// prologue. The rest is the checks that save a round trip (the declared type of the field, the bounds of
// a key, a count and a priority) and what a caller gets back from an empty store.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError, NotFoundError } from '../../src/errors.js';
import { RingError } from '../../src/ring/errors.js';
import { decimal } from '../../src/ring/values.js';
import { bytesToHex } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { document, element, int32, stringElement } from '../helpers/raw-bson.js';
import { answering, describing, USER_FIELDS, useDocScenes, type FieldSpec } from '../helpers/ring-doc-scene.js';

const scene = useDocScenes();
const inputs = loadRingInputs();

function rowBody(name: string): string {
  const row = inputs.rows.find((candidate) => candidate.row === name);
  assert.ok(row !== undefined, `the vector row "${name}" exists`);
  return row.payload_hex.slice(40);
}

const refusedWith = (pattern: RegExp) => (error: unknown): boolean => error instanceof InvalidArgumentError && pattern.test(error.message);
const TOTALS: FieldSpec[] = [{ id: 1, name: '_id_', type: 'any' }, { id: 2, name: 'Name', type: 'string' }, { id: 3, name: 'Totals', type: 'hashStore' }];
const TOTALS_BUCKET = '1f4a2c9b7de30016';

// ---- the frames the vectors name ----------------------------------------------------------------------

test('push sends the frame of the row "push"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering()] });
  await bucket.push('ada', 'Purchases', { Item: 'book', Qty: 1 });
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: push'));
});

test('pushHeap sends the frame of the row "push to a heapStore"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering()] });
  await bucket.pushHeap('ada', 'Jobs', 'job-1', 7, { Task: 'send', Tries: 0 });
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: push to a heapStore'));
});

test('put sends the frame of the row "put"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering()] });
  await bucket.put('ada', 'Friends', 'grace', { Name: 'Grace' });
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: put'));
});

test('take sends the frame of the row "take" and returns the element', async () => {
  const stored = document(stringElement('Name', 'Grace'));
  const { bucket, bodies } = await scene({ keyed: [answering({ found: true, elements: [stored] })] });
  const taken = await bucket.take('ada', 'Friends', 'grace');
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: take'));
  assert.ok(taken !== undefined);
  assert.deepEqual(Array.from(taken), Array.from(stored));
});

test('popN sends the frame of the row "pop up to three elements"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({})] });
  await bucket.popN('ada', 'Friends', 3);
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring keyed: pop up to three elements'));
});

test('inc sends the frame of the row "inc creates an element"', async () => {
  const { bucket, bodies } = await scene({ fields: TOTALS, bucketId: TOTALS_BUCKET, keyed: [answering()] });
  await bucket.inc('p1', 'Totals', '2026-11-05T14', { Tax: 30, Amount: 1 });
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: inc creates an element'));
});

test('incAfter sends the frame of the row "inc with return after" and returns the element', async () => {
  const after = document(int32Element('Amount', 26));
  const { bucket, bodies } = await scene({ fields: TOTALS, bucketId: TOTALS_BUCKET, keyed: [answering({ write_outcome: 'applied', elements: [after] })] });
  const answer = await bucket.incAfter('p1', 'Totals', '2026-11-05T14', { Tax: 30, Amount: 1 });
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: inc with return after'));
  assert.deepEqual(Array.from(answer.element ?? []), Array.from(after));
  assert.equal(answer.result.notApplied, false);
});

function int32Element(name: string, value: number): Uint8Array {
  return element(0x10, name, int32(value));
}

test('pop sends verb 2 with no argument', async () => {
  const { bucket, keyed } = await scene({ keyed: [answering({ found: true, elements: [document(stringElement('Item', 'tea'))] })] });
  await bucket.pop('ada', 'Purchases');
  const field = keyed()[0]?.write?.fields?.[0];
  assert.equal(field?.verb, 2);
  assert.equal(field?.fieldId, 5);
  assert.equal(field?.value?.length ?? 0, 0);
});

// ---- what a caller gets back --------------------------------------------------------------------------

test('popN returns the elements in order, and an empty store gives an empty list', async () => {
  const first = document(stringElement('Item', 'a'));
  const second = document(stringElement('Item', 'b'));
  const { bucket } = await scene({ keyed: [answering({ elements: [first, second] }), answering({})] });
  assert.equal((await bucket.popN('ada', 'Purchases', 2)).length, 2);
  assert.deepEqual(await bucket.popN('ada', 'Purchases', 2), []);
});

test('a pop or a take that finds nothing is a NotFoundError that names the field and the document', async () => {
  const { bucket } = await scene({ keyed: [answering({ found: false }), answering({ found: false })] });
  await assert.rejects(bucket.pop('ada', 'Purchases'), (error: unknown) => error instanceof NotFoundError && /pop/.test(error.message) && /Purchases/.test(error.message) && /"ada"/.test(error.message));
  await assert.rejects(bucket.take('ada', 'Friends', 'zed'), (error: unknown) => error instanceof NotFoundError && /take/.test(error.message));
});

test('a verb on a field the bucket does not declare is refused after the header is learned again once', async () => {
  const { bucket, keyed, describes } = await scene({ admin: [describing(USER_FIELDS)] });
  await assert.rejects(bucket.push('ada', 'Ghost', { a: 1 }), (error: unknown) => error instanceof RingError && error.code === 'FIELD_TYPE' && /Ghost/.test(error.message) && /Purchases/.test(error.message));
  assert.equal(keyed().length, 0);
  assert.equal(describes(), 2);
});

// ---- the checks before a byte goes out ----------------------------------------------------------------

test('a push to a heapStore is refused naming pushHeap, and a pushHeap to a fifoStore naming push', async () => {
  const { bucket, keyed } = await scene({ admin: [] });
  await assert.rejects(bucket.push('ada', 'Jobs', { a: 1 }), refusedWith(/Jobs is a heapStore.*pushHeap/s));
  await assert.rejects(bucket.pushHeap('ada', 'Purchases', 'e', 1, { a: 1 }), refusedWith(/Purchases is a fifoStore.*Use push/is));
  assert.equal(keyed().length, 0);
});

test('a verb on a scalar field is refused saying it is not a store', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.push('ada', 'Name', { a: 1 }), refusedWith(/Name.*string.*not a store/s));
  assert.equal(keyed().length, 0);
});

test('popN takes 1 to 100', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.popN('ada', 'Purchases', 0), refusedWith(/1 to 100/));
  await assert.rejects(bucket.popN('ada', 'Purchases', 101), refusedWith(/1 to 100/));
  await assert.rejects(bucket.popN('ada', 'Purchases', 1.5), refusedWith(/1 to 100/));
  assert.equal(keyed().length, 0);
});

test('a key is 1 to 1024 bytes and an entry id too', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.put('ada', 'Friends', '', { a: 1 }), refusedWith(/key.*1 to 1024/s));
  await assert.rejects(bucket.take('ada', 'Friends', 'k'.repeat(1025)), refusedWith(/key.*1 to 1024/s));
  await assert.rejects(bucket.pushHeap('ada', 'Jobs', '', 1, { a: 1 }), refusedWith(/entry id.*1 to 1024/s));
  assert.equal(keyed().length, 0);
});

test('a heap priority is an int64 and not the lowest one', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.pushHeap('ada', 'Jobs', 'e', -(2n ** 63n), { a: 1 }), refusedWith(/priority/));
  await assert.rejects(bucket.pushHeap('ada', 'Jobs', 'e', 2n ** 63n, { a: 1 }), refusedWith(/priority/));
  await assert.rejects(bucket.pushHeap('ada', 'Jobs', 'e', 1.5, { a: 1 }), refusedWith(/priority/));
  assert.equal(keyed().length, 0);
});

test('an element is a document: an object or the bytes of one, and nothing else', async () => {
  const raw = document(stringElement('Item', 'tea'));
  const { bucket, keyed } = await scene({ keyed: [answering()] });
  await assert.rejects(bucket.push('ada', 'Purchases', 7), refusedWith(/element.*document/is));
  await assert.rejects(bucket.push('ada', 'Purchases', [1, 2]), refusedWith(/element.*document/is));
  await assert.rejects(bucket.push('ada', 'Purchases', Uint8Array.of(1, 2, 3)), refusedWith(/element.*BSON document/is));
  assert.equal(keyed().length, 0);
  await bucket.push('ada', 'Purchases', raw);
  const sent = keyed()[0]?.write?.fields?.[0]?.value ?? new Uint8Array(0);
  assert.ok(bytesToHex(sent).includes(bytesToHex(raw)), 'the raw document is the element, byte for byte');
});

test('inc takes numbers: a text or a decimal amount is refused naming the path, and nothing is sent', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.inc('ada', 'Friends', 'k', { 'd.14.t': 'three' }), refusedWith(/d\.14\.t/));
  await assert.rejects(bucket.inc('ada', 'Friends', 'k', { n: decimal('1.5') }), refusedWith(/decimal.*integer minor units/is));
  await assert.rejects(bucket.inc('ada', 'Friends', 'k', {}), refusedWith(/at least one/i));
  assert.equal(keyed().length, 0);
});

test('inc sorts its paths, and a whole amount is an Int32 when it fits, an Int64 when it does not, and a fraction a double', async () => {
  const { bucket, keyed } = await scene({ keyed: [answering()] });
  await bucket.inc('ada', 'Friends', 'k', { b: 2n ** 40n, c: 0.5, a: -3 });
  const arg = keyed()[0]?.write?.fields?.[0]?.value ?? new Uint8Array(0);
  const hex = bytesToHex(arg);
  const at = (name: string): number => hex.indexOf(Buffer.from(`${name}\0`).toString('hex'));
  assert.ok(at('a') < at('b') && at('b') < at('c'), 'a, b, c in that order');
  assert.equal(hex.slice(at('a') - 2, at('a')), '10', 'a is an Int32');
  assert.equal(hex.slice(at('b') - 2, at('b')), '12', 'b is an Int64');
  assert.equal(hex.slice(at('c') - 2, at('c')), '01', 'c is a double');
});
