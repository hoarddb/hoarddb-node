// SPDX-License-Identifier: Apache-2.0
//
// The three many-element store verbs (pushMany, pushHeapMany, putMany): the argument of each, byte for
// byte against the corpus rows, the declared store types each works on, the bounds of one call and the
// owner's refusal coming back as it was sent. The Go driver's push_many_test.go is the reference.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError } from '../../src/errors.js';
import { RingError } from '../../src/ring/errors.js';
import { bytesToHex } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { answering, refusing, useDocScenes } from '../helpers/ring-doc-scene.js';

const scene = useDocScenes();
const inputs = loadRingInputs();

function rowBody(name: string): string {
  const row = inputs.rows.find((candidate) => candidate.row === name);
  assert.ok(row !== undefined, `the vector row "${name}" exists`);
  return row.payload_hex.slice(40);
}

const purchases = (): Record<string, unknown>[] => [
  { Item: 'coffee', Qty: 1 },
  { Item: 'tea', Qty: 2 },
  { Item: 'cake', Qty: 1 },
];
const jobs = (): { entryId: string; priority: number; element: Record<string, unknown> }[] => [
  { entryId: 'job-1', priority: 7, element: { Task: 'send', Tries: 0 } },
  { entryId: 'job-2', priority: 3, element: { Task: 'resize', Tries: 0 } },
  { entryId: 'job-3', priority: 7, element: { Task: 'index', Tries: 1 } },
];
const friends = (): { key: string; element: Record<string, unknown> }[] => [
  { key: 'grace', element: { Since: 2024 } },
  { key: 'alan', element: { Since: 2023 } },
  { key: 'linus', element: { Since: 2022 } },
];

const refusedWith = (pattern: RegExp) => (error: unknown): boolean => error instanceof InvalidArgumentError && pattern.test(error.message);

// ---- the frames the vectors name ----------------------------------------------------------------------

test('pushMany sends the frame of the row "push many to a fifoStore"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering()] });
  await bucket.pushMany('ada', 'Purchases', purchases());
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: push many to a fifoStore'));
});

test('pushHeapMany sends the frame of the row "push many to a heapStore"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering()] });
  await bucket.pushHeapMany('ada', 'Jobs', jobs());
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: push many to a heapStore'));
});

test('putMany sends the frame of the row "put many to a hashStore"', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering()] });
  await bucket.putMany('ada', 'Friends', friends());
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: put many to a hashStore'));
});

test('a store handle sends the same argument as the bucket call', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering(), answering(), answering()] });
  const entity = bucket.entity('ada');
  await entity.store('Purchases').pushMany(purchases());
  await entity.store('Jobs').pushHeapMany(jobs());
  await bucket.field('ada', 'Friends').putMany(friends());
  const bodies_ = bodies();
  assert.equal(bytesToHex(bodies_[0] as Uint8Array), rowBody('ring store: push many to a fifoStore'));
  assert.equal(bytesToHex(bodies_[1] as Uint8Array), rowBody('ring store: push many to a heapStore'));
  assert.equal(bytesToHex(bodies_[2] as Uint8Array), rowBody('ring store: put many to a hashStore'));
});

// ---- the checks before a byte goes out ----------------------------------------------------------------

test('each many verb refuses a field whose declared store type it does not work on', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.pushMany('ada', 'Jobs', purchases()), refusedWith(/heapStore.*pushHeapMany/s));
  await assert.rejects(bucket.pushMany('ada', 'Friends', purchases()), refusedWith(/hashStore.*putMany/s));
  await assert.rejects(bucket.pushHeapMany('ada', 'Purchases', jobs()), refusedWith(/fifoStore.*pushMany/s));
  await assert.rejects(bucket.putMany('ada', 'Purchases', friends()), refusedWith(/fifoStore.*pushMany/s));
  await assert.rejects(bucket.putMany('ada', 'Jobs', friends()), refusedWith(/heapStore.*pushHeapMany/s));
  assert.equal(keyed().length, 0);
});

test('a many verb takes 1 to 1000 elements, and an empty one is refused saying so', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(bucket.pushMany('ada', 'Purchases', []), refusedWith(/1 to 1000 elements and this one has none/));
  await assert.rejects(bucket.pushMany('ada', 'Purchases', Array.from({ length: 1001 }, () => ({ n: 1 }))), refusedWith(/1001 elements/));
  await assert.rejects(bucket.putMany('ada', 'Friends', Array.from({ length: 1001 }, () => ({ key: 'k', element: { n: 1 } }))), refusedWith(/1 to 1000/));
  assert.equal(keyed().length, 0);
});

test('a refused element is named by its index and the list it came from', async () => {
  const { bucket, keyed } = await scene();
  await assert.rejects(
    bucket.putMany('ada', 'Friends', [{ key: 'grace', element: { a: 1 } }, { key: '', element: { a: 1 } }]),
    refusedWith(/element 1 \(kvs\[1\]\): .*key.*1 to 1024/s),
  );
  await assert.rejects(bucket.pushMany('ada', 'Purchases', [{ a: 1 }, 42]), refusedWith(/element 1 \(vs\[1\]\)/));
  await assert.rejects(bucket.pushHeapMany('ada', 'Jobs', [{ entryId: '', priority: 1, element: { a: 1 } }]), refusedWith(/element 0 \(es\[0\]\)/));
  assert.equal(keyed().length, 0);
});

// ---- what the owner says ------------------------------------------------------------------------------

test('the owner refusal of a many call comes back as the server sent it', async () => {
  const text = 'put many on field "Friends" of bucket "User": elements 0 and 2 both name key "grace"';
  const { bucket } = await scene({ keyed: [refusing('INVALID_ARGUMENT', text)] });
  await assert.rejects(bucket.putMany('ada', 'Friends', friends()), (error: unknown) => error instanceof RingError && error.code === 'INVALID_ARGUMENT' && error.message === text);
});
