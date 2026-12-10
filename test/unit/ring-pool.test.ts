// SPDX-License-Identifier: Apache-2.0
//
// The pool of one member (unit 7), over a fake in-process server with a real TLS handshake and a real login.
// Each test is a rule of the Go driver's pool (clients/go/ring/pool.go, link.go; tests pool_test.go,
// redial_test.go): one pool per member address, PoolSize 8 and lazy growth, the pick rule, a request id
// claimed for the whole client, a caller's deadline that never ends a connection, the redial ladder, the
// server's cap held and warned once, and a close that leaves no socket and no timer.

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { ClientClosedError, ConfigError, InvalidArgumentError, RequestTimeoutError, AbortedError, ConnectionError } from '../../src/errors.js';
import { OPCODE } from '../../src/ring/constants.js';
import { TooManyConnectionsError } from '../../src/ring/connection.js';
import {
  CAP_HOLD_MS, DEFAULT_POOL_SIZE, IdClaims, MemberPool, PoolContext, REDIAL_BACKOFF_MAX_MS, REDIAL_BACKOFF_MIN_MS,
  jitteredBackoffMs, pickIndex, redialBackoffMs, type LinkLoad,
} from '../../src/ring/pool.js';
import { RingClient } from '../../src/ring/client.js';
import { RingLogin } from '../../src/ring/login.js';
import { makeTrustPolicy } from '../../src/trust.js';
import { newRequestId, requestIdHex, type Frame } from '../../src/wire/frame.js';
import { Op } from '../../src/wire/opcodes.js';
import { standInDerive } from '../helpers/fake-scram-node.js';
import { type FakeConnection, type FakeServer } from '../helpers/fake-server.js';
import { document, element, int32, stringElement } from '../helpers/raw-bson.js';
import { dialerFor, startRig, until, type Rig } from '../helpers/ring-pool-rig.js';
import { PASSWORD, RING_REPLY } from '../helpers/ring-server.js';
import { makeTlsIdentity, removeTlsIdentity, type TlsIdentity } from '../helpers/tls-identity.js';

const ADMIN = OPCODE.OpRingAdmin;
const PING = new Uint8Array([1, 2, 3, 4]);
const NOT_AUTHENTICATED = 0x0c;
const OVERLOADED = 0x0d;

let identity: TlsIdentity;
const servers: FakeServer[] = [];
const pools: MemberPool[] = [];
const clients: RingClient[] = [];

before(() => {
  identity = makeTlsIdentity();
});

afterEach(() => {
  for (const pool of pools.splice(0)) pool.close();
  for (const client of clients.splice(0)) client.close();
});

after(async () => {
  for (const server of servers) await server.close();
  removeTlsIdentity(identity);
});

const answer = (frame: Frame, on: FakeConnection): void => on.reply(RING_REPLY, frame.requestId, frame.payload);
const later = (ms: number, frame: Frame, on: FakeConnection): void => {
  setTimeout(() => answer(frame, on), ms);
};
const capRefusal = (frame: Frame, on: FakeConnection): void =>
  on.reply(Op.ERROR, frame.requestId, document(element(0x10, 'code', int32(OVERLOADED)), stringElement('message', 'connection limit for 127.0.0.1 reached (64, HOARDDB_TCP_MAX_CONNS_PER_IP); retry shortly')));
const ping = (rig: Rig, call: { timeoutMs?: number; signal?: AbortSignal } = {}, id: Uint8Array = newRequestId()): Promise<Frame> => rig.pool.roundtrip(ADMIN, PING, id, call);

/** Runs `workers` loops of pings until `forMs` has passed, and resolves with every failure. */
async function hammer(rig: Rig, workers: number, forMs: number): Promise<unknown[]> {
  const stopAt = Date.now() + forMs;
  const failures: unknown[] = [];
  await Promise.all(Array.from({ length: workers }, async () => {
    while (Date.now() < stopAt) {
      try {
        await ping(rig, { timeoutMs: 10_000 });
      } catch (error) {
        failures.push(error);
        return;
      }
    }
  }));
  return failures;
}

// ---- the numbers and the pure rules ---------------------------------------------------------------

test('the pool defaults to 8 connections per member, and the redial ladder and the cap hold are the Go driver\'s numbers', () => {
  assert.equal(DEFAULT_POOL_SIZE, 8);
  assert.equal(REDIAL_BACKOFF_MIN_MS, 10);
  assert.equal(REDIAL_BACKOFF_MAX_MS, 1000);
  assert.equal(CAP_HOLD_MS, 30_000);
});

test('the redial ladder starts at 10 ms, doubles, stops at 1 s, and each wait is cut by up to half', () => {
  let backoff = 0;
  const seen: number[] = [];
  for (let step = 0; step < 10; step += 1) {
    backoff = redialBackoffMs(backoff);
    seen.push(backoff);
  }
  assert.deepEqual(seen, [10, 20, 40, 80, 160, 320, 640, 1000, 1000, 1000]);
  assert.equal(jitteredBackoffMs(640, () => 0), 320, 'the shortest wait is half the step');
  assert.equal(jitteredBackoffMs(640, () => 0.999999), 640, 'the longest wait is the whole step');
  for (let draw = 0; draw < 200; draw += 1) {
    const wait = jitteredBackoffMs(160, Math.random);
    assert.ok(wait >= 80 && wait <= 160, `${wait} is outside [80, 160]`);
  }
});

test('the pick rule', () => {
  const up = (pending: number): LinkLoad => ({ pending, up: true, dialAt: 0 });
  const down = (dialAt: number): LinkLoad => ({ pending: 0, up: false, dialAt });
  const now = 1000;
  const rows: { name: string; loads: LinkLoad[]; want: number }[] = [
    { name: 'an up link with nothing waiting is the fastest there is, whatever its index', loads: [up(3), up(0), up(1)], want: 1 },
    { name: 'the lowest index wins a tie of idle links', loads: [up(0), up(0)], want: 0 },
    { name: 'a link that is not up and may dial now beats a busy up link: the pool grows under load', loads: [up(2), down(0)], want: 1 },
    { name: 'a link whose redial is due exactly now may dial', loads: [up(2), down(now)], want: 1 },
    { name: 'a link whose redial is in the future is passed over for the least busy up link', loads: [up(5), up(2), down(now + 100)], want: 1 },
    { name: 'the least busy up link, lowest index on a tie, once the pool has grown as far as it may', loads: [up(4), up(2), up(2)], want: 1 },
    { name: 'with no link up, the one whose redial may start first', loads: [down(now + 500), down(now + 200), down(now + 300)], want: 1 },
    { name: 'links are read in index order: the first one that is idle or may dial wins, so a due redial at index 0 comes before an idle link at index 1', loads: [down(0), up(0)], want: 0 },
  ];
  for (const row of rows) assert.equal(pickIndex(row.loads, now), row.want, row.name);
});

test('a request id is claimed once at a time and released', () => {
  const claims = new IdClaims();
  const id = newRequestId();
  claims.claim(id);
  assert.throws(() => claims.claim(id), (error: unknown) => error instanceof InvalidArgumentError && /already in flight/.test(error.message) && error.writeOutcome === 'not_applied');
  claims.release(id);
  claims.claim(id);
  assert.equal(claims.size, 1);
});

// ---- links and growth ------------------------------------------------------------------------------

test('an idle client keeps one connection: a connection opens only when it is needed, whatever the pool size', async () => {
  const rig = await startRig(identity, servers, pools, { answer: true, size: 8 });
  for (let call = 0; call < 20; call += 1) await ping(rig);
  assert.equal(rig.ring.logins.count, 1);
  assert.equal(rig.dials.count, 1);
  assert.equal(rig.pool.links.length, 8);
  assert.equal(rig.pool.openLinks(), 1);
});

test('a saturated client opens more than one connection and no more than the pool holds', async () => {
  const rig = await startRig(identity, servers, pools, { onRing: (frame, on) => later(20, frame, on), size: 4 });
  const failures = await hammer(rig, 16, 300);
  assert.deepEqual(failures, []);
  assert.ok(rig.ring.logins.count >= 2 && rig.ring.logins.count <= 4, `${rig.ring.logins.count} logins, want 2 to 4`);
});

test('a burst of requests made in one turn of the event loop is spread over the pool, not queued behind one idle-looking link', async () => {
  const rig = await startRig(identity, servers, pools, { onRing: (frame, on) => later(30, frame, on), size: 4 });
  await ping(rig); // the first connection is up and idle
  await Promise.all(Array.from({ length: 8 }, () => ping(rig)));
  assert.ok(rig.ring.logins.count >= 2, `${rig.ring.logins.count} login: every request of the burst saw the same idle link, because none had been counted against it yet`);
});

test('the pool is the whole of the request path: a reply comes back on the connection the request left on', async () => {
  const rig = await startRig(identity, servers, pools, { onRing: (frame, on) => later(5, frame, on), size: 3 });
  const replies = await Promise.all(Array.from({ length: 24 }, (_, index) => {
    const id = newRequestId();
    return rig.pool.roundtrip(ADMIN, Uint8Array.of(index), id).then((frame) => ({ frame, id, index }));
  }));
  for (const { frame, id, index } of replies) {
    assert.equal(requestIdHex(frame.requestId), requestIdHex(id));
    assert.deepEqual([...frame.payload], [index]);
  }
});

test('a pool of size 1 serves everything on its one connection', async () => {
  const rig = await startRig(identity, servers, pools, { onRing: (frame, on) => later(2, frame, on), size: 1 });
  assert.deepEqual(await hammer(rig, 8, 100), []);
  assert.equal(rig.ring.logins.count, 1);
});

// ---- the request id --------------------------------------------------------------------------------

test('a request id in flight is refused on any connection of the pool, and nothing is sent for it', async () => {
  const held: { frame: Frame; on: FakeConnection }[] = [];
  const rig = await startRig(identity, servers, pools, { onRing: (frame, on) => { held.push({ frame, on }); if (held.length >= 2) answer(frame, on); }, size: 2 });
  const id = newRequestId();
  const first = ping(rig, {}, id);
  await until(() => held.length === 1, 'the first request to reach the server');
  await assert.rejects(ping(rig, {}, id), (error: unknown) => error instanceof InvalidArgumentError && /already in flight/.test(error.message) && error.writeOutcome === 'not_applied');
  assert.equal(held.length, 1, 'the refused request was not sent');
  const only = held[0];
  assert.ok(only !== undefined);
  answer(only.frame, only.on);
  await first;
  await ping(rig, {}, id); // free again once answered
  assert.equal(held.length, 2, 'the id was usable again after its request was answered');
});

test('the claim is for the whole client: two pools that share a context refuse the same id', async () => {
  const context = new PoolContext();
  const heldOn: { frame: Frame; on: FakeConnection }[] = [];
  const one = await startRig(identity, servers, pools, { onRing: (frame, on) => heldOn.push({ frame, on }) });
  const two = await startRig(identity, servers, pools, { answer: true });
  const firstPool = new MemberPool({ address: one.address, size: 2, context, dial: dialerFor(identity, one.ring) });
  const secondPool = new MemberPool({ address: two.address, size: 2, context, dial: dialerFor(identity, two.ring) });
  pools.push(firstPool, secondPool);
  const id = newRequestId();
  const first = firstPool.roundtrip(ADMIN, PING, id);
  await until(() => heldOn.length === 1, 'the first request to reach the first member');
  await assert.rejects(secondPool.roundtrip(ADMIN, PING, id), (error: unknown) => error instanceof InvalidArgumentError && /already in flight/.test(error.message));
  assert.equal(two.ring.seen.length, 0, 'nothing was sent to the second member');
  firstPool.close();
  await assert.rejects(first, ClientClosedError);
});

// ---- a caller's deadline never ends a connection ---------------------------------------------------

test('a caller\'s deadline ends that caller\'s wait and keeps the connection: one login, the late reply dropped', async () => {
  const held: { frame: Frame; on: FakeConnection }[] = [];
  let hold = true;
  const rig = await startRig(identity, servers, pools, { onRing: (frame, on) => (hold ? held.push({ frame, on }) : answer(frame, on)) });
  await assert.rejects(ping(rig, { timeoutMs: 30 }), (error: unknown) => error instanceof RequestTimeoutError && error.writeOutcome === 'unknown');
  hold = false;
  const late = held[0];
  assert.ok(late !== undefined);
  answer(late.frame, late.on); // the late answer of the caller that gave up is dropped, never read as another request's
  const frame = await ping(rig);
  assert.equal(frame.opcode, RING_REPLY);
  assert.equal(rig.ring.logins.count, 1, 'the connection was kept');
  assert.equal(rig.dials.count, 1);
});

test('a caller\'s abort ends that caller\'s wait and keeps the connection', async () => {
  let hold = true;
  const rig = await startRig(identity, servers, pools, { onRing: (frame, on) => { if (!hold) answer(frame, on); } });
  const abort = new AbortController();
  const call = ping(rig, { signal: abort.signal });
  await until(() => rig.ring.seen.length === 1, 'the request to reach the server');
  abort.abort();
  await assert.rejects(call, AbortedError);
  hold = false;
  await ping(rig);
  assert.equal(rig.ring.logins.count, 1);
});

test('a call with no time of its own is bounded by the pool\'s request timeout, the dial included', async () => {
  const rig = await startRig(identity, servers, pools, { onRing: () => undefined, requestTimeoutMs: 40 });
  const started = Date.now();
  await assert.rejects(ping(rig), RequestTimeoutError);
  assert.ok(Date.now() - started < 1000);
});

// ---- the redial ladder -----------------------------------------------------------------------------

test('a dial that fails leaves the request unsent and starts the ladder at 10 ms', async () => {
  const rig = await startRig(identity, servers, pools, {
    answer: true, random: () => 1,
    dial: () => Promise.reject(new ConnectionError({ message: 'refused', operation: 'connect' })),
  });
  await assert.rejects(ping(rig, { timeoutMs: 2000 }).then(() => undefined), () => true);
  const link = rig.pool.links[0];
  assert.ok(link !== undefined);
  const state = link.snapshot();
  assert.equal(state.up, false);
  assert.ok(state.backoffMs >= 10, `the ladder is at ${state.backoffMs}`);
  assert.ok(state.lastDialError instanceof ConnectionError);
});

test('a failed dial reaches the caller as a request that was never sent', async () => {
  const rig = await startRig(identity, servers, pools, {
    answer: true, size: 1,
    dial: () => Promise.reject(new ConnectionError({ message: 'refused', operation: 'connect' })),
  });
  await assert.rejects(ping(rig, { timeoutMs: 40 }), (error: unknown) => error instanceof Error && (error as { writeOutcome?: string }).writeOutcome === 'not_applied');
});

test('a connection that ended before the server answered backs off, and one that was answered redials at once', async () => {
  let mode: 'drop' | 'answer-then-drop' | 'serve' = 'drop';
  const rig = await startRig(identity, servers, pools, {
    size: 1, random: () => 1,
    onRing: (frame, on) => {
      if (mode === 'drop') on.destroy();
      else if (mode === 'answer-then-drop') {
        answer(frame, on);
        setTimeout(() => on.destroy(), 5);
      } else answer(frame, on);
    },
  });
  const link = rig.pool.links[0];
  assert.ok(link !== undefined);
  // The login was accepted and the connection then ended with no reply, so the login proves nothing.
  await assert.rejects(ping(rig, { timeoutMs: 2000 }), (error: unknown) => error instanceof ConnectionError && error.writeOutcome !== 'not_applied');
  await until(() => !link.snapshot().up, 'the link to notice its connection ended');
  const unanswered = link.snapshot();
  assert.equal(unanswered.proven, false);
  assert.equal(unanswered.backoffMs, 10);
  assert.ok(unanswered.dialAt > Date.now() - 5, 'the next redial waits');
  // The wait is served, the next connection answers once and then ends: that one was proven.
  mode = 'answer-then-drop';
  await ping(rig, { timeoutMs: 2000 });
  await until(() => !link.snapshot().up, 'the answered connection to end');
  const answered = link.snapshot();
  assert.equal(answered.backoffMs, 0, 'a connection the server answered on forgets the ladder');
  assert.equal(answered.dialAt, 0, 'and the next call dials at once');
  mode = 'serve';
  const before = rig.dials.count;
  await ping(rig);
  assert.equal(rig.dials.count, before + 1);
});

test('a dial cut off by the caller\'s own deadline starts no backoff', async () => {
  const rig = await startRig(identity, servers, pools, {
    size: 1,
    dial: (_real, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new AbortedError({ message: 'aborted', operation: 'connect' })), { once: true })),
  });
  await assert.rejects(ping(rig, { timeoutMs: 30 }), RequestTimeoutError);
  const state = rig.pool.links[0]?.snapshot();
  assert.equal(state?.backoffMs, 0);
  assert.equal(state?.dialAt, 0);
  assert.equal(state?.lastDialError, undefined);
});

test('an authenticated pool does not queue calls behind the redials of slots that cannot open: a failed growth dial falls back to an open connection', async () => {
  const rig = await startRig(identity, servers, pools, {
    size: 4, onRing: (frame, on) => later(10, frame, on),
    onLogin: (_frame, on, number) => {
      if (number === 1) return false;
      on.destroy();
      return true;
    },
  });
  const started = Date.now();
  const failures = await hammer(rig, 8, 300);
  assert.deepEqual(failures, []);
  assert.ok(rig.ring.logins.count >= 2, `${rig.ring.logins.count} logins: the load never tried to grow the pool`);
  assert.ok(Date.now() - started < 3000);
});

// ---- the server's cap ------------------------------------------------------------------------------

test('a pool at the server\'s per-address limit keeps serving on what it has, holds the refused slots, and warns once', async () => {
  const rig = await startRig(identity, servers, pools, {
    size: 8, onRing: (frame, on) => later(5, frame, on),
    onLogin: (frame, on, number) => {
      if (number <= 2) return false;
      capRefusal(frame, on);
      return true;
    },
  });
  const failures = await hammer(rig, 32, 300);
  assert.deepEqual(failures, [], 'a call against a full server goes out on a connection that is up');
  assert.ok(rig.ring.logins.count <= 8, `${rig.ring.logins.count} logins in 300 ms, want at most 8 (pool of 8, 2 accepted): a refused slot is held, not retried on the ladder`);
  assert.equal(rig.warnings.length, 1, 'one record for the client, however many slots the server refused');
  const warning = rig.warnings[0];
  assert.ok(warning !== undefined);
  assert.equal(warning.address, rig.address);
  assert.equal(warning.poolSize, 8);
  assert.ok(warning.open >= 1 && warning.open <= 2);
  assert.match(warning.fix, /poolSize/);
  assert.match(warning.fix, /HOARDDB_TCP_MAX_CONNS_PER_IP/);
  const held = rig.pool.links.filter((link) => link.snapshot().dialAt > Date.now() + CAP_HOLD_MS - 5000);
  assert.ok(held.length >= 1, 'a refused slot is held for the cap hold');
});

test('a call against a full server with no connection up fails at once with the cap error when its deadline is shorter than the hold', async () => {
  const rig = await startRig(identity, servers, pools, { size: 2, onLogin: (frame, on) => { capRefusal(frame, on); return true; } });
  await assert.rejects(ping(rig, { timeoutMs: 2000 }), TooManyConnectionsError);
  await assert.rejects(ping(rig, { timeoutMs: 2000 }), TooManyConnectionsError);
  const started = Date.now();
  await assert.rejects(ping(rig, { timeoutMs: 300 }), (error: unknown) => error instanceof TooManyConnectionsError && (error as { writeOutcome?: string }).writeOutcome === 'not_applied');
  assert.ok(Date.now() - started < 150, 'the caller is told why at once and does not wait out the hold');
});

// ---- NOT_AUTHENTICATED -----------------------------------------------------------------------------

test('a connection whose login the server revoked is replaced, and the request goes again once under the same id', async () => {
  const ids: string[] = [];
  const rig = await startRig(identity, servers, pools, {
    size: 1,
    onRing: (frame, on) => {
      ids.push(requestIdHex(frame.requestId));
      if (ids.length === 1) {
        on.reply(Op.ERROR, frame.requestId, document(element(0x10, 'code', int32(NOT_AUTHENTICATED)), stringElement('message', 'login revoked')));
        return;
      }
      answer(frame, on);
    },
  });
  const id = newRequestId();
  const frame = await ping(rig, {}, id);
  assert.equal(frame.opcode, RING_REPLY);
  assert.deepEqual(ids, [requestIdHex(id), requestIdHex(id)]);
  assert.equal(rig.ring.logins.count, 2);
});

test('a second NOT_AUTHENTICATED is returned as it came', async () => {
  const rig = await startRig(identity, servers, pools, {
    size: 1,
    onRing: (frame, on) => on.reply(Op.ERROR, frame.requestId, document(element(0x10, 'code', int32(NOT_AUTHENTICATED)), stringElement('message', 'login revoked'))),
  });
  const frame = await ping(rig);
  assert.equal(frame.opcode, Op.ERROR);
  assert.equal(rig.ring.seen.length, 2);
});

// ---- close -----------------------------------------------------------------------------------------

test('close ends every call in flight with ClientClosedError, closes every socket, and a later call never dials', async () => {
  const held: FakeConnection[] = [];
  const rig = await startRig(identity, servers, pools, { onRing: (_frame, on) => held.push(on), size: 3 });
  const calls = Array.from({ length: 6 }, () => ping(rig, { timeoutMs: 20_000 }).then(() => 'answered', (error: unknown) => error));
  await until(() => rig.ring.seen.length === 6, 'the six requests to reach the server');
  rig.pool.close();
  for (const outcome of await Promise.all(calls)) assert.ok(outcome instanceof ClientClosedError, String(outcome));
  await until(() => rig.ring.server.connections.every((connection) => connection.closed), 'every socket to close');
  const dials = rig.dials.count;
  await assert.rejects(ping(rig), ClientClosedError);
  assert.equal(rig.dials.count, dials);
  rig.pool.close(); // twice is safe
});

test('close during a dial ends the dial and the call waiting on it', async () => {
  let aborted = false;
  const rig = await startRig(identity, servers, pools, {
    size: 1,
    dial: (_real, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
      aborted = true;
      reject(new AbortedError({ message: 'aborted', operation: 'connect' }));
    }, { once: true })),
  });
  const call = ping(rig, { timeoutMs: 20_000 });
  await until(() => rig.dials.count === 1, 'the dial to start');
  rig.pool.close();
  await assert.rejects(call, ClientClosedError);
  assert.equal(aborted, true);
});

test('close leaves no timer that keeps the event loop alive, not even a caller waiting out a held slot', async () => {
  const timers = (): number => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const baseline = timers();
  const rig = await startRig(identity, servers, pools, { size: 1, onLogin: (frame, on) => { capRefusal(frame, on); return true; } });
  await assert.rejects(ping(rig, { timeoutMs: 2000 }), TooManyConnectionsError); // the slot is now held for 30 s
  const waiting = ping(rig, { timeoutMs: 60_000 }).then(() => 'answered', (error: unknown) => error);
  await new Promise((resolve) => setTimeout(resolve, 20));
  rig.pool.close();
  assert.ok((await waiting) instanceof ClientClosedError);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(timers() <= baseline, `${timers() - baseline} timers outlive close`);
});

// ---- the client holds the pools --------------------------------------------------------------------

async function clientOver(options: { poolSize?: number } = {}): Promise<{ client: RingClient; rig: Rig }> {
  const rig = await startRig(identity, servers, pools, { answer: true });
  const client = await RingClient.connect({
    host: '127.0.0.1', port: rig.ring.server.port, dialTimeoutMs: 5000,
    trust: makeTrustPolicy({ fingerprints: [identity.fingerprint], knownServersPath: false }, [], 1),
    login: new RingLogin({ username: rig.ring.node.username, password: PASSWORD, deriveSalted: standInDerive }),
    ...options,
  });
  clients.push(client);
  return { client, rig };
}

test('poolSize defaults to 8, takes a number from 1 up, and refuses anything else naming the fix', async () => {
  assert.equal((await clientOver()).client.homePool.links.length, 8);
  assert.equal((await clientOver({ poolSize: 3 })).client.homePool.links.length, 3);
  assert.equal((await clientOver({ poolSize: 0 })).client.homePool.links.length, 8);
  for (const bad of [-1, 1.5, Number.NaN]) {
    await assert.rejects(clientOver({ poolSize: bad }), (error: unknown) => error instanceof ConfigError && /poolSize/.test(error.message) && /default of 8/.test(error.message));
  }
});

test('the connection connect() opened is the first link of the home pool, and the rest are dialled when the load needs them', async () => {
  const { client, rig } = await clientOver({ poolSize: 4 });
  assert.equal(rig.ring.logins.count, 1, 'connect() made one login and no more');
  assert.equal(client.homePool.openLinks(), 1);
  assert.equal(client.homePool.address, `127.0.0.1:${rig.ring.server.port}`);
});

test('a pool is kept per address, in its canonical spelling', async () => {
  const { client, rig } = await clientOver();
  const home = client.poolFor(`127.0.0.1:${rig.ring.server.port}`);
  assert.equal(home, client.homePool);
  assert.equal(client.poolFor(`127.0.0.1:${rig.ring.server.port}`), home);
  assert.equal(client.poolFor(`127.0.0.1:0${rig.ring.server.port}`), home, 'a leading zero in the port is the same address');
  const other = client.poolFor('127.0.0.1:1');
  assert.notEqual(other, home);
  assert.equal(other.address, '127.0.0.1:1');
  assert.equal(client.poolFor('[::1]:7434'), client.poolFor('[0:0:0:0:0:0:0:1]:7434'));
  assert.equal(client.poolFor('Node-A.example:7434'), client.poolFor('node-a.example:7434'), 'a host name is compared in lower case');
  assert.notEqual(client.poolFor('localhost:7434'), client.poolFor('127.0.0.1:7434'), 'a name and an address are never equal');
});

test('client.close() closes every pool, the home pool and the ones made for other members', async () => {
  const { client, rig } = await clientOver();
  const other = client.poolFor('127.0.0.1:1');
  client.close();
  await assert.rejects(client.homePool.roundtrip(ADMIN, PING, newRequestId()), ClientClosedError);
  await assert.rejects(other.roundtrip(ADMIN, PING, newRequestId()), ClientClosedError);
  await until(() => rig.ring.server.connections.every((connection) => connection.closed), 'the sockets to close');
});
