// SPDX-License-Identifier: Apache-2.0
//
// Owner routing (unit 11): the client holds a view of the cluster, fetched when a call first needs it; a
// get-many sends one frame per owner (the keys sent as local are covered by copy holders); a lone keyed
// call, a read or a write, goes to the owner; a member the client cannot use is skipped for the next of the
// first RF names, then the dialled node; and a member the trust policy refuses is never sent a byte. What a
// call sends a second time is held to the K1 and K2 tables of GAP-48: a read goes again after a failed
// send, a write goes again only when no byte of it left, and a write that may have been read is never sent
// again here except by the C2 rule (the one resend of a lone write of unknown outcome, under the same id, to the
// same node: ring-retries.test.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CODES } from '../../src/ring/constants.js';
import { NotOwnerError } from '../../src/ring/errors.js';
import { UnknownOutcomeError, declaredUnknownOutcome } from '../../src/ring/outcome.js';
import { Op } from '../../src/wire/opcodes.js';
import { document, element, int32, stringElement } from '../helpers/raw-bson.js';
import { documentId, useRouteScenes } from '../helpers/ring-route-scene.js';
import { until } from '../helpers/ring-pool-rig.js';

const scene = useRouteScenes();
const codeOf = (name: string): number => (CODES.find((code) => code.name === name) as { value: number }).value;
const hexId = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const readIds = (frame: { request: { reads: { encodedId: Uint8Array }[] } }): string[] => frame.request.reads.map((read) => hexId(read.encodedId));
const refuse = (code: string, message: string) => (frameId: Uint8Array, on: { reply(opcode: number, id: Uint8Array, payload: Uint8Array): void }): void =>
  on.reply(Op.ERROR, frameId, document(element(0x10, 'code', int32(codeOf(code))), stringElement('message', message)));
const loginsAt = (s: Awaited<ReturnType<typeof scene>>, member: string): number => s.cluster.byId(member).ring.logins.count;

// ---- the held view ----------------------------------------------------------------------------------

test('the view is fetched by the first get-many of 2 keys or more, once, and nothing is dialled to a member that is sent no key', async () => {
  const s = await scene();
  assert.equal(s.client.view, undefined, 'a client holds no view until a call routes');
  const ids = [...s.keysOwnedBy('node-a', 5), ...s.keysOwnedBy('node-c', 5)];
  await s.client.bucket('app', 'User').getMany(ids);
  assert.equal(s.topologyRequests(), 1);
  assert.ok(s.client.view !== undefined, 'the view is held');
  await s.client.bucket('app', 'User').getMany(ids);
  assert.equal(s.topologyRequests(), 1, 'the second call uses the view held');
  assert.equal(loginsAt(s, 'node-b'), 0, 'node-b owns none of the keys and was not dialled');
});

test('the dialled address shares its member\'s pool', async () => {
  const s = await scene();
  await s.client.bucket('app', 'User').getMany(s.keysOwnedBy('node-a', 3));
  assert.equal(s.client.view?.pools.get('node-a'), s.client.homePool);
});

test('a get-many of one key fetches no topology and opens no connection to another member', async () => {
  const s = await scene();
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.bucket('app', 'User').getMany([id as string]);
  assert.equal(s.topologyRequests(), 0);
  assert.equal(loginsAt(s, 'node-c'), 0);
  assert.equal(s.getManyAt('node-a').length, 1);
  assert.equal(s.client.background.started, false, 'a client that never routes starts no background work');
});

test('a view fetch that fails is not tried again at once, and the calls go to the dialled node meanwhile', async () => {
  const s = await scene({ onTopology: (_member, frame, on) => { refuse('INVALID_ARGUMENT', 'no topology today')(frame.requestId, on); return true; } });
  const ids = [...s.keysOwnedBy('node-a', 4), ...s.keysOwnedBy('node-c', 4)];
  const first = await s.client.bucket('app', 'User').getMany(ids);
  const second = await s.client.bucket('app', 'User').getMany(ids);
  assert.ok([...first, ...second].every((result) => 'found' in result && result.found));
  assert.equal(s.topologyRequests(), 1, 'one request for two calls');
  assert.equal(s.getManyAt('node-a').length, 2, 'each call was one frame to the dialled node');
  assert.equal(s.getManyAt('node-c').length, 0);
});

// ---- get-many by owner and by copy holder -------------------------------------------------------------

test('a get-many is split by owner with no view held beforehand', async () => {
  const s = await scene();
  const ofA = s.keysOwnedBy('node-a', 10);
  const ofC = s.keysOwnedBy('node-c', 10);
  const results = await s.client.bucket('app', 'User').getMany(ofA.flatMap((id, at) => [id, ofC[at] as string]));
  assert.deepEqual(s.getManyAt('node-a').map(readIds), [ofA.map((id) => s.hexOf(id))]);
  assert.deepEqual(s.getManyAt('node-c').map(readIds), [ofC.map((id) => s.hexOf(id))]);
  assert.equal(s.getManyAt('node-b').length, 0);
  assert.equal(results.length, 20);
});

test('keys sent as local go to a copy holder with the local option, and fewer members cover them than own them', async () => {
  const s = await scene({ rf: 2 });
  const ids = ['node-a', 'node-b', 'node-c'].flatMap((member) => s.keysOwnedBy(member, 8));
  const results = await s.client.getMany(ids.map((id) => ({ bucket: s.client.bucket('app', 'User'), id, local: true })));
  assert.ok(results.every((result) => 'found' in result && result.found));
  const frames = ['node-a', 'node-b', 'node-c'].flatMap((member) => s.getManyAt(member));
  for (const frame of frames) {
    for (const read of frame.request.reads) {
      assert.equal(read.options?.local, true, 'the frame asks for a ready copy');
      const id = ids.find((candidate) => s.hexOf(candidate) === hexId(read.encodedId)) as string;
      assert.ok(s.copiesOf(id).includes(frame.member), `${id} went to ${frame.member}, a holder of its copies`);
    }
  }
  assert.equal(frames.reduce((sum, frame) => sum + frame.request.reads.length, 0), ids.length, 'every key was sent once');
  assert.equal(frames.length, 2, 'two members hold a copy of every slot at RF 2 over three members: two frames, not three');
});

test('a member that cannot be reached is skipped: its keys go to the second name of their copy set', async () => {
  const s = await scene();
  const ofA = s.keysOwnedBy('node-a', 10);
  const ofC = s.keysOwnedBy('node-c', 10);
  await s.stop('node-c');
  const results = await s.client.bucket('app', 'User').getMany([...ofA, ...ofC]);
  assert.ok(results.every((result) => 'found' in result && result.found), 'no key failed');
  const second = ofC.map((id) => s.copiesOf(id)[1]);
  assert.ok(second.every((member) => member === 'node-a'), 'at RF 2 over this rotation the second copy of every key of node-c is node-a');
  assert.equal(s.getManyAt('node-a').reduce((sum, frame) => sum + frame.request.reads.length, 0), 20);
  assert.equal(s.client.view?.pools.get('node-c')?.status, 'dead');
});

test('a member whose key is not pinned is never sent a byte of a request, and its keys are read through another node', async () => {
  const warnings: { code?: string }[] = [];
  const listener = (warning: { code?: string }): void => void warnings.push(warning);
  process.on('warning', listener);
  try {
    const s = await scene({ strangers: ['node-c'] });
    const ofA = s.keysOwnedBy('node-a', 6);
    const ofC = s.keysOwnedBy('node-c', 6);
    const results = await s.client.bucket('app', 'User').getMany([...ofA, ...ofC]);
    assert.ok(results.every((result) => 'found' in result && result.found));
    assert.equal(s.cluster.byId('node-c').frames.length, 0, 'node-c was sent no ring frame');
    assert.equal(s.cluster.byId('node-c').ring.server.totalBytesReceived() < 2048, true, 'the handshake was refused before any login');
    assert.equal(s.client.view?.pools.get('node-c')?.status, 'untrusted');
    // Once untrusted, a later call plans around it at once and says so once.
    await s.client.bucket('app', 'User').getMany([...ofA, ...ofC]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(warnings.filter((warning) => warning.code === 'HOARDDB_MEMBER_NOT_PINNED').length, 1, 'one warning for the client, naming the fix');
    assert.equal(s.cluster.byId('node-c').frames.length, 0);
  } finally {
    process.off('warning', listener);
  }
});

// ---- lone keyed calls (K1) ---------------------------------------------------------------------------------

test('a lone read goes to the owner of its key', async () => {
  const s = await scene();
  const [id] = s.keysOwnedBy('node-c', 1);
  const document = await s.client.bucket('app', 'User').get(id as string);
  assert.equal(documentId(document), s.hexOf('x'), 'the answer is the scene\'s');
  assert.equal(s.keyedAt('node-c').length, 1);
  assert.equal(s.keyedAt('node-a').length, 0);
  assert.equal(s.topologyRequests(), 1);
});

test('a lone write goes to the owner of its key, and so does a store verb', async () => {
  const s = await scene();
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.bucket('app', 'User').insert(id as string, { Name: 'Ada' });
  await s.client.bucket('app', 'User').push(id as string, 'Purchases', { sku: 1 });
  assert.equal(s.keyedAt('node-c').length, 2);
  assert.equal(s.keyedAt('node-a').length + s.keyedAt('node-b').length, 0);
});

test('a lone call with no view goes to the dialled node, and the failed fetch is not repeated for the next call', async () => {
  const s = await scene({ onTopology: (_member, frame, on) => { refuse('INVALID_ARGUMENT', 'no topology today')(frame.requestId, on); return true; } });
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.bucket('app', 'User').get(id as string);
  await s.client.bucket('app', 'User').get(id as string);
  assert.equal(s.keyedAt('node-a').length, 2);
  assert.equal(s.topologyRequests(), 1);
});

test('the view one call fetched serves the next, whatever it is: one topology request for a get-many and a lone call', async () => {
  const s = await scene();
  const ids = s.keysOwnedBy('node-c', 4);
  await s.client.bucket('app', 'User').getMany(ids);
  await s.client.bucket('app', 'User').get(ids[0] as string);
  assert.equal(s.topologyRequests(), 1);
  assert.equal(s.keyedAt('node-c').length, 1);
});

// ---- what a lone call sends twice (K2) ----------------------------------------------------------------------

test('K2 read, never sent: a member that cannot be dialled is skipped and the read goes once to the next copy', async () => {
  const s = await scene();
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.topology().then((topology) => s.client.holdView(topology));
  await s.stop('node-c');
  const document = await s.client.bucket('app', 'User').get(id as string);
  assert.equal(documentId(document), s.hexOf('x'));
  assert.equal(s.keyedAt('node-a').length, 1);
  assert.equal(s.client.view?.pools.get('node-c')?.status, 'dead', 'the owner was tried first, and its dial failed');
});

test('K2 write, never sent: no byte left, so the write goes once to the next copy', async () => {
  const s = await scene();
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.topology().then((topology) => s.client.holdView(topology));
  await s.stop('node-c');
  const result = await s.client.bucket('app', 'User').insert(id as string, { Name: 'Ada' });
  assert.equal(result.outcome, 'applied');
  assert.equal(s.keyedAt('node-a').length, 1, 'the next copy heard it once');
  assert.equal(s.keyedAt('node-b').length, 0);
  assert.equal(s.client.view?.pools.get('node-c')?.status, 'dead', 'the owner was tried first, and its dial failed');
});

test('K2 read, connection ended after it was sent: sent once more to where the plan now points, under the same id', async () => {
  const s = await scene({ onKeyed: (member, _request, _frame, on) => { if (member !== 'node-c') return false; on.destroy(); return true; } });
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.topology().then((topology) => s.client.holdView(topology));
  const document = await s.client.bucket('app', 'User').get(id as string);
  assert.equal(documentId(document), s.hexOf('x'));
  assert.equal(s.keyedAt('node-c').length, 1);
  assert.equal(s.keyedAt('node-a').length, 1);
  assert.equal(hexId((s.keyedAt('node-a')[0] as { requestId: Uint8Array }).requestId), hexId((s.keyedAt('node-c')[0] as { requestId: Uint8Array }).requestId));
});

test('K2 write, connection ended after it was sent (C2): it is sent once more to the same node under the same id, and when that is lost too the error says the outcome is unknown and names the id', async () => {
  const s = await scene({ onKeyed: (member, _request, _frame, on) => { if (member !== 'node-c') return false; on.destroy(); return true; } });
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.topology().then((topology) => s.client.holdView(topology));
  await assert.rejects(s.client.bucket('app', 'User').insert(id as string, { Name: 'Ada' }), (error: unknown) => {
    assert.ok(error instanceof UnknownOutcomeError && declaredUnknownOutcome(error));
    assert.match(error.message, /may or may not have applied it \(request id [0-9a-f]{32}\)/);
    return true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50)); // a third send, if there were one, would have arrived by now
  const sent = s.keyedAt('node-c');
  assert.equal(sent.length, 2, 'the lost send and its one resend');
  assert.equal(hexId((sent[1] as { requestId: Uint8Array }).requestId), hexId((sent[0] as { requestId: Uint8Array }).requestId), 'under the same id');
  assert.equal(s.keyedAt('node-a').length + s.keyedAt('node-b').length, 0, 'to no other member');
});

test('K2 read with noResend: a connection that ended after the send is not followed by a second send', async () => {
  const s = await scene({ client: { noResend: true }, onKeyed: (member, _request, _frame, on) => { if (member !== 'node-c') return false; on.destroy(); return true; } });
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.topology().then((topology) => s.client.holdView(topology));
  await assert.rejects(s.client.bucket('app', 'User').get(id as string));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(s.keyedAt('node-c').length, 1);
  assert.equal(s.keyedAt('node-a').length, 0);
});

test('K2 not-owner: the refusal is returned as it came, sent to no other member, and the view is asked for again', async () => {
  const s = await scene({ onKeyed: (member, _request, frame, on) => { if (member !== 'node-c') return false; refuse('NOT_OWNER', 'node-c does not own the slot')(frame.requestId, on); return true; } });
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.topology().then((topology) => s.client.holdView(topology));
  const before = s.topologyRequests();
  await assert.rejects(s.client.bucket('app', 'User').insert(id as string, { Name: 'Ada' }), (error: unknown) => error instanceof NotOwnerError);
  assert.equal(s.keyedAt('node-a').length + s.keyedAt('node-b').length, 0);
  assert.equal(s.keyedAt('node-c').length, 1);
  await until(() => s.topologyRequests() > before, 'the background to ask for the view again');
});

test('a refusal that passes by itself is sent again to the owner under the same id, not to another member', async () => {
  let refused = 0;
  const s = await scene({ onKeyed: (member, _request, frame, on) => {
    if (member !== 'node-c' || refused > 0) return false;
    refused += 1;
    refuse('NO_QUORUM', 'the node refuses writes until a quorum is back')(frame.requestId, on);
    return true;
  } });
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.topology().then((topology) => s.client.holdView(topology));
  const result = await s.client.bucket('app', 'User').insert(id as string, { Name: 'Ada' });
  assert.equal(result.outcome, 'applied');
  const sent = s.keyedAt('node-c');
  assert.equal(sent.length, 2);
  assert.equal(hexId((sent[1] as { requestId: Uint8Array }).requestId), hexId((sent[0] as { requestId: Uint8Array }).requestId));
  assert.equal(s.keyedAt('node-a').length, 0);
});

test('a member that is not pinned is not sent a lone call: it goes to the next copy', async () => {
  const s = await scene({ strangers: ['node-c'] });
  const [id] = s.keysOwnedBy('node-c', 1);
  await s.client.topology().then((topology) => s.client.holdView(topology));
  await s.client.bucket('app', 'User').get(id as string);
  assert.equal(s.cluster.byId('node-c').frames.length, 0);
  assert.equal(s.keyedAt('node-a').length, 1);
  assert.equal(s.client.view?.pools.get('node-c')?.status, 'untrusted', 'the owner was tried first, and its key is not pinned');
});

