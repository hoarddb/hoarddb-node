// SPDX-License-Identifier: Apache-2.0
//
// The batch: the RING_BATCH request of the queued operations, the frames a Send cuts them into, the
// answers in queue order, and the rules a second Send keeps. The Go driver's Batch
// (clients/go/ring/batch.go and its tests) is the reference.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ConnectionError, InvalidArgumentError } from '../../src/errors.js';
import type { RingBatchBucket } from '../../src/ring/bucket.js';
import { RingBucket } from '../../src/ring/bucket.js';
import { writeCanonical } from '../../src/ring/canonical.js';
import { CODES } from '../../src/ring/constants.js';
import { RingError } from '../../src/ring/errors.js';
import { encodeRingBatch } from '../../src/ring/keyed.js';
import { writeOutcomeOf } from '../../src/ring/outcome.js';
import { Op } from '../../src/wire/opcodes.js';
import { writeOf } from '../helpers/ring-keyed-rows.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { bytesToHex } from '../helpers/vectors.js';
import { describing, useDocScenes, USER_FIELDS, type Answer } from '../helpers/ring-doc-scene.js';
import { RING_REPLY } from '../helpers/ring-server.js';
import { applyingEach, answeringAt, batchCountOf, refusedAnswer } from '../helpers/ring-batch-answers.js';
import { useRouteScenes } from '../helpers/ring-route-scene.js';

const scene = useDocScenes();
const routeScene = useRouteScenes();
const inputs = loadRingInputs();
const batchRows = inputs.rows.filter((row) => row.opcode === 224);

const codeOf = (name: string): number => (CODES.find((code) => code.name === name) as { value: number }).value;

/** The describe answer with declaration version `decl`. */
const describingAt = (decl: number): Answer => (frame, on) =>
  on.reply(RING_REPLY, frame.requestId, writeCanonical('adminBucketReplyDoc', { cmd: 'describe_bucket', bucket_id: '1f4a2c9b7de30015', state: 'active', decl_version: decl, schema_version_seen: 1, fields: USER_FIELDS }));

/** The refusal of a whole batch frame, with a write_outcome word when `word` is given. */
const refusingWhole = (code: string, message: string, word?: string): Answer => (frame, on) =>
  on.reply(Op.ERROR, frame.requestId, writeCanonical('ringErrorDoc', word === undefined ? { code: codeOf(code), message } : { code: codeOf(code), message, write_outcome: word }));

test('every batch row of the corpus encodes to its bytes', () => {
  assert.equal(batchRows.length, 7, 'the batch rows of ring-inputs.json');
  for (const row of batchRows) {
    const input = row.input as { prologue: { epoch: number; state_seq: number; deadline_ms: number }; ops: Record<string, unknown>[] };
    const request = {
      prologue: { epoch: input.prologue.epoch, stateSeq: input.prologue.state_seq, deadlineMs: input.prologue.deadline_ms },
      ops: input.ops.map((op) => writeOf(op)),
    };
    assert.equal(bytesToHex(encodeRingBatch(request)), row.payload_hex, row.row);
  }
});

test('a Send sends one frame of the queued operations and answers each in queue order', async () => {
  const { client, bucket, batchFrames, batchBodies } = await scene({ batch: [applyingEach()] });
  const batch = client.newBatch();
  const users = bucket.in(batch);
  for (const id of ['ada', 'bob']) await users.upsert(id, { Name: id });
  assert.equal(batch.len(), 2);
  const sent = await batch.send();
  assert.equal(sent.outcome, 'ok');
  assert.deepEqual(sent.answers.map((answer) => answer.write.outcome), ['applied', 'applied']);
  assert.equal(batchFrames().length, 1);
  assert.equal(batchCountOf(batchFrames()[0]?.payload as Uint8Array), 2);
  assert.ok((batchBodies()[0] as Uint8Array).length > 0);
});

test('a second Send sends the same frame under the same request id', async () => {
  const { client, bucket, batchFrames } = await scene({ batch: [applyingEach(), applyingEach()] });
  const batch = client.newBatch();
  await bucket.in(batch).upsert('ada', { Name: 'Ada' });
  await batch.send();
  await batch.send();
  const frames = batchFrames();
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0]?.requestId, frames[1]?.requestId);
});

test('600 operations go as frames of 255, 255 and 90, each with its own request id', async () => {
  const { client, bucket, batchFrames } = await scene({ batch: [applyingEach(), applyingEach(), applyingEach()] });
  const batch = client.newBatch();
  const users = bucket.in(batch);
  for (let at = 0; at < 600; at += 1) await users.upsert(`u${at}`, { Name: 'x' });
  const sent = await batch.send();
  assert.equal(sent.answers.length, 600);
  const counts = batchFrames().map((frame) => batchCountOf(frame.payload)).sort((left, right) => left - right);
  assert.deepEqual(counts, [90, 255, 255]);
  assert.equal(new Set(batchFrames().map((frame) => bytesToHex(frame.requestId))).size, 3, 'each frame needs an id of its own');
});

test('a batch that needs more than one frame refuses a requestId before a byte goes out', async () => {
  const { client, bucket, batchFrames } = await scene();
  const batch = client.newBatch();
  const users = bucket.in(batch);
  for (let at = 0; at < 256; at += 1) await users.upsert(`u${at}`, { Name: 'x' });
  await assert.rejects(batch.send({ requestId: client.nextRequestId() }), (error: unknown) => error instanceof InvalidArgumentError && /one frame/.test(error.message) && /255/.test(error.message));
  assert.equal(batchFrames().length, 0);
});

test('a read on a bucket made with in is refused, and so are requestId and writeDeadlineMs on one operation', async () => {
  const { client, bucket, batchFrames, describes } = await scene();
  const batch = client.newBatch();
  const users = bucket.in(batch);
  await assert.rejects(users.get('ada'), (error: unknown) => error instanceof InvalidArgumentError && /writes only/.test(error.message));
  await assert.rejects(users.upsert('ada', { Name: 'Ada' }, { requestId: client.nextRequestId() }), (error: unknown) => error instanceof InvalidArgumentError && /requestId/.test(error.message));
  await assert.rejects(users.upsert('ada', { Name: 'Ada' }, { writeDeadlineMs: 100 }), (error: unknown) => error instanceof InvalidArgumentError && /writeDeadlineMs/.test(error.message));
  assert.equal(batch.len(), 0);
  assert.equal(batchFrames().length, 0);
  assert.equal(describes(), 1, 'the refused read learned the header before it was refused');
});

test('a get-many that names a bucket made with in is refused, because a batch carries writes only', async () => {
  const { client, bucket } = await scene();
  const users = bucket.in(client.newBatch());
  // The type already refuses this key; the call is here for the JavaScript caller, who has no types to stop at.
  const key = { bucket: users as unknown as RingBucket, id: 'ada' };
  await assert.rejects(client.getMany([key]), (error: unknown) => error instanceof InvalidArgumentError && /writes only/.test(error.message));
});

test('a queued pop or take answers nothing and its element comes back in the answer', async () => {
  const { client, bucket } = await scene({ batch: [applyingEach()] });
  const batch = client.newBatch();
  const users = bucket.in(batch);
  await users.pop('ada', 'Purchases');
  await users.take('ada', 'Friends', 'grace');
  await users.upsert('ada', { Name: 'Ada' });
  const sent = await batch.send();
  assert.equal(sent.answers.length, 3);
  assert.deepEqual(sent.answers[0]?.elements, []);
  assert.equal(sent.answers[0]?.found, false);
});

/** Whether `A` and `B` are the same type: assignable both ways, so a widened one is not mistaken for either. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

test('a plain pop and take answer bytes, and a batch-bound pop and take answer nothing', () => {
  const element: Same<Awaited<ReturnType<RingBucket['pop']>>, Uint8Array> = true;
  const keyed: Same<Awaited<ReturnType<RingBucket['take']>>, Uint8Array> = true;
  const queuedElement: Same<Awaited<ReturnType<RingBatchBucket['pop']>>, void> = true;
  const queuedKeyed: Same<Awaited<ReturnType<RingBatchBucket['take']>>, void> = true;
  assert.deepEqual([element, keyed, queuedElement, queuedKeyed], [true, true, true, true]);
});

test('a refused operation is that answer alone and does not stop the others', async () => {
  const refusal = refusedAnswer(codeOf('FIELD_TYPE'), 'field Purchases is a store');
  const { client, bucket } = await scene({ batch: [answeringAt(1, refusal)] });
  const batch = client.newBatch();
  const users = bucket.in(batch);
  for (const id of ['ada', 'bob', 'cleo']) await users.upsert(id, { Name: id });
  const sent = await batch.send();
  assert.equal(sent.outcome, 'partial');
  assert.equal(sent.answers[0]?.error, undefined);
  assert.ok(sent.answers[1]?.error instanceof RingError && sent.answers[1]?.error?.message === 'field Purchases is a store');
  assert.equal(sent.answers[2]?.error, undefined);
});

test('an SCHEMA_NOT_CURRENT answer describes the bucket again and resends the whole frame under its id', async () => {
  const moved = refusedAnswer(codeOf('SCHEMA_NOT_CURRENT'), "the bucket's schema moved");
  const { client, bucket, batchFrames, describes } = await scene({ admin: [describingAt(2)], batch: [answeringAt(1, moved), applyingEach()] });
  const batch = client.newBatch();
  const users = bucket.in(batch);
  for (const id of ['ada', 'bob']) await users.upsert(id, { Name: id });
  const sent = await batch.send();
  assert.equal(sent.outcome, 'ok');
  const frames = batchFrames();
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0]?.requestId, frames[1]?.requestId);
  assert.equal(describes(), 2, 'the header was learned again before the second send');
});

test('a frame the node refuses whole with UNAVAILABLE not_applied is sent again under its id', async () => {
  const { client, bucket, batchFrames } = await scene({ batch: [refusingWhole('UNAVAILABLE', 'a copy is down', 'not_applied'), applyingEach()] });
  const batch = client.newBatch();
  await bucket.in(batch).upsert('ada', { Name: 'Ada' });
  const sent = await batch.send();
  assert.equal(sent.outcome, 'ok');
  assert.equal(batchFrames().length, 2);
  assert.deepEqual(batchFrames()[0]?.requestId, batchFrames()[1]?.requestId);
});

test('a frame the node refuses whole with another refusal is that failure and no answer', async () => {
  const { client, bucket } = await scene({ batch: [refusingWhole('INVALID_ARGUMENT', 'the batch did not decode')] });
  const batch = client.newBatch();
  await bucket.in(batch).upsert('ada', { Name: 'Ada' });
  await assert.rejects(batch.send(), (error: unknown) => error instanceof RingError && error.code === 'INVALID_ARGUMENT' && error.message === 'the batch did not decode');
});

test('an operation queued after a Send joins its owner’s frame while it has room and keeps the frame id', async () => {
  const { client, bucket, batchFrames } = await scene({ batch: [applyingEach(), applyingEach()] });
  const batch = client.newBatch();
  const users = bucket.in(batch);
  await users.upsert('ada', { Name: 'Ada' });
  await batch.send();
  await users.upsert('bob', { Name: 'Bob' });
  const sent = await batch.send();
  assert.equal(sent.answers.length, 2);
  const frames = batchFrames();
  assert.equal(frames.length, 2);
  assert.equal(batchCountOf(frames[1]?.payload as Uint8Array), 2);
  assert.deepEqual(frames[1]?.requestId, frames[0]?.requestId);
});

test('an operation queued after a Send into a full frame starts a frame of its own', async () => {
  const { client, bucket, batchFrames } = await scene({ batch: [applyingEach(), applyingEach(), applyingEach()] });
  const batch = client.newBatch();
  const users = bucket.in(batch);
  for (let at = 0; at < 255; at += 1) await users.upsert(`u${at}`, { Name: 'x' });
  await batch.send();
  await users.upsert('u255', { Name: 'x' });
  const sent = await batch.send();
  assert.equal(sent.answers.length, 256);
  const frames = batchFrames();
  assert.equal(frames.length, 3);
  assert.equal(batchCountOf(frames[1]?.payload as Uint8Array), 255);
  assert.equal(batchCountOf(frames[2]?.payload as Uint8Array), 1);
  assert.notDeepEqual(frames[2]?.requestId, frames[1]?.requestId);
});

test('a Batch that was sent refuses another requestId, because a resend must keep the id it was sent under', async () => {
  const { client, bucket } = await scene({ batch: [applyingEach()] });
  const batch = client.newBatch();
  await bucket.in(batch).upsert('ada', { Name: 'Ada' });
  await batch.send();
  await assert.rejects(batch.send({ requestId: client.nextRequestId() }), (error: unknown) => error instanceof InvalidArgumentError && /already sent under request id/.test(error.message));
});

test('a queued operation names a missing field once, after the header is learned again', async () => {
  const { client, bucket, describes, batchFrames } = await scene({ admin: [describing(USER_FIELDS)] });
  const batch = client.newBatch();
  const users = bucket.in(batch);
  await assert.rejects(users.insert('ada', { Ghost: 1 }), (error: unknown) => error instanceof RingError && error.code === 'FIELD_TYPE' && /Ghost/.test(error.message));
  assert.equal(batch.len(), 0);
  assert.equal(describes(), 2);
  assert.equal(batchFrames().length, 0);
});

test('one frame goes to each owner of the queued documents, in the caller’s order', async () => {
  const routing = await routeScene();
  const ofA = routing.keysOwnedBy('node-a', 3);
  const ofC = routing.keysOwnedBy('node-c', 3);
  const all: string[] = [];
  for (let at = 0; at < 3; at += 1) all.push(ofA[at] as string, ofC[at] as string);
  const batch = routing.client.newBatch();
  const bucket = routing.client.bucket('app', 'User').in(batch);
  for (const id of all) await bucket.upsert(id, { Name: id });
  const sent = await batch.send();
  assert.equal(sent.outcome, 'ok');
  assert.equal(sent.answers.length, 6);
  assert.deepEqual(routing.batchesAt('node-a').map((seen) => seen.ids), [ofA]);
  assert.deepEqual(routing.batchesAt('node-c').map((seen) => seen.ids), [ofC]);
  assert.equal(routing.batchesAt('node-b').length, 0);
  const a = routing.batchesAt('node-a')[0];
  const c = routing.batchesAt('node-c')[0];
  assert.ok(a !== undefined && c !== undefined);
  assert.notDeepEqual(a.requestId, c.requestId);
});

// ---- a frame that was sent and lost -------------------------------------------------------------

/** A node that takes the frame and never answers it. */
const holding: Answer = () => undefined;
/** A node that takes the frame and closes the connection under it. */
const closing: Answer = (_frame, on) => on.destroy();

test('a one-frame batch whose connection ended after it was sent says its outcome is unknown', async () => {
  const { client, bucket } = await scene({ batch: [closing], client: { poolSize: 1 } });
  const batch = client.newBatch();
  await (bucket.in(batch) as RingBatchBucket).upsert('ada', { Name: 'Ada' });
  await assert.rejects(batch.send(), (error: unknown) => {
    assert.ok(error instanceof ConnectionError, `a connection error, got ${String(error)}`);
    assert.equal(error.writeOutcome, 'unknown', 'the frame was written, so it may have been applied');
    return true;
  });
});

test('a split batch whose sent frames were lost says its outcome is unknown, on the failure and on each operation', async () => {
  const { client, bucket, batchFrames } = await scene({ batch: [holding, closing], client: { poolSize: 1 } });
  const batch = client.newBatch();
  const users = bucket.in(batch) as RingBatchBucket;
  for (let at = 0; at < 300; at += 1) await users.upsert(`u${at}`, { Name: 'x' });
  await assert.rejects(batch.send(), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(batchFrames().length, 2, 'both frames reached the node');
    assert.equal((error as AggregateError & { writeOutcome?: string }).writeOutcome, 'unknown', 'a frame that was sent may have been applied');
    assert.equal(writeOutcomeOf(error), 'unknown');
    const { result } = error as AggregateError & { result: { answers: { error?: unknown }[] } };
    assert.ok(result.answers.every((answer) => writeOutcomeOf(answer.error) === 'unknown'));
    return true;
  });
});
