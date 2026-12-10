// SPDX-License-Identifier: Apache-2.0
//
// The background work of a client that holds a view (unit 8): locally-dead members are redialled every 5 s,
// the topology is polled every 2 min with the numbers held, and a refusal that says the view is old asks for
// a fetch at once, though never more often than once per redial period. The Go driver's watch.go is the
// reference (tests watch_test.go, view_test.go). The periods are shortened here; the defaults are pinned by
// the first test. The timers are unref'd only where Go would not keep the process alive: the background work
// is a goroutine a Go program does not wait for, a call waiting out a backoff is one it does.

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { writeCanonical } from '../../src/ring/canonical.js';
import { CODES, OPCODE, READ_CLASS } from '../../src/ring/constants.js';
import { RingClient, type RingClientOptions } from '../../src/ring/client.js';
import { RingLogin } from '../../src/ring/login.js';
import { encodeStringId } from '../../src/ring/primitives.js';
import { TooManyConnectionsError } from '../../src/ring/connection.js';
import { DEAD_REDIAL_EVERY_MS, TOPOLOGY_POLL_EVERY_MS, Background, staleView } from '../../src/ring/watch.js';
import { LeaseLapsedError, NotOwnerError, RingError, StaleEpochError } from '../../src/ring/errors.js';
import type { RingBucketInfo } from '../../src/ring/describe.js';
import type { RingKeyedRequest } from '../../src/ring/keyed.js';
import { MemberPool } from '../../src/ring/pool.js';
import { makeTrustPolicy } from '../../src/trust.js';
import { ClientClosedError } from '../../src/errors.js';
import { newRequestId, type Frame } from '../../src/wire/frame.js';
import { Op } from '../../src/wire/opcodes.js';
import { standInDerive } from '../helpers/fake-scram-node.js';
import { type FakeConnection, type FakeServer } from '../helpers/fake-server.js';
import { document, element, int32, stringElement } from '../helpers/raw-bson.js';
import { startCluster, type Cluster } from '../helpers/ring-cluster.js';
import { startRig, until } from '../helpers/ring-pool-rig.js';
import { PASSWORD, RING_REPLY } from '../helpers/ring-server.js';
import { makeTlsIdentity, removeTlsIdentity, type TlsIdentity } from '../helpers/tls-identity.js';

const ADMIN = OPCODE.OpRingAdmin;
const codeOf = (name: string): number => (CODES.find((code) => code.name === name) as { value: number }).value;

let identity: TlsIdentity;
const servers: FakeServer[] = [];
const clients: RingClient[] = [];
const pools: MemberPool[] = [];

before(() => {
  identity = makeTlsIdentity();
});

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  for (const pool of pools.splice(0)) pool.close();
});

after(async () => {
  for (const server of servers) await server.close();
  removeTlsIdentity(identity);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const timers = (): number => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;

async function connectTo(cluster: Cluster, options: Partial<RingClientOptions> = {}, memberId = 'a'): Promise<RingClient> {
  const member = cluster.byId(memberId);
  const client = await RingClient.connect({
    host: '127.0.0.1', port: member.ring.server.port, dialTimeoutMs: 5000, backoffRandom: () => 0.01,
    trust: makeTrustPolicy({ fingerprints: [identity.fingerprint], knownServersPath: false }, [], 1),
    login: new RingLogin({ username: member.ring.node.username, password: PASSWORD, deriveSalted: standInDerive }),
    ...options,
  });
  clients.push(client);
  return client;
}

/** A client that holds the cluster's view, as the routing of unit 11 will make it. */
async function holding(cluster: Cluster, options: Partial<RingClientOptions> = {}): Promise<RingClient> {
  const client = await connectTo(cluster, options);
  client.holdView(await client.topology());
  return client;
}

// ---- the numbers and the shape ---------------------------------------------------------------------

test('the defaults are the Go driver\'s: a dead member is redialled every 5 s and the view polled every 2 min', () => {
  assert.equal(DEAD_REDIAL_EVERY_MS, 5000);
  assert.equal(TOPOLOGY_POLL_EVERY_MS, 120_000);
});

test('staleView: NOT_OWNER and STALE_EPOCH say the view the request was routed with is old, and no other refusal does', () => {
  const init = { message: 'moved', operation: 'keyed' };
  assert.equal(staleView(new NotOwnerError({ ...init, ringCode: codeOf('NOT_OWNER') })), true);
  assert.equal(staleView(new StaleEpochError({ ...init, ringCode: codeOf('STALE_EPOCH') })), true);
  assert.equal(staleView(new LeaseLapsedError({ ...init, ringCode: codeOf('LEASE_LAPSED') })), false, 'a lapsed lease wakes the refresh from the retry loop, not from here');
  assert.equal(staleView(new RingError('NOT_FOUND', { ...init, ringCode: codeOf('NOT_FOUND') })), false);
  assert.equal(staleView(new Error('socket')), false);
  assert.equal(staleView(undefined), false);
});

// ---- the background itself -------------------------------------------------------------------------

function counting(): { redial: { count: number }; poll: { count: number }; background: (redialEveryMs: number, pollEveryMs: number) => Background } {
  const redial = { count: 0 };
  const poll = { count: 0 };
  return {
    redial, poll,
    background: (redialEveryMs, pollEveryMs) => new Background({
      redialEveryMs, pollEveryMs,
      redial: async () => { redial.count += 1; },
      poll: async () => { poll.count += 1; },
    }),
  };
}

test('the background redials every redial period and polls every poll period, each on its own count', async () => {
  const counts = counting();
  const background = counts.background(20, 100);
  background.start();
  await sleep(330);
  background.stop();
  assert.ok(counts.redial.count >= 8 && counts.redial.count <= 17, `${counts.redial.count} redials in 330 ms of a 20 ms period`);
  assert.ok(counts.poll.count >= 2 && counts.poll.count <= 4, `${counts.poll.count} polls in 330 ms of a 100 ms period`);
});

test('a wake polls at once, and the next wake within a redial period waits for that period', async () => {
  const counts = counting();
  const background = counts.background(250, 60_000);
  background.start();
  background.wake();
  await until(() => counts.poll.count === 1, 'the first wake to poll', 100);
  background.wake();
  await sleep(120);
  assert.equal(counts.poll.count, 1, 'a second wake inside the redial period does not poll again');
  await until(() => counts.poll.count === 2, 'the second wake to be served at the next tick', 1000);
  background.stop();
});

test('a slow round is never overlapped by the next one, and stop ends the work for good', async () => {
  let running = 0;
  let overlapped = false;
  let rounds = 0;
  const background = new Background({
    redialEveryMs: 10, pollEveryMs: 10,
    redial: async () => undefined,
    poll: async () => {
      running += 1;
      overlapped ||= running > 1;
      rounds += 1;
      await sleep(40);
      running -= 1;
    },
  });
  background.start();
  background.start(); // twice is one background
  await sleep(200);
  background.stop();
  const seen = rounds;
  assert.ok(seen >= 3, `${seen} rounds in 200 ms of a 10 ms period: the background did not run`);
  assert.equal(overlapped, false);
  await sleep(120);
  assert.equal(rounds, seen, 'nothing runs after stop');
  background.stop(); // twice is safe
  background.wake();
  await sleep(20);
  assert.equal(rounds, seen, 'a wake after stop does nothing');
});

test('the background timer does not keep the process alive: a process that starts one and does nothing else exits by itself, after it ticked', () => {
  const url = new URL('../../src/ring/watch.js', import.meta.url).href;
  // A referenced 150 ms timer keeps the process up long enough for the unref'd background to tick; it must then exit without being killed.
  const script = `import { Background } from ${JSON.stringify(url)}; let ticks = 0;
    new Background({ redialEveryMs: 20, pollEveryMs: 40, redial: async () => { ticks += 1; }, poll: async () => {} }).start();
    setTimeout(() => console.log(ticks), 150);`;
  const outcome = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 4000, encoding: 'utf8' });
  assert.equal(outcome.error, undefined, String(outcome.error));
  assert.equal(outcome.signal, null, 'it had to be killed: a timer kept the event loop alive');
  assert.equal(outcome.status, 0, outcome.stderr);
  assert.ok(Number(outcome.stdout.trim()) >= 3, `the background ticked ${outcome.stdout.trim()} times in 150 ms`);
  assert.equal(fileURLToPath(url).endsWith('watch.js'), true);
});

test('a background that is running holds no referenced timer, and one that was stopped holds none at all', async () => {
  const baseline = timers();
  const background = counting().background(10, 20);
  background.start();
  assert.equal(background.timerHasRef, false, 'unref\'d while it runs');
  assert.equal(timers(), baseline);
  background.stop();
  assert.equal(background.timerHasRef, undefined, 'no timer once stopped');
});

// ---- the view and the client -----------------------------------------------------------------------

test('a client that never holds a view starts no background and no timer', async () => {
  const cluster = await startCluster(identity, servers, ['a']);
  const baseline = timers();
  const client = await connectTo(cluster);
  assert.equal(client.background.started, false);
  assert.equal(client.view, undefined);
  assert.equal(timers(), baseline);
});

test('holding a view makes one pool per member that published an address, dials nothing, and starts the background once', async () => {
  const cluster = await startCluster(identity, servers, ['a', 'b', 'c']);
  const client = await connectTo(cluster, { pollEveryMs: 60_000, redialEveryMs: 60_000 });
  const topology = await client.topology();
  assert.deepEqual(topology.members.map((member) => member.id), ['a', 'b', 'c']);
  client.holdView(topology);
  const view = client.view;
  assert.ok(view !== undefined);
  assert.equal(view.topology, topology);
  assert.deepEqual([...view.pools.keys()].sort(), ['a', 'b', 'c']);
  assert.equal(view.pools.get('a'), client.homePool, 'the dialled address shares its member\'s pool');
  assert.equal(cluster.byId('b').ring.logins.count, 0, 'no member is dialled until a request is routed to it');
  assert.equal(cluster.byId('c').ring.logins.count, 0);
  assert.equal(client.background.started, true);
  client.holdView(topology);
  assert.equal(client.view?.pools.get('b'), view.pools.get('b'), 'a second view with the same member keeps its pool');
});

test('the view is polled with the numbers held: an unchanged answer keeps the very same view', async () => {
  const cluster = await startCluster(identity, servers, ['a', 'b']);
  const client = await holding(cluster, { pollEveryMs: 40, redialEveryMs: 40 });
  const held = client.view?.topology;
  await until(() => cluster.byId('a').asked.length >= 3, 'two polls after the first fetch');
  assert.deepEqual(cluster.byId('a').asked.slice(1).map((pair) => [pair.epoch, pair.stateSeq]), cluster.byId('a').asked.slice(1).map(() => [4n, 9n]), 'every poll carries the epoch and state sequence of the view held');
  assert.equal(client.view?.topology, held, 'unchanged keeps the object');
});

test('a changed view replaces the held one, and a member that is new gets a pool', async () => {
  const cluster = await startCluster(identity, servers, ['a', 'b', 'c']);
  cluster.view.listed = ['a', 'b'];
  const client = await holding(cluster, { pollEveryMs: 40, redialEveryMs: 40 });
  assert.deepEqual([...(client.view?.pools.keys() ?? [])].sort(), ['a', 'b']);
  cluster.view.listed = ['a', 'b', 'c'];
  cluster.view.epoch = 5;
  await until(() => client.view?.topology.epoch === 5n, 'the poll to fetch the new view');
  assert.deepEqual([...(client.view?.pools.keys() ?? [])].sort(), ['a', 'b', 'c']);
});

test('an older view does not replace the held one: a node that lags must not roll the view back', async () => {
  const cluster = await startCluster(identity, servers, ['a', 'b']);
  const client = await holding(cluster, { pollEveryMs: 30, redialEveryMs: 30 });
  const held = client.view?.topology;
  cluster.view.epoch = 3;
  const asked = cluster.byId('a').asked.length;
  await until(() => cluster.byId('a').asked.length >= asked + 2, 'two polls that get the older view');
  assert.equal(client.view?.topology, held);
  assert.equal(client.view?.topology.epoch, 4n);
});

test('the same epoch with a higher state sequence is newer, and a lower one is older', async () => {
  const cluster = await startCluster(identity, servers, ['a', 'b']);
  const client = await holding(cluster, { pollEveryMs: 30, redialEveryMs: 30 });
  cluster.view.stateSeq = 8;
  const asked = cluster.byId('a').asked.length;
  await until(() => cluster.byId('a').asked.length >= asked + 2, 'two polls that get a lower state sequence');
  assert.equal(client.view?.topology.stateSeq, 9n);
  cluster.view.stateSeq = 10;
  await until(() => client.view?.topology.stateSeq === 10n, 'the higher state sequence to be taken');
});

test('a wake fetches the view at once; a second wake inside the redial period waits for it', async () => {
  const cluster = await startCluster(identity, servers, ['a', 'b']);
  const client = await holding(cluster, { pollEveryMs: 60_000, redialEveryMs: 300 });
  cluster.view.epoch = 5;
  client.wakeRefresh();
  await until(() => client.view?.topology.epoch === 5n, 'the wake to fetch the view', 150);
  cluster.view.epoch = 6;
  client.wakeRefresh();
  await sleep(120);
  assert.equal(client.view?.topology.epoch, 5n, 'a cluster that is moving slots answers many requests that way in a second; one fetch per period is enough');
  await until(() => client.view?.topology.epoch === 6n, 'the next tick to serve the second wake', 2000);
});

test('the poll asks another member when the dialled node cannot be reached: the reachable member with the smallest id', async () => {
  const refusingHome = { on: false };
  const cluster = await startCluster(identity, servers, ['a', 'b', 'c'], {
    onLogin: (member, _frame, on) => {
      if (member.id !== 'a' || !refusingHome.on) return false;
      on.destroy();
      return true;
    },
  });
  const client = await holding(cluster, { pollEveryMs: 30, redialEveryMs: 60_000 });
  refusingHome.on = true;
  cluster.byId('a').ring.server.connections[0]?.destroy();
  await until(() => !client.homePool.links[0]?.up, 'the home connection to end');
  await assert.rejects(client.homePool.roundtrip(ADMIN, new Uint8Array([1]), newRequestId(), { timeoutMs: 500 }));
  assert.equal(client.homePool.status, 'dead');
  const before = cluster.byId('a').asked.length;
  await until(() => cluster.byId('b').asked.length >= 1, 'the poll to ask member b');
  assert.equal(cluster.byId('a').asked.length, before, 'the dead dialled node is not asked');
  assert.equal(cluster.byId('c').asked.length, 0, 'and only the smallest id that is reachable is');
});

test('a dead member is redialled in the background and used again', async () => {
  const flaky = { refuse: false };
  const cluster = await startCluster(identity, servers, ['a', 'b'], {
    onRing: (_member, frame, on) => on.reply(RING_REPLY, frame.requestId, frame.payload),
    onLogin: (member, _frame, on) => {
      if (member.id !== 'b' || !flaky.refuse) return false;
      on.destroy();
      return true;
    },
  });
  const client = await holding(cluster, { pollEveryMs: 60_000, redialEveryMs: 30 });
  const memberB = client.view?.pools.get('b');
  assert.ok(memberB !== undefined);
  flaky.refuse = true;
  await assert.rejects(memberB.roundtrip(ADMIN, new Uint8Array([1]), newRequestId(), { timeoutMs: 500 }));
  assert.equal(memberB.status, 'dead');
  flaky.refuse = false;
  await until(() => memberB.status === 'reachable', 'the background to redial the member and find it back', 3000);
  assert.equal(memberB.openLinks(), 1, 'the redial left a connection up for the next call');
});

test('a member at its cap is redialled too, but only when its slot hold is over', async () => {
  const cluster = await startCluster(identity, servers, ['a', 'b'], {
    onLogin: (member, frame, on) => {
      if (member.id !== 'b') return false;
      on.reply(Op.ERROR, frame.requestId, document(element(0x10, 'code', int32(0x0d)), stringElement('message', 'connection limit reached; retry shortly')));
      return true;
    },
  });
  const client = await holding(cluster, { pollEveryMs: 60_000, redialEveryMs: 20 });
  const memberB = client.view?.pools.get('b');
  assert.ok(memberB !== undefined);
  await assert.rejects(memberB.roundtrip(ADMIN, new Uint8Array([1]), newRequestId(), { timeoutMs: 500 }), TooManyConnectionsError);
  assert.equal(memberB.status, 'capped');
  const logins = cluster.byId('b').ring.logins.count;
  await sleep(150);
  assert.equal(cluster.byId('b').ring.logins.count, logins, 'the slot is held for 30 s, so a tick every 20 ms asks nothing');
});

test('the pool of a member that left the view is retired and forgotten; the pool the client was dialled at is kept whatever the view says', async () => {
  const cluster = await startCluster(identity, servers, ['a', 'b', 'c'], { onRing: (_member, frame, on) => on.reply(RING_REPLY, frame.requestId, frame.payload) });
  const client = await holding(cluster, { pollEveryMs: 60_000, redialEveryMs: 150 });
  const memberB = client.view?.pools.get('b');
  assert.ok(memberB !== undefined);
  await memberB.roundtrip(ADMIN, new Uint8Array([1]), newRequestId());
  assert.equal(cluster.byId('b').ring.server.connections.length, 1);
  cluster.view.listed = ['b', 'c'];
  cluster.view.epoch = 5;
  client.wakeRefresh();
  await until(() => client.view?.topology.epoch === 5n, 'the view without member a');
  assert.deepEqual([...(client.view?.pools.keys() ?? [])].sort(), ['b', 'c']);
  assert.equal(client.poolFor(cluster.byId('a').address), client.homePool, 'the dialled node\'s pool is kept');
  cluster.view.listed = ['c'];
  cluster.view.epoch = 6;
  client.wakeRefresh();
  await until(() => client.view?.topology.epoch === 6n, 'the view without member b', 2000);
  await until(() => cluster.byId('b').ring.server.connections.every((connection) => connection.closed), 'member b\'s sockets to close');
  await assert.rejects(memberB.roundtrip(ADMIN, new Uint8Array([1]), newRequestId()), (error: unknown) => /left the cluster/.test((error as Error).message) && (error as { writeOutcome?: string }).writeOutcome === 'not_applied');
  assert.notEqual(client.poolFor(cluster.byId('b').address), memberB, 'a member that comes back gets a fresh pool');
});

// ---- the refusals that ask for a fetch --------------------------------------------------------------

const describePayload = (): Uint8Array =>
  writeCanonical('adminBucketReplyDoc', {
    cmd: 'describe_bucket', bucket_id: '1f4a2c9b7de30015', state: 'active', decl_version: 1, schema_version_seen: 1,
    fields: [{ id: 1, name: '_id_', type: 'any' }, { id: 2, name: 'Name', type: 'string' }],
  });
const refusal = (code: string, message: string): Uint8Array => document(element(0x10, 'code', int32(codeOf(code))), stringElement('message', message));
const getRequest = (info: RingBucketInfo): RingKeyedRequest => ({
  prologue: { epoch: 0, stateSeq: 0, deadlineMs: 0 },
  read: { class: READ_CLASS.RingClassGet, bucketId: info.id, declVersion: info.declVersion, schemaSeen: info.schemaVersionSeen, encodedId: encodeStringId('ada') },
});

async function keyedAgainst(answers: ((frame: Frame, on: FakeConnection) => void)[]): Promise<{ cluster: Cluster; client: RingClient; get: () => Promise<unknown> }> {
  const cluster = await startCluster(identity, servers, ['a', 'b'], {
    onRing: (_member, frame, on) => {
      // A keyed call goes to its owner, which may be either member: both answer from the same script.
      if (frame.opcode === ADMIN) on.reply(RING_REPLY, frame.requestId, describePayload());
      else (answers.shift() ?? ((f, c) => c.reply(RING_REPLY, f.requestId, writeCanonical('RingReplyDoc', { found: true }))))(frame, on);
    },
  });
  const client = await holding(cluster, { pollEveryMs: 60_000, redialEveryMs: 20 });
  return { cluster, client, get: () => client.bucket('app', 'User').keyed(undefined, getRequest) };
}

test('a NOT_OWNER answer to a keyed call asks for a fetch at once', async () => {
  const { cluster, client, get } = await keyedAgainst([(frame, on) => on.reply(Op.ERROR, frame.requestId, refusal('NOT_OWNER', 'this node does not own the slot'))]);
  cluster.view.epoch = 5;
  await assert.rejects(get(), (error: unknown) => error instanceof NotOwnerError);
  await until(() => client.view?.topology.epoch === 5n, 'the refusal to wake a fetch', 500);
});

test('a STALE_EPOCH answer to a keyed call asks for a fetch at once', async () => {
  const { cluster, client, get } = await keyedAgainst([(frame, on) => on.reply(Op.ERROR, frame.requestId, refusal('STALE_EPOCH', 'the epoch moved'))]);
  cluster.view.epoch = 5;
  await assert.rejects(get(), (error: unknown) => error instanceof StaleEpochError);
  await until(() => client.view?.topology.epoch === 5n, 'the refusal to wake a fetch', 500);
});

test('a LEASE_LAPSED answer asks for a fetch too, because the cluster is electing an owner and the view may be about to change', async () => {
  const { cluster, client, get } = await keyedAgainst([(frame, on) => on.reply(Op.ERROR, frame.requestId, refusal('LEASE_LAPSED', 'the lease lapsed'))]);
  cluster.view.epoch = 5;
  await get(); // sent again after the refusal and answered
  await until(() => client.view?.topology.epoch === 5n, 'the refusal to wake a fetch', 500);
});

test('a refusal that says nothing of the view asks for no fetch', async () => {
  const { cluster, client, get } = await keyedAgainst([(frame, on) => on.reply(Op.ERROR, frame.requestId, refusal('NOT_FOUND', 'no such document'))]);
  cluster.view.epoch = 5;
  await assert.rejects(get());
  await sleep(120);
  assert.equal(client.view?.topology.epoch, 4n);
});

// ---- close -----------------------------------------------------------------------------------------

test('close stops the background: no poll, no redial and no timer, and the call that waited out a backoff is ended too', async () => {
  const cluster = await startCluster(identity, servers, ['a', 'b']);
  const baseline = timers();
  const client = await holding(cluster, { pollEveryMs: 20, redialEveryMs: 20 });
  await until(() => cluster.byId('a').asked.length >= 3, 'the background to poll');
  assert.equal(client.background.timerHasRef, false);
  client.close();
  assert.equal(client.background.timerHasRef, undefined, 'the timer is cleared, not just unref\'d');
  const seen = cluster.askedTotal();
  await sleep(120);
  assert.equal(cluster.askedTotal(), seen, 'no poll after close');
  assert.ok(timers() <= baseline, 'no referenced timer outlives close');
  assert.equal(client.view?.pools.size, 2);
  await assert.rejects(client.view?.pools.get('b')?.roundtrip(ADMIN, new Uint8Array([1]), newRequestId()) as Promise<unknown>, ClientClosedError);
});

test('a call waiting out a held slot keeps the process alive, as a blocked goroutine would, and close lets it go', async () => {
  const baseline = timers();
  const rig = await startRig(identity, servers, pools, {
    size: 1,
    onLogin: (frame, on) => {
      on.reply(Op.ERROR, frame.requestId, document(element(0x10, 'code', int32(0x0d)), stringElement('message', 'connection limit reached; retry shortly')));
      return true;
    },
  });
  await assert.rejects(rig.pool.roundtrip(ADMIN, new Uint8Array([1]), newRequestId(), { timeoutMs: 1000 }));
  const waiting = rig.pool.roundtrip(ADMIN, new Uint8Array([1]), newRequestId(), { timeoutMs: 60_000 }).then(() => 'answered', (error: unknown) => error);
  await sleep(40);
  assert.ok(timers() > baseline, 'the wait for the next redial is a referenced timer');
  rig.pool.close();
  assert.ok((await waiting) instanceof Error);
  await sleep(10);
  assert.ok(timers() <= baseline);
});
