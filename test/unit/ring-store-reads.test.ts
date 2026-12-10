// SPDX-License-Identifier: Apache-2.0
//
// The reads of one store field: peekKeyed, storeGet, storeList, storeListExpanded and storeCount. Each
// sends the frame its corpus row names; a page carries the keys, the heap priorities, the cursor and the
// side that served an expanded page. The Go driver's stores.go is the reference.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError, NotFoundError } from '../../src/errors.js';
import { RingError } from '../../src/ring/errors.js';
import { bytesToHex, hexToBytes } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { document, stringElement } from '../helpers/raw-bson.js';
import { answering, describing, useDocScenes, USER_FIELDS } from '../helpers/ring-doc-scene.js';

const scene = useDocScenes();
const inputs = loadRingInputs();

function rowBody(name: string): string {
  const row = inputs.rows.find((candidate) => candidate.row === name);
  assert.ok(row !== undefined, `the vector row "${name}" exists`);
  return row.payload_hex.slice(40);
}

const refusedWith = (pattern: RegExp) => (error: unknown): boolean => error instanceof InvalidArgumentError && pattern.test(error.message);

// ---- the frames the vectors name ----------------------------------------------------------------------

test('storeGet sends the frame of the row "read one element by key"', async () => {
  const stored = document(stringElement('Since', '2024'));
  const { bucket, bodies } = await scene({ keyed: [answering({ found: true, elements: [stored] })] });
  const found = await bucket.storeGet('ada', 'Friends', 'grace');
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring keyed: read one element by key (store_get)'));
  assert.deepEqual(Array.from(found), Array.from(stored));
});

test('storeList sends the frame of the row "a hashStore page carries the keys"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({})] });
  await bucket.storeList('ada', 'Friends', { limit: 2 });
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring keyed: a hashStore page carries the keys'));
});

test('peekKeyed sends the frame of the row "a heapStore peek carries entry ids and priorities"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({})] });
  await bucket.peekKeyed('ada', 'Friends', 2);
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring keyed: a heapStore peek carries entry ids and priorities'));
});

test('storeCount sends the frame of the row "store count"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ count: 3 })] });
  assert.equal(await bucket.storeCount('ada', 'Purchases'), 3);
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: store count'));
});

test('storeListExpanded sends the frame of the row "a hashStore page with expand"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({})] });
  await bucket.storeListExpanded('ada', 'Friends', { limit: 2, expand: [{ bucket: 'User', fields: ['Name'] }] });
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring keyed: a hashStore page with expand (0x83 trailer)'));
});

// ---- what a caller gets back --------------------------------------------------------------------------

test('a page carries its elements, keys, heap priorities, cursor and whether another page follows', async () => {
  const first = document(stringElement('Item', 'coffee'));
  const second = document(stringElement('Item', 'tea'));
  const cursor = hexToBytes('cafe');
  const { bucket } = await scene({ keyed: [answering({ elements: [first, second], keys: ['grace', 'alan'], priorities: [7, 3], more: true, cursor })] });
  const page = await bucket.storeList('ada', 'Friends', { limit: 2 });
  assert.deepEqual(page.elements.map((element) => bytesToHex(element)), [bytesToHex(first), bytesToHex(second)]);
  assert.deepEqual(page.keys, ['grace', 'alan']);
  assert.deepEqual(page.priorities, [7, 3]);
  assert.equal(page.more, true);
  assert.deepEqual(page.cursor, cursor);
});

test('an expanded page says which side answered and carries the expansion row for row', async () => {
  const expanded = document(stringElement('Name', 'Grace'));
  const { bucket } = await scene({ keyed: [answering({ expanded: [expanded], served_from: 'local' })] });
  const page = await bucket.storeListExpanded('ada', 'Friends', { expand: [{}], local: true });
  assert.deepEqual((page.expanded ?? []).map((row) => bytesToHex(row)), [bytesToHex(expanded)]);
  assert.equal(page.servedFrom, 'local');
});

test('a store list of no elements has empty lists and no cursor', async () => {
  const { bucket } = await scene({ keyed: [answering({})] });
  const page = await bucket.storeList('ada', 'Purchases');
  assert.deepEqual(page.elements, []);
  assert.deepEqual(page.keys, []);
  assert.equal(page.more, false);
  assert.equal(page.cursor, undefined);
});

test('a storeGet of a key that is not there is a NotFoundError naming the field and the key', async () => {
  const { bucket } = await scene({ keyed: [answering({ found: false })] });
  await assert.rejects(bucket.storeGet('ada', 'Friends', 'zed'), (error: unknown) => error instanceof NotFoundError && /Friends/.test(error.message) && /"zed"/.test(error.message) && /StoreList|storeList/.test(error.message));
});

test('a store count answer without a count is refused', async () => {
  const { bucket } = await scene({ keyed: [answering({})] });
  await assert.rejects(bucket.storeCount('ada', 'Purchases'), (error: unknown) => error instanceof Error && /without a count/.test(error.message));
});

// ---- the checks before a byte goes out ----------------------------------------------------------------

test('a peek count is 1 to 100, and a store list limit 1 to 1000 with 100 when left out', async () => {
  const { bucket, keyed } = await scene({ keyed: [answering({}), answering({})] });
  await assert.rejects(bucket.peekKeyed('ada', 'Friends', 0), refusedWith(/1 to 100/));
  await assert.rejects(bucket.peekKeyed('ada', 'Friends', 101), refusedWith(/1 to 100/));
  await assert.rejects(bucket.storeList('ada', 'Friends', { limit: 1001 }), refusedWith(/1 to 1000/));
  await assert.rejects(bucket.storeList('ada', 'Friends', { limit: 1.5 }), refusedWith(/1 to 1000/));
  assert.equal(keyed().length, 0);
  await bucket.storeList('ada', 'Friends');
  assert.equal(keyed()[0]?.read?.limit, 100, 'an absent limit means the default page of 100');
  await bucket.storeList('ada', 'Friends', { limit: 0 });
  assert.equal(keyed()[1]?.read?.limit, 100, '0 means the default page too');
});

test('a storeGet key is 1 to 1024 bytes of text', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.storeGet('ada', 'Friends', ''), refusedWith(/1 to 1024/));
  await assert.rejects(bucket.storeGet('ada', 'Friends', 'k'.repeat(1025)), refusedWith(/1 to 1024/));
  assert.equal(keyed().length, 0);
});

test('a store read on a field the bucket does not declare is refused after the header is learned again once', async () => {
  const { bucket, describes } = await scene({ admin: [describing(USER_FIELDS)] });
  await assert.rejects(bucket.storeCount('ada', 'Ghost'), (error: unknown) => error instanceof RingError && error.code === 'FIELD_TYPE' && /Ghost/.test(error.message));
  assert.equal(describes(), 2);
});

// ---- the store handle ---------------------------------------------------------------------------------

test('the store handle sends the same frames as the bucket', async () => {
  const { bucket, bodies } = await scene({
    keyed: [answering({ found: true, elements: [document(stringElement('Since', '2024'))] }), answering({}), answering({}), answering({ count: 1 }), answering({})],
  });
  const friends = bucket.field('ada', 'Friends');
  await friends.get('grace');
  await friends.list({ limit: 2 });
  await friends.peekKeyed(2);
  await bucket.field('ada', 'Purchases').count();
  await friends.listExpanded({ limit: 2, expand: [{ bucket: 'User', fields: ['Name'] }] });
  const bodies_ = bodies();
  assert.equal(bytesToHex(bodies_[0] as Uint8Array), rowBody('ring keyed: read one element by key (store_get)'));
  assert.equal(bytesToHex(bodies_[1] as Uint8Array), rowBody('ring keyed: a hashStore page carries the keys'));
  assert.equal(bytesToHex(bodies_[2] as Uint8Array), rowBody('ring keyed: a heapStore peek carries entry ids and priorities'));
  assert.equal(bytesToHex(bodies_[3] as Uint8Array), rowBody('ring store: store count'));
  assert.equal(bytesToHex(bodies_[4] as Uint8Array), rowBody('ring keyed: a hashStore page with expand (0x83 trailer)'));
});
