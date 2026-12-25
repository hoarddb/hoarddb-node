// SPDX-License-Identifier: Apache-2.0
//
// The one rule for a failed send (unit 8): what a failed dial or a failed send means for the link's backoff,
// the member's status and the call. The Go driver's table (clients/go/ring/failure.go) is the reference and
// this file is that table, row for row: nothing else in the package reads a dial or a write error to decide
// a retry, a backoff or a status. Statuses are the client's own view and say nothing of what the cluster thinks.

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { AbortedError, ConnectionError, TlsTrustError } from '../../src/errors.js';
import { OPCODE } from '../../src/ring/constants.js';
import { TooManyConnectionsError } from '../../src/ring/connection.js';
import { classifyDial, dialRule, type DialFailure, type MemberStatus } from '../../src/ring/failure.js';
import {
  LaggingNodeError, LoginEndedError, LoginHoldingOffError, LoginRefusedError, PasswordChangedError, ServerProofError,
} from '../../src/ring/login.js';
import { CAP_HOLD_MS, MemberPool } from '../../src/ring/pool.js';
import { newRequestId, type Frame } from '../../src/wire/frame.js';
import { Op } from '../../src/wire/opcodes.js';
import { type FakeConnection, type FakeServer } from '../helpers/fake-server.js';
import { document, element, int32, stringElement } from '../helpers/raw-bson.js';
import { startRig, until, type Rig } from '../helpers/ring-pool-rig.js';
import { RING_REPLY } from '../helpers/ring-server.js';
import { makeTlsIdentity, removeTlsIdentity, type TlsIdentity } from '../helpers/tls-identity.js';

const ADMIN = OPCODE.OpRingAdmin;
const PING = new Uint8Array([1, 2, 3, 4]);

let identity: TlsIdentity;
const servers: FakeServer[] = [];
const pools: MemberPool[] = [];

before(() => {
  identity = makeTlsIdentity();
});

afterEach(() => {
  for (const pool of pools.splice(0)) pool.close();
});

after(async () => {
  for (const server of servers) await server.close();
  removeTlsIdentity(identity);
});

const answer = (frame: Frame, on: FakeConnection): void => on.reply(RING_REPLY, frame.requestId, frame.payload);
const capRefusal = (frame: Frame, on: FakeConnection): void =>
  on.reply(Op.ERROR, frame.requestId, document(element(0x10, 'code', int32(0x0d)), stringElement('message', 'connection limit for 127.0.0.1 reached (64, HOARDDB_TCP_MAX_CONNS_PER_IP); retry shortly')));
const ping = (rig: Rig, call: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Frame> => rig.pool.roundtrip(ADMIN, PING, newRequestId(), call);
const refused = (code: number): LoginRefusedError => new LoginRefusedError('a:1', 'ada', code, 'no');
const trust = (code: 'TLS_UNTRUSTED' | 'TLS_FINGERPRINT_MISMATCH' | 'TLS_KEY_CHANGED'): TlsTrustError => new TlsTrustError(code, { message: 'not pinned', operation: 'connect' });
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 15));

// ---- the pure rule ---------------------------------------------------------------------------------

test('classifyDial: one function says what a failed dial means, by the error\'s class and never by its text', () => {
  const refusedDial = new ConnectionError({ message: 'Could not connect to a:1 (ECONNREFUSED)', operation: 'connect' });
  const rows: { name: string; error: unknown; gaveUp: boolean; want: DialFailure }[] = [
    { name: 'the caller\'s deadline cut the dial off', error: new AbortedError({ message: 'aborted', operation: 'connect' }), gaveUp: true, want: 'callerGaveUp' },
    { name: 'a refused connection, with the caller still waiting', error: refusedDial, gaveUp: false, want: 'failed' },
    { name: 'the dial\'s own timeout, with the caller still waiting', error: new ConnectionError({ message: 'the handshake and the login did not finish in 5000 ms', operation: 'connect' }), gaveUp: false, want: 'failed' },
    { name: 'a refusal that is not a failure of this one: the caller gave up in the same instant, so it is put down to the caller', error: refusedDial, gaveUp: true, want: 'callerGaveUp' },
    { name: 'the server\'s per-address limit', error: new TooManyConnectionsError('a:1', 'connection limit reached'), gaveUp: false, want: 'capped' },
    { name: 'the cap is believed even when the caller also gave up', error: new TooManyConnectionsError('a:1', 'connection limit reached'), gaveUp: true, want: 'capped' },
    { name: 'a key that is not pinned', error: trust('TLS_FINGERPRINT_MISMATCH'), gaveUp: false, want: 'untrusted' },
    { name: 'a server the known-servers file does not hold', error: trust('TLS_UNTRUSTED'), gaveUp: false, want: 'untrusted' },
    { name: 'a server whose recorded key changed', error: trust('TLS_KEY_CHANGED'), gaveUp: false, want: 'untrusted' },
    { name: 'a login refused for CREDENTIALS ends the login', error: refused(1), gaveUp: false, want: 'rejected' },
    { name: 'a login refused for EXCHANGE', error: refused(9), gaveUp: false, want: 'rejected' },
    { name: 'a login refused for PROTOCOL_MISMATCH', error: refused(5), gaveUp: false, want: 'rejected' },
    { name: 'a rejected login is final even when the caller also gave up', error: refused(1), gaveUp: true, want: 'rejected' },
    { name: 'a login the driver ended earlier', error: new LoginEndedError(refused(1), 'ada'), gaveUp: false, want: 'rejected' },
    { name: 'the password changed', error: new PasswordChangedError('ada'), gaveUp: false, want: 'rejected' },
    { name: 'a server that could not prove it holds the credential', error: new ServerProofError('a:1', 'ada', 'no proof'), gaveUp: false, want: 'rejected' },
    { name: 'RATE_LIMITED is the server\'s answer to this host, not a verdict on the login: a failed dial', error: refused(6), gaveUp: false, want: 'failed' },
    { name: 'INTERNAL is not a credential failure either', error: refused(8), gaveUp: false, want: 'failed' },
    { name: 'the hold after RATE_LIMITED says nothing about the member', error: new LoginHoldingOffError(Date.now() + 1000, refused(6)), gaveUp: false, want: 'loginWaits' },
    { name: 'a node with another salt inside the grace says nothing about the member', error: new LaggingNodeError('a:1', 'ada'), gaveUp: false, want: 'loginWaits' },
  ];
  for (const row of rows) assert.equal(classifyDial(row.error, row.gaveUp), row.want, row.name);
});

test('dialRule: what each kind of failed dial does to the link\'s backoff and the member\'s status', () => {
  const rows: { kind: DialFailure; ladder: string; status: MemberStatus | 'unchanged'; final: boolean }[] = [
    { kind: 'failed', ladder: 'advances', status: 'dead', final: false },
    { kind: 'callerGaveUp', ladder: 'none', status: 'unchanged', final: false },
    { kind: 'rejected', ladder: 'none', status: 'unchanged', final: true },
    { kind: 'capped', ladder: 'held', status: 'capped', final: false },
    { kind: 'untrusted', ladder: 'held', status: 'untrusted', final: false },
    { kind: 'loginWaits', ladder: 'advances', status: 'unchanged', final: false },
  ];
  for (const row of rows) assert.deepEqual(dialRule(row.kind), { ladder: row.ladder, status: row.status, final: row.final }, row.kind);
});

// ---- the status of a member ------------------------------------------------------------------------

const refusingDial = (error: Error) => (): Promise<never> => Promise.reject(error);

test('a member never dialled is reachable; a member whose dial fails with no connection up is dead, and reachable again the moment a dial succeeds', async () => {
  let fail = true;
  const rig = await startRig(identity, servers, pools, {
    answer: true, size: 2, random: () => 0,
    dial: (real, signal) => (fail ? Promise.reject(new ConnectionError({ message: 'refused', operation: 'connect' })) : real(signal)),
  });
  assert.equal(rig.pool.status, 'reachable');
  await assert.rejects(ping(rig, { timeoutMs: 500 }));
  assert.equal(rig.pool.status, 'dead');
  fail = false;
  await settle();
  await ping(rig, { timeoutMs: 2000 });
  assert.equal(rig.pool.status, 'reachable');
});

test('a member at its cap is capped, not dead, and its slot is held', async () => {
  const rig = await startRig(identity, servers, pools, { size: 1, onLogin: (frame, on) => { capRefusal(frame, on); return true; } });
  await assert.rejects(ping(rig, { timeoutMs: 1000 }), TooManyConnectionsError);
  assert.equal(rig.pool.status, 'capped');
  const state = rig.pool.links[0]?.snapshot();
  assert.ok((state?.dialAt ?? 0) > Date.now() + CAP_HOLD_MS - 5000, 'held for the cap hold');
  assert.equal(state?.backoffMs, 0, 'the ladder is for a server that cannot be reached, not for one that answered');
});

test('a member that fails the trust check is untrusted, its slot is held, and only a dial that succeeds clears it', async () => {
  let untrusted = true;
  const rig = await startRig(identity, servers, pools, {
    answer: true, size: 2,
    dial: (real, signal) => (untrusted ? Promise.reject(trust('TLS_FINGERPRINT_MISMATCH')) : real(signal)),
  });
  await assert.rejects(ping(rig, { timeoutMs: 1000 }), (error: unknown) => error instanceof TlsTrustError);
  assert.equal(rig.pool.status, 'untrusted');
  const held = rig.pool.links[0]?.snapshot();
  assert.ok((held?.dialAt ?? 0) > Date.now() + CAP_HOLD_MS - 5000, 'the slot is held');
  assert.equal(held?.backoffMs, 0, 'the ladder is left alone');
  untrusted = false; // the options changed; the status says so only when a dial succeeds
  assert.equal(rig.pool.status, 'untrusted');
  await ping(rig, { timeoutMs: 2000 }); // the other slot is free to dial, and it succeeds
  assert.equal(rig.pool.status, 'reachable');
});

test('a failed growth dial does not mark the member: a pool that cannot grow is not a pool that is gone', async () => {
  const rig = await startRig(identity, servers, pools, {
    size: 2, onRing: (frame, on) => setTimeout(() => answer(frame, on), 20),
    onLogin: (_frame, on, number) => {
      if (number === 1) return false;
      on.destroy();
      return true;
    },
  });
  await ping(rig, { timeoutMs: 5000 }); // the first connection is up; the load that follows asks for more
  await Promise.all(Array.from({ length: 6 }, () => ping(rig, { timeoutMs: 5000 })));
  assert.equal(rig.pool.status, 'reachable');
  assert.ok(rig.ring.logins.count >= 2, 'the load did try to grow the pool');
});

test('a login the server rejected is final for the whole client: every later call returns it and nothing is dialled again', async () => {
  let rejected = false;
  const rig = await startRig(identity, servers, pools, {
    answer: true, size: 2,
    dial: (real, signal) => (rejected ? Promise.reject(new LoginEndedError(refused(1), 'ada')) : real(signal)),
  });
  await ping(rig); // the first connection logs in
  rejected = true;
  const first = rig.pool.links[0];
  assert.ok(first !== undefined);
  rig.ring.server.connections[0]?.destroy();
  await until(() => !first.up, 'the connection to end');
  await assert.rejects(ping(rig, { timeoutMs: 1000 }), LoginEndedError);
  const dials = rig.dials.count;
  rejected = false; // even a server that would now accept is not asked: dialling with the same user and password cannot succeed
  await assert.rejects(ping(rig, { timeoutMs: 1000 }), LoginEndedError);
  assert.equal(rig.dials.count, dials);
  assert.ok(rig.context.rejected() instanceof LoginEndedError);
});

test('a login that waits (a node still on another salt, the hold after RATE_LIMITED) advances the ladder and leaves the status alone', async () => {
  const rig = await startRig(identity, servers, pools, { answer: true, size: 1, dial: refusingDial(new LaggingNodeError('a:1', 'ada')), random: () => 0 });
  await assert.rejects(ping(rig, { timeoutMs: 500 }), LaggingNodeError);
  assert.equal(rig.pool.status, 'reachable');
  assert.equal(rig.pool.links[0]?.snapshot().backoffMs, 10);
});

// ---- the table of a failed send --------------------------------------------------------------------

interface Observed {
  /** What happened to the link's ladder. */
  backoff: 'none' | 'advanced' | 'held';
  status: MemberStatus;
  /** Whether the link still has the connection the call used. */
  connection: 'kept' | 'ended';
  /** The write_outcome word on the error the call got, or none. */
  outcome: string | undefined;
}

interface Row {
  name: string;
  run: (rig: Rig) => Promise<unknown>;
  rig?: Parameters<typeof startRig>[3];
  want: Observed;
}

const NO_REPLY = { onRing: () => undefined, size: 1, random: () => 0 };

const rows: Row[] = [
  {
    name: 'the caller\'s deadline came while the request waited for its turn on a full connection: nothing written, connection kept, no backoff',
    rig: { ...NO_REPLY, maxInFlight: 1 },
    run: async (rig) => {
      void ping(rig, { timeoutMs: 20_000 }).catch(() => undefined); // takes the connection's one place and is never answered
      await until(() => rig.ring.seen.length === 1, 'the first request to be written');
      return ping(rig, { timeoutMs: 40 });
    },
    want: { backoff: 'none', status: 'reachable', connection: 'kept', outcome: 'not_applied' },
  },
  {
    name: 'no answer before the caller\'s deadline: every byte went, connection kept, no backoff, outcome unknown',
    rig: NO_REPLY,
    run: (rig) => ping(rig, { timeoutMs: 40 }),
    want: { backoff: 'none', status: 'reachable', connection: 'kept', outcome: 'unknown' },
  },
  {
    name: 'the frame is over the size limit: nothing written, connection kept, no backoff',
    rig: { answer: true, size: 1 },
    run: async (rig) => {
      await ping(rig); // connection up
      return rig.pool.roundtrip(ADMIN, new Uint8Array(33_554_432), newRequestId(), { timeoutMs: 2000 });
    },
    want: { backoff: 'none', status: 'reachable', connection: 'kept', outcome: 'not_applied' },
  },
  {
    name: 'the connection ended before the server ever answered on it: the request may have left so its outcome is unknown, the ladder advances, the member is not given up for one redial',
    rig: { size: 1, random: () => 0, onRing: (_frame, on) => on.destroy() },
    run: (rig) => ping(rig, { timeoutMs: 2000 }),
    want: { backoff: 'advanced', status: 'reachable', connection: 'ended', outcome: 'unknown' },
  },
  {
    name: 'the connection ended after the server had answered on it: ended, outcome unknown, and no wait before the next dial',
    rig: {
      size: 1, random: () => 0,
      onRing: (frame, on) => {
        if (frame.payload.length === 4 && frame.payload[0] === 1) {
          answer(frame, on);
          return;
        }
        on.destroy();
      },
    },
    run: async (rig) => {
      await ping(rig); // answered: the connection is proven
      return rig.pool.roundtrip(ADMIN, Uint8Array.of(9, 9), newRequestId(), { timeoutMs: 2000 });
    },
    want: { backoff: 'none', status: 'reachable', connection: 'ended', outcome: 'unknown' },
  },
  {
    name: 'the server answered with a refusal: connection kept and proven, the ladder reset, the member reachable',
    rig: { size: 1, onRing: (frame, on) => on.reply(Op.ERROR, frame.requestId, document(element(0x10, 'code', int32(0x03)), stringElement('message', 'no such thing'))) },
    run: (rig) => ping(rig, { timeoutMs: 2000 }),
    want: { backoff: 'none', status: 'reachable', connection: 'kept', outcome: undefined },
  },
  {
    name: 'a dial failed: the ladder advances, and with no link up the member is dead',
    rig: { size: 1, random: () => 0, dial: () => Promise.reject(new ConnectionError({ message: 'refused', operation: 'connect' })) },
    run: (rig) => ping(rig, { timeoutMs: 500 }),
    want: { backoff: 'advanced', status: 'dead', connection: 'ended', outcome: 'not_applied' },
  },
  {
    name: 'a dial was cut off by the caller\'s own deadline: nothing about the member, no backoff',
    rig: { size: 1, dial: (_real, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new AbortedError({ message: 'aborted', operation: 'connect' })), { once: true })) },
    run: (rig) => ping(rig, { timeoutMs: 30 }),
    want: { backoff: 'none', status: 'reachable', connection: 'ended', outcome: 'not_applied' },
  },
  {
    name: 'a dial was refused for the server\'s cap: the slot is held, the member is capped, not dead',
    rig: { size: 1, onLogin: (frame, on) => { capRefusal(frame, on); return true; } },
    run: (rig) => ping(rig, { timeoutMs: 1000 }),
    want: { backoff: 'held', status: 'capped', connection: 'ended', outcome: 'not_applied' },
  },
  {
    name: 'a dial failed the trust check: the slot is held and the member is untrusted',
    rig: { size: 1, dial: () => Promise.reject(trust('TLS_FINGERPRINT_MISMATCH')) },
    run: (rig) => ping(rig, { timeoutMs: 1000 }),
    want: { backoff: 'held', status: 'untrusted', connection: 'ended', outcome: 'not_applied' },
  },
];

for (const row of rows) {
  test(`the failed-send table: ${row.name}`, async () => {
    const rig = await startRig(identity, servers, pools, row.rig ?? {});
    const outcome = await row.run(rig).then(() => undefined, (error: unknown) => (error as { writeOutcome?: string }).writeOutcome);
    await settle();
    const link = rig.pool.links[0];
    assert.ok(link !== undefined);
    const state = link.snapshot();
    const backoff = state.dialAt > Date.now() + 1000 ? 'held' : state.backoffMs > 0 ? 'advanced' : 'none';
    assert.deepEqual({ backoff, status: rig.pool.status, connection: state.up ? 'kept' : 'ended', outcome }, row.want, row.name);
  });
}
