// SPDX-License-Identifier: Apache-2.0
//
// The get-many call of a RingClient and RingBucket (unit 10, the API part): keys of any buckets are split by
// owner through planFrames, each frame is at most 255 keys, the results come back in the caller's order, and
// a frame sent a second time carries the id of the first. The view is held by the test here; fetching it by
// itself is unit 11's. The 14 plans of ring-routing.json are replayed through the client on a fake cluster
// whose topology is the file's: the frames each member receives and the keys no member could carry are the
// rows' frames and unreachable.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError } from '../../src/errors.js';
import { writeCanonical } from '../../src/ring/canonical.js';
import { RingClient } from '../../src/ring/client.js';
import { CODES, OPCODE, READ_CLASS } from '../../src/ring/constants.js';
import { RingError } from '../../src/ring/errors.js';
import { decodeRingGetMany } from '../../src/ring/get-many.js';
import { RingLogin } from '../../src/ring/login.js';
import { makeTrustPolicy } from '../../src/trust.js';
import { Op } from '../../src/wire/opcodes.js';
import { standInDerive } from '../helpers/fake-scram-node.js';
import type { FakeServer } from '../helpers/fake-server.js';
import { document, element, int32, stringElement } from '../helpers/raw-bson.js';
import { startCluster, type Cluster } from '../helpers/ring-cluster.js';
import { describing, USER_FIELDS } from '../helpers/ring-doc-scene.js';
import { documentId, foundAnswers, foundDocument, useRouteScenes } from '../helpers/ring-route-scene.js';
import { until } from '../helpers/ring-pool-rig.js';
import { PASSWORD, RING_REPLY } from '../helpers/ring-server.js';
import { blobOf, databaseRow, int32Of, int64Of, memberRow, replyDocument, tableOf } from '../helpers/ring-topology.js';
import { makeTlsIdentity, removeTlsIdentity, type TlsIdentity } from '../helpers/tls-identity.js';
import { loadRoutingVectors } from '../helpers/ring-vectors.js';

const codeOf = (name: string): number => (CODES.find((code) => code.name === name) as { value: number }).value;
const scene = useRouteScenes();

/** The error answer of one key: the payload of an ERROR frame. */
const errorAnswer = (code: string, message: string): { error: Uint8Array } => ({ error: document(element(0x10, 'code', int32(codeOf(code))), stringElement('message', message)) });
const foundReply = (id: string): { reply: Uint8Array } => ({ reply: writeCanonical('RingReplyDoc', { found: true, elements: [foundDocument(id)] }) });

const readIds = (frame: { request: { reads: { encodedId: Uint8Array }[] } }): string[] => frame.request.reads.map((read) => Buffer.from(read.encodedId).toString('hex'));

// ---- the 14 plans of the routing vectors, through the client -----------------------------------------

const vectors = loadRoutingVectors();
let vectorIdentity: TlsIdentity;
const vectorServers: FakeServer[] = [];
let vectorCluster: Cluster;
const vectorClients: RingClient[] = [];
const seenAt = new Map<string, string[][]>(); // member id (or "home") to the frames it received, as lists of placement numbers, each followed by L for a key sent as local
const placementOfHex = new Map<string, number>(vectors.placements.map((placement, index) => [placement.encoded_id_hex, index]));

/** The topology the file describes: five members, the file's placements ranked first in their slots, and its two databases. */
function vectorTopology(address: (id: string) => string): Uint8Array {
  const sorted = vectors.members.map((member) => member.id).sort();
  const rankOfSlot = new Map<number, string[]>();
  for (const placement of vectors.placements) {
    const held = rankOfSlot.get(placement.slot);
    if (held === undefined || placement.copies.length > held.length) rankOfSlot.set(placement.slot, placement.copies);
  }
  for (const placement of vectors.placements) {
    const longest = rankOfSlot.get(placement.slot) as string[];
    assert.deepEqual(longest.slice(0, placement.copies.length), placement.copies, `placement of ${placement.id} agrees with the others of slot ${placement.slot}`);
  }
  const rows = vectors.members.slice().sort((left, right) => (left.id < right.id ? -1 : 1)).map((member) =>
    memberRow(member.state === 'down' ? 3 : 2, 1, member.id, '192.0.2.1:4433', ['node-a', 'node-b', 'node-c'].includes(member.id) ? address(member.id) : member.client_address));
  return replyDocument({
    epoch: int64Of(4), state_seq: int64Of(9), voters: int32Of(3), members: blobOf(...rows),
    table: tableOf((slot) => {
      const first = rankOfSlot.get(slot) ?? [];
      return [...first, ...sorted.filter((id) => !first.includes(id))].map((id) => sorted.indexOf(id));
    }),
    databases: vectors.databases.map((database, index) => databaseRow(database.name, index + 1, database.rf)),
  });
}

before(async () => {
  vectorIdentity = makeTlsIdentity();
  const describe = describing(USER_FIELDS);
  vectorCluster = await startCluster(vectorIdentity, vectorServers, ['home', 'node-a', 'node-b', 'node-c'], {
    onRing: (member, frame, on) => {
      if (frame.opcode === OPCODE.OpRingAdmin) {
        describe(frame, on);
        return;
      }
      const request = decodeRingGetMany(frame.payload);
      const held = seenAt.get(member.id) ?? [];
      held.push(request.reads.map((read) => `${placementOfHex.get(Buffer.from(read.encodedId).toString('hex')) as number}${read.options?.local === true ? 'L' : ''}`));
      seenAt.set(member.id, held);
      on.reply(RING_REPLY, frame.requestId, foundAnswers(request));
    },
  });
  vectorCluster.reply = () => vectorTopology((id) => vectorCluster.byId(id).address);
});

after(async () => {
  for (const client of vectorClients) client.close();
  for (const server of vectorServers) await server.close();
  removeTlsIdentity(vectorIdentity);
});

test('the routing vectors hold the 14 plans, and the fake cluster serves their topology', () => {
  assert.equal(vectors.plans.length, 14);
});

for (const row of vectors.plans) {
  test(`plan "${row.name}": getMany sends the frames of the row and reports its unreachable keys`, async () => {
    seenAt.clear();
    const home = vectorCluster.byId('home');
    const client = await RingClient.connect({
      host: '127.0.0.1', port: home.ring.server.port, dialTimeoutMs: 5000, poolSize: 1, backoffRandom: () => 0.01, getManySplitMin: row.split_min,
      trust: makeTrustPolicy({ fingerprints: [vectorIdentity.fingerprint], knownServersPath: false }, [], 1),
      login: new RingLogin({ username: home.ring.node.username, password: PASSWORD, deriveSalted: standInDerive }),
    });
    vectorClients.push(client);
    client.holdView(await client.topology());
    const view = client.view;
    assert.ok(view !== undefined);
    for (const id of ['node-a', 'node-b', 'node-c', 'node-d']) {
      if (!row.usable.includes(id)) (view.pools.get(id) as { noteDial(kind: 'failed'): void }).noteDial('failed');
    }
    for (const database of vectors.databases) await client.describeBucket(database.name, database.name === 'app' ? 'users' : 'events'); // learned while the dialled node still answers
    if (!row.dialled_usable) {
      client.homePool.links[0]?.close(); // a pool with an open connection is not marked dead by a failed dial
      await until(() => client.homePool.openLinks() === 0, 'the dialled connection to close');
      client.homePool.noteDial('failed');
    }
    const keys = row.keys.map((key) => {
      const placement = vectors.placements[key.placement] as (typeof vectors.placements)[number];
      return { bucket: client.bucket(placement.database, placement.bucket), id: placement.id, local: key.local };
    });
    const results = await client.getMany(keys);
    assert.equal(results.length, keys.length);
    // The frames each member received, as the key positions they carry.
    const positionOf = (name: string): number => row.keys.findIndex((key) => `${key.placement}${key.local ? 'L' : ''}` === name);
    const received = new Map<string, number[][]>();
    for (const [server, frames] of seenAt) received.set(server === 'home' ? '' : server, frames.map((frame) => frame.map(positionOf)));
    const want = new Map<string, number[][]>();
    for (const frame of row.frames) want.set(frame.member, [...(want.get(frame.member) ?? []), frame.keys]);
    const byFirst = (frames: number[][]): number[][] => frames.slice().sort((left, right) => (left[0] as number) - (right[0] as number));
    assert.deepEqual([...received.keys()].sort(), [...want.keys()].sort(), 'the members that received a frame');
    for (const [member, frames] of want) assert.deepEqual(byFirst(received.get(member) as number[][]), byFirst(frames), `frames at "${member}"`);
    const refused = results.flatMap((result, position) => ('error' in result ? [position] : []));
    assert.deepEqual(refused, row.unreachable, 'the keys no node could carry are that key\'s error');
    results.forEach((result, position) => {
      if ('error' in result) return;
      assert.ok(result.found, `key ${position} is found`);
      const placement = vectors.placements[row.keys[position]?.placement as number] as (typeof vectors.placements)[number];
      assert.equal(documentId((result as { document: Uint8Array }).document), placement.encoded_id_hex, `answer ${position} belongs to key ${position}`);
    });
  });
}

// ---- the call, on a fake cluster of three --------------------------------------------------------------

/** The client's view, held by the test: fetching it by itself is the next unit's. */
async function held(options: Parameters<typeof scene>[0] = {}): ReturnType<typeof scene> {
  const made = await scene(options);
  made.client.holdView(await made.client.topology());
  return made;
}

test('a call of 2 keys or more is one frame per owner, and the results keep the order of the keys', async () => {
  const s = await held();
  const ofA = s.keysOwnedBy('node-a', 10);
  const ofC = s.keysOwnedBy('node-c', 10);
  const ids = ofA.flatMap((id, at) => [id, ofC[at] as string]); // interleaved: a, c, a, c, ...
  const results = await s.client.bucket('app', 'User').getMany(ids);
  assert.equal(s.getManyAt('node-a').length, 1);
  assert.equal(s.getManyAt('node-c').length, 1);
  assert.equal(s.getManyAt('node-b').length, 0);
  assert.deepEqual(readIds(s.getManyAt('node-a')[0] as never), ofA.map((id) => s.hexOf(id)));
  assert.deepEqual(readIds(s.getManyAt('node-c')[0] as never), ofC.map((id) => s.hexOf(id)));
  ids.forEach((id, at) => {
    const result = results[at] as { found: boolean; document: Uint8Array };
    assert.equal(result.found, true);
    assert.equal(documentId(result.document), s.hexOf(id), `result ${at} is ${id}`);
  });
});

test('a call under the split threshold is one frame to the dialled node, whoever owns the key', async () => {
  const s = await held();
  const [id] = s.keysOwnedBy('node-c', 1);
  const results = await s.client.bucket('app', 'User').getMany([id as string]);
  assert.equal(s.getManyAt('node-a').length, 1, 'the dialled node got the one frame');
  assert.equal(s.getManyAt('node-c').length, 0);
  assert.equal((results[0] as { found: boolean }).found, true);
});

test('600 keys are three frames in order: 255, 255 and 90', async () => {
  const s = await held();
  const ids = s.keysOwnedBy('node-c', 600);
  const results = await s.client.bucket('app', 'User').getMany(ids);
  const frames = s.getManyAt('node-c').map((frame) => readIds(frame as never)).sort((left, right) => ids.findIndex((id) => s.hexOf(id) === left[0]) - ids.findIndex((id) => s.hexOf(id) === right[0]));
  assert.deepEqual(frames.map((frame) => frame.length), [255, 255, 90]);
  assert.deepEqual(frames.flat(), ids.map((id) => s.hexOf(id)), 'the frames hold the keys in the order they were given');
  assert.equal(s.getManyAt('node-a').length + s.getManyAt('node-b').length, 0);
  assert.equal(results.length, 600);
  assert.ok(results.every((result, at) => 'found' in result && result.found && documentId((result as { document: Uint8Array }).document) === s.hexOf(ids[at] as string)));
});

test('a frame is cut per owner: 300 keys of one owner and 10 of another are two frames and one', async () => {
  const s = await held();
  const ofC = s.keysOwnedBy('node-c', 300);
  const ofB = s.keysOwnedBy('node-b', 10);
  await s.client.bucket('app', 'User').getMany([...ofC, ...ofB]);
  assert.deepEqual(s.getManyAt('node-c').map((frame) => frame.request.reads.length).sort((left, right) => left - right), [45, 255]);
  assert.deepEqual(s.getManyAt('node-b').map((frame) => frame.request.reads.length), [10]);
});

test('a second send reuses the request id: a frame whose connection ended is sent once more to another member under its id', async () => {
  const s = await held({
    onGetMany: (seen, _frame, on) => {
      if (seen.member !== 'node-c') return false;
      on.destroy(); // the frame arrived and the connection ends before any answer
      return true;
    },
  });
  const ids = s.keysOwnedBy('node-c', 6); // at rf 2 over three members, every key of node-c has node-a as its second copy
  const results = await s.client.bucket('app', 'User').getMany(ids);
  assert.ok(results.every((result) => 'found' in result && result.found), 'every key was read');
  const first = s.getManyAt('node-c');
  const second = s.getManyAt('node-a');
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.deepEqual(readIds(second[0] as never), readIds(first[0] as never), 'the same keys went again');
  assert.equal(Buffer.from((second[0] as { requestId: Uint8Array }).requestId).toString('hex'), Buffer.from((first[0] as { requestId: Uint8Array }).requestId).toString('hex'), 'under the same request id');
});

test('a frame refused with SCHEMA_NOT_CURRENT describes the bucket again and is sent again under its id', async () => {
  let refused = false;
  const s = await held({
    onGetMany: (seen, frame, on) => {
      if (refused) return false;
      refused = true;
      const answers = seen.request.reads.map(() => errorAnswer('SCHEMA_NOT_CURRENT', 'the declaration changed. Describe the bucket again'));
      on.reply(RING_REPLY, frame.requestId, writeCanonical('RingReplyDoc', { outcome: 'partial', answers }));
      return true;
    },
  });
  const ids = s.keysOwnedBy('node-c', 4);
  const results = await s.client.bucket('app', 'User').getMany(ids);
  assert.ok(results.every((result) => 'found' in result && result.found));
  assert.equal(s.framesAt('node-a', OPCODE.OpRingAdmin).length, 2, 'the bucket was described again');
  const sent = s.getManyAt('node-c');
  assert.equal(sent.length, 2);
  assert.equal(Buffer.from((sent[1] as { requestId: Uint8Array }).requestId).toString('hex'), Buffer.from((sent[0] as { requestId: Uint8Array }).requestId).toString('hex'));
});

test('a miss is an answer, and a key the server refused is that key\'s error while the others are answered', async () => {
  const s = await held({
    onGetMany: (seen, frame, on) => {
      const answers = seen.request.reads.map((read, at) => {
        if (at === 0) return { reply: writeCanonical('RingReplyDoc', { found: false }) };
        if (at === 1) return errorAnswer('PERMISSION_DENIED', 'this session cannot use that bucket');
        return foundReply(Buffer.from(read.encodedId).toString('hex'));
      });
      on.reply(RING_REPLY, frame.requestId, writeCanonical('RingReplyDoc', { outcome: 'partial', answers }));
      return true;
    },
  });
  const ids = s.keysOwnedBy('node-c', 3);
  const results = await s.client.bucket('app', 'User').getMany(ids);
  assert.deepEqual(results[0], { found: false });
  assert.ok('error' in (results[1] as object) && (results[1] as { error: Error }).error instanceof RingError);
  assert.equal(((results[1] as { error: RingError }).error).code, 'PERMISSION_DENIED');
  assert.equal((results[2] as { found: boolean }).found, true);
});

test('a key that cannot be built is that key\'s error and the others are still read', async () => {
  const s = await held();
  const [good] = s.keysOwnedBy('node-c', 1);
  const results = await s.client.bucket('app', 'User').getMany([good as string, '\ud800', 'x'.repeat(5000)]);
  assert.equal((results[0] as { found: boolean }).found, true);
  assert.ok('error' in (results[1] as object) && (results[1] as { error: Error }).error instanceof InvalidArgumentError, 'an id that is not UTF-8 is refused by the codec');
  assert.ok('error' in (results[2] as object) && (results[2] as { error: Error }).error instanceof InvalidArgumentError, 'an id over the limit is refused');
});

test('a bucket of another client, and no keys at all, are refused or empty before anything is sent', async () => {
  const s = await held();
  const other = await held();
  await assert.rejects(s.client.getMany([{ bucket: other.client.bucket('app', 'User'), id: 'a' }]), (error: unknown) => error instanceof InvalidArgumentError && /another client/.test(error.message));
  assert.deepEqual(await s.client.getMany([]), []);
  assert.equal(s.framesAt('node-a', OPCODE.OpRingGetMany).length, 0);
});

test('a key with fields is a get_fields, and the whole document is a get', async () => {
  const s = await held();
  const ids = s.keysOwnedBy('node-c', 2);
  await s.client.getMany([{ bucket: s.client.bucket('app', 'User'), id: ids[0] as string, fields: ['Name'] }, { bucket: s.client.bucket('app', 'User'), id: ids[1] as string }]);
  const reads = (s.getManyAt('node-c')[0] as { request: { reads: { class: number; fieldNames?: string[] }[] } }).request.reads;
  assert.deepEqual(reads.map((read) => read.class), [READ_CLASS.RingClassGetFields, READ_CLASS.RingClassGet]);
  assert.deepEqual(reads[0]?.fieldNames, ['Name']);
});

test('a refusal of a whole frame rejects the call with that refusal and no results', async () => {
  const s = await held({
    onGetMany: (seen, frame, on) => {
      if (seen.member !== 'node-c') return false;
      on.reply(Op.ERROR, frame.requestId, document(element(0x10, 'code', int32(codeOf('INVALID_ARGUMENT'))), stringElement('message', 'the frame is refused')));
      return true;
    },
  });
  const ofA = s.keysOwnedBy('node-a', 3);
  const ofC = s.keysOwnedBy('node-c', 3);
  await assert.rejects(s.client.bucket('app', 'User').getMany([...ofA, ...ofC]), (error: unknown) => error instanceof RingError && error.code === 'INVALID_ARGUMENT');
});

test('a key never loses its place: the same id twice in one call is two results', async () => {
  const s = await held();
  const [id] = s.keysOwnedBy('node-b', 1);
  const results = await s.client.bucket('app', 'User').getMany([id as string, id as string]);
  assert.equal(results.length, 2);
  assert.equal(readIds(s.getManyAt('node-b')[0] as never).length, 2);
});
