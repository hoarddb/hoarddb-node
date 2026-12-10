// SPDX-License-Identifier: Apache-2.0
//
// Retries (unit 12): what a lone keyed call sends again, held against a fake cluster of three members. The
// pure rule (repeat kinds, which refusals pass, the backoff) is held by ring-repeat.test.ts; this file holds
// the one resend of a lone write whose connection ended (the C2 rule: the same id, once, to the same node,
// never after the caller's deadline), the refusals that must not be sent again, and noResend.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CODES } from '../../src/ring/constants.js';
import { UnknownOutcomeError, declaredUnknownOutcome } from '../../src/ring/outcome.js';
import { refusalOf } from '../../src/ring/errors.js';
import { Op } from '../../src/wire/opcodes.js';
import { document, element, int32, stringElement } from '../helpers/raw-bson.js';
import { useRouteScenes, type RouteScene } from '../helpers/ring-route-scene.js';

const scene = useRouteScenes();
const codeOf = (name: string): number => (CODES.find((code) => code.name === name) as { value: number }).value;
const hexId = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const refuse = (code: string, message: string) => (frameId: Uint8Array, on: { reply(opcode: number, id: Uint8Array, payload: Uint8Array): void }): void =>
  on.reply(Op.ERROR, frameId, document(element(0x10, 'code', int32(codeOf(code))), stringElement('message', message)));
const idsAt = (s: RouteScene, member: string): string[] => s.keyedAt(member).map((seen) => hexId(seen.requestId));
const total = (s: RouteScene): number => ['node-a', 'node-b', 'node-c'].reduce((sum, member) => sum + s.keyedAt(member).length, 0);

/** Closes the connection under the first lone keyed frame of node-c and answers the next as the scene's default does (applied). */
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

/** Closes the connection under the first lone keyed frame of node-c and refuses every later one with `code`. */
function closeFirstThenRefuse(code: string): { onKeyed: (member: string, request: unknown, frame: { requestId: Uint8Array }, on: never) => boolean } {
  let seen = 0;
  return {
    onKeyed: (member, _request, frame, on) => {
      if (member !== 'node-c') return false;
      seen += 1;
      if (seen === 1) {
        (on as { destroy(): void }).destroy();
        return true;
      }
      refuse(code, 'the scene refuses the resend')(frame.requestId, on as never);
      return true;
    },
  };
}

async function ready(options: Parameters<typeof scene>[0]): Promise<{ s: RouteScene; id: string }> {
  const s = await scene(options);
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.topology().then((topology) => s.client.holdView(topology));
  return { s, id: id as string };
}

test('a lost reply is resent once with the same id: a lone write whose connection ended is sent again to the same owner and succeeds', async () => {
  const { s, id } = await ready(closeFirst() as never);
  const requestId = s.client.nextRequestId();
  const result = await s.client.bucket('app', 'User').insert(id, { Name: 'Ada' }, { requestId });
  assert.equal(result.outcome, 'applied');
  assert.deepEqual(idsAt(s, 'node-c'), [hexId(requestId), hexId(requestId)], 'the lost send and its one resend, under the one id');
  assert.equal(total(s), 2, 'the resend goes to the same owner and to no other copy');
});

test('a lost reply is resent once for a store verb too, and a second lost reply ends in the unknown-outcome error that names the id', async () => {
  const { s, id } = await ready({ onKeyed: (member, _request, _frame, on) => { if (member !== 'node-c') return false; on.destroy(); return true; } });
  const requestId = s.client.nextRequestId();
  await assert.rejects(s.client.bucket('app', 'User').push(id, 'Purchases', { Item: 'book', Qty: 1 }, { requestId }), (error: unknown) => {
    assert.ok(error instanceof UnknownOutcomeError && declaredUnknownOutcome(error));
    assert.match(error.message, new RegExp(`request id ${hexId(requestId)}`));
    return true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50)); // a third send, if there were one, would have arrived by now
  assert.deepEqual(idsAt(s, 'node-c'), [hexId(requestId), hexId(requestId)], 'two sends, never three');
  assert.equal(total(s), 2);
});

for (const code of ['NO_QUORUM', 'DECL_UNAVAILABLE', 'LEASE_LAPSED', 'STOPPING', 'NOT_OWNER', 'STALE_EPOCH', 'UNAVAILABLE', 'OWNER_DOWN']) {
  test(`a refused resend after a lost send is an unknown outcome that wraps the ${code} refusal, and is never sent a third time`, async () => {
    const { s, id } = await ready(closeFirstThenRefuse(code) as never);
    const requestId = s.client.nextRequestId();
    await assert.rejects(s.client.bucket('app', 'User').insert(id, { Name: 'Ada' }, { requestId }), (error: unknown) => {
      assert.ok(error instanceof UnknownOutcomeError && declaredUnknownOutcome(error), 'the first send may have been applied');
      assert.equal(refusalOf(error)?.code, code, 'the refusal stays reachable inside it');
      return true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(s.keyedAt('node-c').length, 2, 'the lost send and its one resend');
  });
}

test('a write is not resent after the caller cancelled: the call ends with the one send', async () => {
  const controller = new AbortController();
  const { s, id } = await ready({ onKeyed: (member, _request, _frame, on) => { if (member !== 'node-c') return false; controller.abort(); on.destroy(); return true; } });
  await assert.rejects(s.client.bucket('app', 'User').insert(id, { Name: 'Ada' }, { signal: controller.signal }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(total(s), 1, 'no resend after the call ended');
});

test('a write nobody answers before the request timeout is sent once', async () => {
  const { s, id } = await ready({ client: { requestTimeoutMs: 300 }, onKeyed: (member) => member === 'node-c' });
  await assert.rejects(s.client.bucket('app', 'User').insert(id, { Name: 'Ada' }));
  assert.equal(total(s), 1, 'no resend after the timeout');
});

test('noResend sends a write whose connection ended once, and says the outcome is unknown', async () => {
  const { s, id } = await ready({ client: { noResend: true }, ...(closeFirst() as object) });
  await assert.rejects(s.client.bucket('app', 'User').insert(id, { Name: 'Ada' }), (error: unknown) => error instanceof UnknownOutcomeError);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(total(s), 1);
});

test('noResend sends once whatever refusal comes: not even NO_QUORUM, which passes by itself, is followed by a second send', async () => {
  const { s, id } = await ready({ client: { noResend: true }, onKeyed: (member, _request, frame, on) => { if (member !== 'node-c') return false; refuse('NO_QUORUM', 'no quorum')(frame.requestId, on); return true; } });
  await assert.rejects(s.client.bucket('app', 'User').insert(id, { Name: 'Ada' }), (error: unknown) => refusalOf(error)?.code === 'NO_QUORUM');
  assert.equal(total(s), 1);
});

for (const code of ['NOT_OWNER', 'STALE_EPOCH', 'OWNER_DOWN', 'PERMISSION_DENIED', 'NOT_FOUND', 'INVALID_ARGUMENT']) {
  test(`${code} is not retried: the refusal comes back as it came, after one send`, async () => {
    const { s, id } = await ready({ onKeyed: (member, _request, frame, on) => { if (member !== 'node-c') return false; refuse(code, 'the scene refuses')(frame.requestId, on); return true; } });
    await assert.rejects(s.client.bucket('app', 'User').insert(id, { Name: 'Ada' }), (error: unknown) => refusalOf(error)?.code === code);
    assert.equal(total(s), 1, 'sent once');
  });
}

test('a write that would apply again (a push) answered UNAVAILABLE with no word is not retried', async () => {
  const { s, id } = await ready({ onKeyed: (member, _request, frame, on) => { if (member !== 'node-c') return false; refuse('UNAVAILABLE', 'not ready')(frame.requestId, on); return true; } });
  await assert.rejects(s.client.bucket('app', 'User').push(id, 'Purchases', { Item: 'book', Qty: 1 }));
  assert.equal(total(s), 1);
});

test('a refusal that passes by itself is sent again under the one id and stops at the deadline with the last refusal', async () => {
  const { s, id } = await ready({ client: { requestTimeoutMs: 400, backoffRandom: () => 0.05 }, onKeyed: (member, _request, frame, on) => { if (member !== 'node-c') return false; refuse('NO_QUORUM', 'no quorum')(frame.requestId, on); return true; } });
  await assert.rejects(s.client.bucket('app', 'User').insert(id, { Name: 'Ada' }), (error: unknown) => refusalOf(error)?.code === 'NO_QUORUM');
  const ids = idsAt(s, 'node-c');
  assert.ok(ids.length >= 2, `sent again, ${ids.length} sends`);
  assert.equal(new Set(ids).size, 1, 'every send under the one id');
});

test('the resend goes only to the node that heard the first send: when the plan now points elsewhere the write is an unknown outcome and the other copy is sent nothing', async () => {
  let holder: RouteScene | undefined;
  const { s, id } = await ready({ onKeyed: (member) => {
    if (member !== 'node-c') return false;
    // The owner's connection ends and the client learns the member is gone before it could resend.
    const pool = (holder as RouteScene).client.view?.pools.get('node-c') as { retire(id: string): void; noteDial(kind: 'failed'): void };
    pool.retire('node-c');
    pool.noteDial('failed');
    return true;
  } });
  holder = s;
  await assert.rejects(s.client.bucket('app', 'User').insert(id, { Name: 'Ada' }), (error: unknown) => error instanceof UnknownOutcomeError);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(s.keyedAt('node-c').length, 1, 'the one send');
  assert.equal(s.keyedAt('node-a').length + s.keyedAt('node-b').length, 0, 'a copy that might not hold the dedupe window is never sent the resend');
});
