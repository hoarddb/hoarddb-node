// SPDX-License-Identifier: Apache-2.0
//
// The lease verbs of a RingBucket (claim, ack, release, extend) and the lease_get read, over a fake ring
// node. Each verb sends the frame the frozen vector row names, compared byte for byte after the 20-byte
// prologue. The rest is what a caller gets back (an expired or unknown lease is an answer, not an error),
// the checks that save a round trip, and the repeat rule of each verb as the Go driver has it: a claim is
// sent again once after an admission refusal and never blindly, the other three until the caller's deadline.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError } from '../../src/errors.js';
import { RingError, refusalOf } from '../../src/ring/errors.js';
import { UnknownOutcomeError, declaredUnknownOutcome } from '../../src/ring/outcome.js';
import { bytesToHex } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { document, stringElement } from '../helpers/raw-bson.js';
import { answering, refusing, useDocScenes, type Answer } from '../helpers/ring-doc-scene.js';
import { useRouteScenes } from '../helpers/ring-route-scene.js';

const scene = useDocScenes();
const routes = useRouteScenes();
const inputs = loadRingInputs();

const LEASE = new Uint8Array(16).fill(0x5c);
const ZERO_LEASE = new Uint8Array(16);
const book = document(stringElement('Item', 'book'));

function rowBody(name: string): string {
  const row = inputs.rows.find((candidate) => candidate.row === name);
  assert.ok(row !== undefined, `the vector row "${name}" exists`);
  return row.payload_hex.slice(40);
}

const refusedWith = (pattern: RegExp) => (error: unknown): boolean => error instanceof InvalidArgumentError && pattern.test(error.message) && /Nothing was sent/.test(error.message);
const hexId = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

// ---- the frames the vectors name ----------------------------------------------------------------------

test('claim sends the frame of the row "ring lease: claim" and returns the lease and its messages', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ write_outcome: 'applied', copies_confirmed: 1, elements: [book, book], lease: LEASE })] });
  const lease = await bucket.claim('ada', 'Purchases', 2);
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring lease: claim'));
  assert.deepEqual(Array.from(lease.id), Array.from(LEASE));
  assert.equal(lease.elements.length, 2);
  assert.deepEqual(Array.from(lease.elements[0] as Uint8Array), Array.from(book));
  assert.equal(lease.result.outcome, 'applied');
});

test('ack sends the frame of the row "ring lease: ack"; the answer carries no found, so live is false', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ write_outcome: 'applied' })] });
  const change = await bucket.ack('ada', 'Purchases', LEASE);
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring lease: ack'));
  assert.equal(change.live, false);
  assert.equal(change.result.outcome, 'applied');
});

test('release sends the frame of the row "ring lease: release" and says the lease was live', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ write_outcome: 'applied', found: true })] });
  const change = await bucket.release('ada', 'Purchases', LEASE);
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring lease: release'));
  assert.equal(change.live, true);
});

test('extend sends the frame of the row "ring lease: extend" and says the lease was live', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ write_outcome: 'applied', found: true })] });
  const change = await bucket.extend('ada', 'Purchases', LEASE, 30000);
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring lease: extend'));
  assert.equal(change.live, true);
});

test('leaseGet sends the frame of the row "ring lease: lease_get" and returns the messages the lease holds', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ found: true, elements: [book, book], lease: LEASE })] });
  const read = await bucket.leaseGet('ada', 'Purchases', LEASE);
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring lease: lease_get'));
  assert.equal(read.found, true);
  assert.equal(read.elements.length, 2);
});

// ---- what a caller gets back --------------------------------------------------------------------------

test('a claim of an empty store gives the zero lease and no messages', async () => {
  const { bucket } = await scene({ keyed: [answering({ write_outcome: 'applied' })] });
  const lease = await bucket.claim('ada', 'Purchases', 5);
  assert.deepEqual(Array.from(lease.id), Array.from(ZERO_LEASE));
  assert.deepEqual(lease.elements, []);
});

test('a lease that is expired or unknown is an answer and not an error: release and extend say live false, leaseGet says found false', async () => {
  const { bucket } = await scene({ keyed: [answering({ write_outcome: 'applied', found: false }), answering({ write_outcome: 'applied', found: false }), answering({ found: false })] });
  assert.equal((await bucket.release('ada', 'Purchases', LEASE)).live, false);
  assert.equal((await bucket.extend('ada', 'Purchases', LEASE, 5000)).live, false);
  const read = await bucket.leaseGet('ada', 'Purchases', LEASE);
  assert.equal(read.found, false);
  assert.deepEqual(read.elements, []);
});

test('a lease the server refuses outright (permission, a store that is not a queue) comes back as the server\'s refusal', async () => {
  const { bucket } = await scene({ keyed: [refusing('PERMISSION_DENIED', 'no role')] });
  await assert.rejects(bucket.claim('ada', 'Purchases', 1), (error: unknown) => error instanceof RingError && error.code === 'PERMISSION_DENIED');
});

// ---- the checks before a byte goes out ----------------------------------------------------------------

test('a claim of fewer than 1 or more than 65535 messages, or of a fraction, is refused and nothing is sent', async () => {
  const { bucket, keyed } = await scene({ admin: [] });
  for (const count of [0, -1, 65536, 1.5, Number.NaN]) {
    await assert.rejects(bucket.claim('ada', 'Purchases', count), refusedWith(/claim asks for .*ask for 1 to 65535/), `count ${count}`);
  }
  assert.equal(keyed().length, 0);
});

test('an extend of less than 1000 or more than 3600000 milliseconds is refused and nothing is sent', async () => {
  const { bucket, keyed } = await scene({ admin: [] });
  for (const ms of [0, 999, 3_600_001, 2000.5]) {
    await assert.rejects(bucket.extend('ada', 'Purchases', LEASE, ms), refusedWith(/extend asks for .*1000 to 3600000/), `ms ${ms}`);
  }
  assert.equal(keyed().length, 0);
});

test('a lease id that is not 16 bytes is refused, naming the claim that returns one', async () => {
  const { bucket, keyed } = await scene({ admin: [] });
  for (const call of [() => bucket.ack('ada', 'Purchases', new Uint8Array(15)), () => bucket.release('ada', 'Purchases', new Uint8Array(0)), () => bucket.extend('ada', 'Purchases', new Uint8Array(17), 5000), () => bucket.leaseGet('ada', 'Purchases', new Uint8Array(8))]) {
    await assert.rejects(call(), refusedWith(/lease id is 16 bytes.*claim returns/));
  }
  assert.equal(keyed().length, 0);
});

test('a leaseGet of the zero lease a claim of nothing returns is refused, saying to claim first', async () => {
  const { bucket, keyed } = await scene({ admin: [] });
  await assert.rejects(bucket.leaseGet('ada', 'Purchases', ZERO_LEASE), refusedWith(/all zeros.*claim first/));
  assert.equal(keyed().length, 0);
});

test('a lease verb on a hashStore or a heapStore field is refused naming the fields that do fit', async () => {
  const { bucket, keyed } = await scene({ admin: [] });
  await assert.rejects(bucket.claim('ada', 'Friends', 1), refusedWith(/Friends is a hashStore, not a fifoStore or lifoStore.*claim leases/));
  await assert.rejects(bucket.ack('ada', 'Jobs', LEASE), refusedWith(/Jobs is a heapStore, not a fifoStore or lifoStore/));
  assert.equal(keyed().length, 0);
});

test('a lease the caller changes after the call does not change the frame it sent', async () => {
  const { bucket, bodies } = await scene({ keyed: [answering({ write_outcome: 'applied' })] });
  const mine = new Uint8Array(LEASE);
  await bucket.ack('ada', 'Purchases', mine);
  mine.fill(1);
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring lease: ack'));
});

// ---- the repeat rule of each verb ---------------------------------------------------------------------

const sentIds = (frames: { opcode: number; requestId: Uint8Array }[]): string[] => frames.filter((frame) => frame.opcode === 220).map((frame) => hexId(frame.requestId));

test('a claim refused LEASE_LAPSED is sent again once under the same request id, and the answer of the second send is the result', async () => {
  const { bucket, frames } = await scene({ keyed: [refusing('LEASE_LAPSED', 'electing'), answering({ write_outcome: 'applied', elements: [book], lease: LEASE })] });
  const requestId = bucket.client.nextRequestId();
  const lease = await bucket.claim('ada', 'Purchases', 1, { requestId });
  assert.equal(lease.elements.length, 1);
  assert.deepEqual(sentIds(frames), [hexId(requestId), hexId(requestId)]);
});

test('a claim refused LEASE_LAPSED twice is refused to the caller: a claim is not sent again and again', async () => {
  const { bucket, frames } = await scene({ keyed: [refusing('LEASE_LAPSED', 'electing'), refusing('LEASE_LAPSED', 'still electing')] });
  await assert.rejects(bucket.claim('ada', 'Purchases', 1), (error: unknown) => error instanceof RingError && error.code === 'LEASE_LAPSED' && /still electing/.test(error.message));
  assert.equal(sentIds(frames).length, 2);
});

test('a claim refused STOPPING is sent again as often as the deadline allows, because nothing was written', async () => {
  const { bucket, frames } = await scene({ keyed: [refusing('STOPPING', 'a'), refusing('STOPPING', 'b'), answering({ write_outcome: 'applied', lease: LEASE })] });
  const lease = await bucket.claim('ada', 'Purchases', 1);
  assert.deepEqual(Array.from(lease.id), Array.from(LEASE));
  assert.equal(new Set(sentIds(frames)).size, 1, 'one request id');
  assert.equal(sentIds(frames).length, 3);
});

test('a claim refused UNAVAILABLE with no word of the outcome is not sent again, and ends as an unknown outcome that wraps the refusal', async () => {
  const { bucket, frames } = await scene({ keyed: [refusing('UNAVAILABLE', 'the owner is not synced')] });
  await assert.rejects(bucket.claim('ada', 'Purchases', 1), (error: unknown) => error instanceof UnknownOutcomeError && declaredUnknownOutcome(error) && refusalOf(error)?.code === 'UNAVAILABLE');
  assert.equal(sentIds(frames).length, 1);
});

const UNTIL_DEADLINE: [string, (b: import('../../src/ring/bucket.js').RingBucket, requestId: Uint8Array) => Promise<unknown>][] = [
  ['ack', (b, requestId) => b.ack('ada', 'Purchases', LEASE, { requestId })],
  ['release', (b, requestId) => b.release('ada', 'Purchases', LEASE, { requestId })],
  ['extend', (b, requestId) => b.extend('ada', 'Purchases', LEASE, 5000, { requestId })],
  ['leaseGet', (b, requestId) => b.leaseGet('ada', 'Purchases', LEASE, { requestId })],
];

for (const [name, call] of UNTIL_DEADLINE) {
  test(`${name} refused LEASE_LAPSED and UNAVAILABLE again and again is sent again under the same id until it is answered`, async () => {
    const script: Answer[] = [refusing('LEASE_LAPSED', 'a'), refusing('UNAVAILABLE', 'b'), refusing('LEASE_LAPSED', 'c'), answering({ write_outcome: 'applied', found: true })];
    const { bucket, frames } = await scene({ keyed: script });
    const requestId = bucket.client.nextRequestId();
    await call(bucket, requestId);
    assert.deepEqual(sentIds(frames), [1, 2, 3, 4].map(() => hexId(requestId)));
  });
}

test('a refusal that does not pass by itself is returned at once for every lease verb', async () => {
  for (const [name, call] of UNTIL_DEADLINE) {
    const { bucket, frames } = await scene({ keyed: [refusing('OWNER_DOWN', 'down')] });
    await assert.rejects(call(bucket, bucket.client.nextRequestId()), (error: unknown) => error instanceof RingError && error.code === 'OWNER_DOWN', name);
    assert.equal(sentIds(frames).length, 1, name);
  }
});

// ---- the resend of a lost reply (C2) ------------------------------------------------------------------

/** Closes the connection under the first lone keyed frame of node-c and answers the next as the scene's default does. */
function closeFirst(): { onKeyed: (member: string, request: unknown, frame: unknown, on: { destroy(): void }) => boolean } {
  let seen = 0;
  return {
    onKeyed: (member, _request, _frame, on) => {
      if (member !== 'node-c') return false;
      seen += 1;
      if (seen > 1) return false;
      on.destroy();
      return true;
    },
  };
}

for (const [name, call] of [
  ['claim', (b: import('../../src/ring/bucket.js').RingBucket, id: string, requestId: Uint8Array) => b.claim(id, 'Purchases', 1, { requestId })],
  ['ack', (b: import('../../src/ring/bucket.js').RingBucket, id: string, requestId: Uint8Array) => b.ack(id, 'Purchases', LEASE, { requestId })],
] as const) {
  test(`a ${name} whose connection ended after it was sent is sent once more to the same owner under the same id`, async () => {
    const s = await routes(closeFirst() as never);
    const [id] = s.keysOwnedBy('node-c', 1);
    await s.client.topology().then((topology) => s.client.holdView(topology));
    const requestId = s.client.nextRequestId();
    await call(s.client.bucket('app', 'User'), id as string, requestId);
    assert.deepEqual(s.keyedAt('node-c').map((seen) => hexId(seen.requestId)), [hexId(requestId), hexId(requestId)]);
  });
}

test('a claim whose resend is lost too is an unknown outcome that names the request id to retry with', async () => {
  const s = await routes({ onKeyed: (member, _request, _frame, on) => { if (member !== 'node-c') return false; on.destroy(); return true; } });
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.topology().then((topology) => s.client.holdView(topology));
  const requestId = s.client.nextRequestId();
  await assert.rejects(s.client.bucket('app', 'User').claim(id as string, 'Purchases', 1, { requestId }), (error: unknown) => error instanceof UnknownOutcomeError && new RegExp(hexId(requestId)).test(error.message));
});
