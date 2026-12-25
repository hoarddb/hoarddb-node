// SPDX-License-Identifier: Apache-2.0
//
// The ring connection against an in-process server with a real TLS 1.3 handshake and the real login
// exchange (the derivation is a fast stand-in; Argon2id is proven in ring-argon2.test.ts). What is proven
// here and nowhere else can break quietly: the key is judged before the first byte is written, a reply is
// matched to the request id it answers whatever the order, a socket that is not taking bytes stops
// admitting requests, the server's cap refusal says how to fix it, and a caller's deadline is the caller's
// own and never ends the connection. A real server is the live tests' (unit 14).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AbortedError, ClientClosedError, ConnectionError, InvalidArgumentError, OverloadedError, ProtocolError, RequestTimeoutError, TlsTrustError,
} from '../../src/errors.js';
import { RingConnection, TOO_MANY_CONNECTIONS_FIX, TooManyConnectionsError, type RingConnectionOptions } from '../../src/ring/connection.js';
import { LoginRefusedError, RingLogin } from '../../src/ring/login.js';
import { makeTrustPolicy, type TrustPolicy } from '../../src/trust.js';
import { MAX_LENGTH, newRequestId, requestIdHex, type Frame } from '../../src/wire/frame.js';
import { Op } from '../../src/wire/opcodes.js';
import { FakeScramNode, saltOf, standInDerive } from '../helpers/fake-scram-node.js';
import { type FakeConnection, type FakeServer } from '../helpers/fake-server.js';
import { PASSWORD, RING_REPLY, USER, startRingServer, type Ring } from '../helpers/ring-server.js';
import { makeTlsIdentity, removeTlsIdentity, type TlsIdentity } from '../helpers/tls-identity.js';

const KEYED = 220;

let identity: TlsIdentity;
const servers: FakeServer[] = [];
const connections: RingConnection[] = [];
const scratch: string[] = [];

before(() => {
  identity = makeTlsIdentity();
});

after(async () => {
  for (const connection of connections) connection.close();
  for (const server of servers) await server.close();
  for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
  removeTlsIdentity(identity);
});

/** Waits for a condition the test cannot await directly. */
async function until(condition: () => boolean, what: string, limitMs = 3000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > limitMs) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const ringServer = (options: Parameters<typeof startRingServer>[1] = {}): Promise<Ring> => startRingServer(identity, options, servers);

const pinned = (): TrustPolicy => makeTrustPolicy({ fingerprints: [identity.fingerprint], knownServersPath: false }, [], 1);

const loginFor = (node: FakeScramNode, password = PASSWORD): RingLogin => new RingLogin({ username: node.username, password, deriveSalted: standInDerive });

async function dial(ring: Ring, overrides: Partial<RingConnectionOptions> = {}): Promise<RingConnection> {
  const connection = await RingConnection.dial({ host: '127.0.0.1', port: ring.server.port, trust: pinned(), login: loginFor(ring.node), dialTimeoutMs: 5000, ...overrides });
  connections.push(connection);
  return connection;
}

const payloadOf = (...bytes: number[]): Uint8Array => Uint8Array.from(bytes);
const idOf = (last: number): Uint8Array => Uint8Array.from({ length: 16 }, (_unused, index) => (index === 15 ? last : 0x70));

// ---- dial: trust, then the login ---------------------------------------------------------------------

test('a dial judges the key, logs in with the challenge exchange and reports the server\'s minimum password length', async () => {
  const ring = await ringServer();
  const connection = await dial(ring);
  assert.equal(connection.closed, false);
  assert.equal(connection.address, `127.0.0.1:${ring.server.port}`);
  assert.equal(connection.fingerprint, identity.fingerprint);
  assert.equal(connection.passwordMinLength, 12);
  assert.equal(ring.node.opened, 1);
  assert.equal(ring.node.proofs, 1);
});

test('a dial nothing listens for fails with the socket\'s own error as its cause', async () => {
  // The message carries the code; the cause carries what a program needs to tell a refused port from an
  // unreachable host (errno, syscall, address), and was dropped.
  const ring = await ringServer();
  const port = ring.server.port;
  await ring.server.close();
  const failure = await RingConnection.dial({ host: '127.0.0.1', port, trust: pinned(), login: loginFor(ring.node), dialTimeoutMs: 5000 }).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(failure instanceof ConnectionError, String(failure));
  assert.match(failure.message, /ECONNREFUSED/);
  const cause = failure.cause as NodeJS.ErrnoException | undefined;
  assert.ok(cause instanceof Error, 'the socket error is the cause');
  assert.equal(cause.code, 'ECONNREFUSED');
  assert.equal(cause.syscall, 'connect');
});

test('a key that is not the pinned one is refused before a byte is written: the login is never sent', async () => {
  const ring = await ringServer();
  const wrong = makeTrustPolicy({ fingerprints: [`SHA256:${'ab'.repeat(32)}`], knownServersPath: false }, [], 1);
  const error = await RingConnection.dial({ host: '127.0.0.1', port: ring.server.port, trust: wrong, login: loginFor(ring.node), dialTimeoutMs: 5000 }).catch((caught: unknown) => caught);
  assert.ok(error instanceof TlsTrustError && error.code === 'TLS_FINGERPRINT_MISMATCH', String(error));
  assert.equal(ring.server.totalBytesReceived(), 0, 'an untrusted server was sent nothing');
  assert.equal(ring.node.opened, 0);
});

test('the known-servers file decides: a recorded key is trusted, an unknown server and a changed key are refused with nothing sent', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hoarddb-ring-known-'));
  scratch.push(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const ring = await ringServer();
  const address = `127.0.0.1:${ring.server.port}`;
  const policyOf = (lines: string): TrustPolicy => {
    const path = join(directory, `known_servers_${Math.random().toString(36).slice(2)}`);
    writeFileSync(path, lines, { mode: 0o600 });
    return makeTrustPolicy({ knownServersPath: path }, [], 1);
  };
  const login = (): RingLogin => loginFor(ring.node);
  const connection = await RingConnection.dial({ host: '127.0.0.1', port: ring.server.port, trust: policyOf(`${address} ${identity.publicKeyHex}\n`), login: login(), dialTimeoutMs: 5000 });
  connections.push(connection);
  assert.equal(ring.node.opened, 1);

  const unknown = await RingConnection.dial({ host: '127.0.0.1', port: ring.server.port, trust: policyOf(''), login: login(), dialTimeoutMs: 5000 }).catch((caught: unknown) => caught);
  assert.ok(unknown instanceof TlsTrustError && unknown.code === 'TLS_UNTRUSTED', String(unknown));
  const changed = await RingConnection.dial({ host: '127.0.0.1', port: ring.server.port, trust: policyOf(`${address} ${'cd'.repeat(32)}\n`), login: login(), dialTimeoutMs: 5000 }).catch((caught: unknown) => caught);
  assert.ok(changed instanceof TlsTrustError && changed.code === 'TLS_KEY_CHANGED', String(changed));
  assert.equal(ring.node.opened, 1, 'only the trusted dial sent a login');
});

test('a server with no ALPN is refused as a protocol error', async () => {
  const ring = await ringServer({ extra: { alpn: false } });
  const error = await RingConnection.dial({ host: '127.0.0.1', port: ring.server.port, trust: pinned(), login: loginFor(ring.node), dialTimeoutMs: 5000 }).catch((caught: unknown) => caught);
  assert.ok(error instanceof ProtocolError, String(error));
  assert.equal(ring.node.opened, 0);
});

test('a login the server refuses fails the dial with the refusal, and the socket is closed', async () => {
  const ring = await ringServer({ node: new FakeScramNode(USER, 'not the password', saltOf(1)) });
  const error = await RingConnection.dial({ host: '127.0.0.1', port: ring.server.port, trust: pinned(), login: loginFor(ring.node, PASSWORD), dialTimeoutMs: 5000 }).catch((caught: unknown) => caught);
  assert.ok(error instanceof LoginRefusedError && error.reason === 'CREDENTIALS', String(error));
  await until(() => ring.server.connections[0]?.closed === true, 'the server to see the socket close');
});

test('a server that accepts the handshake and never answers the login fails the dial at its own time limit', async () => {
  const ring = await ringServer({ extra: { onFrame: () => undefined } });
  const started = Date.now();
  const error = await RingConnection.dial({ host: '127.0.0.1', port: ring.server.port, trust: pinned(), login: loginFor(ring.node), dialTimeoutMs: 150 }).catch((caught: unknown) => caught);
  assert.ok(error instanceof ConnectionError && /150 ms/.test(error.message), String(error));
  assert.ok(Date.now() - started < 2000);
});

test('the server\'s cap refusal is a TooManyConnectionsError that names the fix, whether it comes before the login or in answer to it', async () => {
  const refusal = {
    code: 13,
    message: 'connection limit for 127.0.0.1 reached (64, HOARDDB_TCP_MAX_CONNS_PER_IP); retry shortly',
  };
  const speaksFirst = await ringServer({
    extra: {
      onFrame: () => undefined,
      onConnect: (conn) => {
        conn.replyDoc(Op.ERROR, new Uint8Array(16), refusal);
        conn.end();
      },
    },
  });
  const answersLogin = await ringServer({ extra: { onFrame: (frame, conn) => conn.replyDoc(Op.ERROR, frame.requestId, refusal) } });
  for (const ring of [speaksFirst, answersLogin]) {
    const error = await RingConnection.dial({ host: '127.0.0.1', port: ring.server.port, trust: pinned(), login: loginFor(ring.node), dialTimeoutMs: 5000 }).catch((caught: unknown) => caught);
    assert.ok(error instanceof TooManyConnectionsError && error instanceof OverloadedError, String(error));
    assert.match(error.message, /refused this connection \(too many connections from this host\)/);
    assert.match(error.message, /connection limit for 127\.0\.0\.1 reached \(64, HOARDDB_TCP_MAX_CONNS_PER_IP\)\./, 'the server\'s words, without "retry shortly"');
    assert.ok(!/retry shortly/.test(error.message));
    assert.ok(error.message.includes(TOO_MANY_CONNECTIONS_FIX));
    assert.match(TOO_MANY_CONNECTIONS_FIX, /lower poolSize/);
    assert.match(TOO_MANY_CONNECTIONS_FIX, /8 connections to each member/);
    assert.match(TOO_MANY_CONNECTIONS_FIX, /HOARDDB_TCP_MAX_CONNS_PER_IP/);
    assert.equal(error.retryable, true);
  }
});

test('a server that closes the socket without a word during the login may be at its limit, and the error says so', async () => {
  const ring = await ringServer({ extra: { onFrame: (_frame, conn) => conn.destroy() } });
  const error = await RingConnection.dial({ host: '127.0.0.1', port: ring.server.port, trust: pinned(), login: loginFor(ring.node), dialTimeoutMs: 5000 }).catch((caught: unknown) => caught);
  assert.ok(error instanceof ConnectionError, String(error));
  assert.match(error.message, /refusing connections from this host past its limit/);
  assert.match(error.message, /HOARDDB_TCP_MAX_CONNS_PER_IP/);
});

// ---- requests in flight, matched by request id ---------------------------------------------------------

test('replies are matched by request id and may come in any order', async () => {
  const ring = await ringServer();
  const connection = await dial(ring);
  const ids = [idOf(1), idOf(2), idOf(3)];
  const answers = ids.map((id, index) => connection.request(KEYED, payloadOf(index), { id }));
  await until(() => ring.seen.length === 3, 'the three requests to arrive');
  assert.equal(connection.inFlight, 3);
  for (const index of [2, 0, 1]) {
    const entry = ring.seen[index] as Ring['seen'][number];
    entry.on.reply(RING_REPLY, entry.frame.requestId, payloadOf(0xa0 + index));
  }
  const frames = await Promise.all(answers);
  frames.forEach((frame, index) => {
    assert.equal(frame.opcode, RING_REPLY);
    assert.equal(requestIdHex(frame.requestId), requestIdHex(ids[index] as Uint8Array));
    assert.deepEqual([...frame.payload], [0xa0 + index], `the reply of request ${index} is its own`);
  });
  assert.equal(connection.inFlight, 0);
});

test('a request without an id gets a fresh one each time, and the id it was sent with is the id on the wire', async () => {
  const ring = await ringServer({ answer: true });
  const connection = await dial(ring);
  await connection.request(KEYED, payloadOf(1, 2, 3, 4));
  await connection.request(KEYED, payloadOf(1, 2, 3, 4));
  assert.notEqual(requestIdHex((ring.seen[0] as Ring['seen'][number]).frame.requestId), requestIdHex((ring.seen[1] as Ring['seen'][number]).frame.requestId));
  const mine = newRequestId();
  const frame = await connection.request(KEYED, payloadOf(9, 9, 9, 9), { id: mine });
  assert.equal(requestIdHex(frame.requestId), requestIdHex(mine));
  assert.equal(requestIdHex((ring.seen[2] as Ring['seen'][number]).frame.requestId), requestIdHex(mine));
});

test('a reply for an id nobody is waiting for is dropped and the connection goes on', async () => {
  const ring = await ringServer();
  const connection = await dial(ring);
  const answer = connection.request(KEYED, payloadOf(1), { id: idOf(1) });
  await until(() => ring.seen.length === 1, 'the request to arrive');
  const entry = ring.seen[0] as Ring['seen'][number];
  entry.on.reply(RING_REPLY, idOf(99), payloadOf(0xee));
  entry.on.reply(RING_REPLY, entry.frame.requestId, payloadOf(0x11));
  assert.deepEqual([...(await answer).payload], [0x11]);
  assert.equal(connection.closed, false);
});

test('an id of all zeros, an id already in flight and a payload over the frame limit are refused before anything is sent', async () => {
  const ring = await ringServer();
  const connection = await dial(ring);
  await assert.rejects(connection.request(KEYED, payloadOf(1), { id: new Uint8Array(16) }), (error: unknown) => error instanceof InvalidArgumentError && /zero/.test(error.message));
  const first = connection.request(KEYED, payloadOf(1), { id: idOf(5) });
  await assert.rejects(connection.request(KEYED, payloadOf(2), { id: idOf(5) }), (error: unknown) => error instanceof InvalidArgumentError && /already in flight/.test(error.message));
  await assert.rejects(connection.request(KEYED, new Uint8Array(MAX_LENGTH), {}), (error: unknown) => error instanceof InvalidArgumentError && /Send it as several smaller requests/.test(error.message));
  await until(() => ring.seen.length === 1, 'the first request to arrive');
  assert.equal(ring.seen.length, 1, 'only the valid request was sent');
  const entry = ring.seen[0] as Ring['seen'][number];
  entry.on.reply(RING_REPLY, entry.frame.requestId, payloadOf(1));
  await first;
  assert.equal(connection.closed, false);
});

test('nothing is admitted past maxInFlight: the rest wait in order and go out as replies free the slots', async () => {
  const ring = await ringServer();
  const connection = await dial(ring, { maxInFlight: 2 });
  const answers = Array.from({ length: 5 }, (_unused, index) => connection.request(KEYED, payloadOf(index), { id: idOf(index + 1) }));
  await until(() => ring.seen.length === 2, 'two requests to arrive');
  await pause(60);
  assert.equal(ring.seen.length, 2, 'only two requests reached the server');
  assert.equal(connection.inFlight, 2);
  assert.equal(connection.queued, 3);
  for (let served = 0; served < 5; served += 1) {
    await until(() => ring.seen.length > served, `request ${served} to arrive`);
    const entry = ring.seen[served] as Ring['seen'][number];
    assert.equal(entry.frame.payload[0], served, 'requests arrive in the order they were made');
    assert.ok(connection.inFlight <= 2);
    entry.on.reply(RING_REPLY, entry.frame.requestId, payloadOf(served));
  }
  const frames = await Promise.all(answers);
  assert.deepEqual(frames.map((frame) => frame.payload[0]), [0, 1, 2, 3, 4]);
});

// ---- a full socket stops admission ----------------------------------------------------------------------

const MEBIBYTE = new Uint8Array(1024 * 1024);

test('a full socket stops admission: requests wait until the server takes bytes again, then all are answered', async () => {
  const ring = await ringServer({ answer: true });
  const connection = await dial(ring);
  (ring.server.connections[0] as FakeConnection).pause();
  const answers: Promise<Frame>[] = [];
  for (let sent = 0; sent < 64; sent += 1) answers.push(connection.request(KEYED, MEBIBYTE));
  await until(() => connection.blocked, 'the socket to fill');
  await pause(50);
  assert.equal(connection.blocked, true);
  assert.ok(connection.queued > 0, 'requests wait outside the socket');
  assert.equal(connection.inFlight + connection.queued, 64);
  const written = connection.inFlight;
  const late = connection.request(KEYED, payloadOf(1, 2, 3, 4));
  assert.equal(connection.inFlight, written, 'a request made now is not written');
  (ring.server.connections[0] as FakeConnection).resume();
  const frames = await Promise.all([...answers, late]);
  assert.equal(frames.length, 65);
  assert.equal(connection.queued, 0);
  assert.equal(connection.blocked, false);
});

test('a socket that takes no bytes for the stall limit is ended, and every request is refused with the reason', async () => {
  const ring = await ringServer();
  const connection = await dial(ring, { writeStallMs: 120 });
  (ring.server.connections[0] as FakeConnection).pause();
  const answers = Array.from({ length: 64 }, () => connection.request(KEYED, MEBIBYTE));
  const settled = await Promise.allSettled(answers);
  assert.ok(settled.every((result) => result.status === 'rejected' && result.reason instanceof ConnectionError));
  const reason = (settled[0] as PromiseRejectedResult).reason as ConnectionError;
  assert.match(reason.message, /took no bytes for 120 ms/);
  assert.match(reason.message, /poolSize/);
  assert.equal(connection.closed, true);
});

// ---- a caller's deadline never ends the connection ------------------------------------------------------

test('a caller\'s timeout ends that request and nothing else: the connection lives, and the late reply is dropped', async () => {
  const ring = await ringServer();
  const connection = await dial(ring);
  const error = await connection.request(KEYED, payloadOf(1), { id: idOf(1), timeoutMs: 40 }).catch((caught: unknown) => caught);
  assert.ok(error instanceof RequestTimeoutError, String(error));
  assert.match(error.message, /the server may or may not have applied it/);
  assert.match(error.message, /same request id/);
  assert.equal(error.writeOutcome, 'unknown');
  assert.equal(connection.closed, false);
  assert.equal(connection.inFlight, 0, 'the id is forgotten');
  const entry = ring.seen[0] as Ring['seen'][number];
  entry.on.reply(RING_REPLY, entry.frame.requestId, payloadOf(0xdd));
  const next = connection.request(KEYED, payloadOf(2), { id: idOf(2) });
  await until(() => ring.seen.length === 2, 'the next request');
  const second = ring.seen[1] as Ring['seen'][number];
  second.on.reply(RING_REPLY, second.frame.requestId, payloadOf(0x22));
  assert.deepEqual([...(await next).payload], [0x22]);
  assert.equal(connection.closed, false);
});

test('a caller\'s abort signal ends that request and nothing else', async () => {
  const ring = await ringServer({ answer: true });
  const connection = await dial(ring);
  const controller = new AbortController();
  const stuck = connection.request(KEYED, payloadOf(1), { id: idOf(1), signal: controller.signal });
  controller.abort(new Error('the caller moved on'));
  const error = await stuck.catch((caught: unknown) => caught);
  assert.ok(error instanceof AbortedError, String(error));
  assert.equal(connection.closed, false);
  assert.deepEqual([...(await connection.request(KEYED, payloadOf(5, 6, 7, 8))).payload], [5, 6, 7, 8]);
  const already = new AbortController();
  already.abort();
  const refused = await connection.request(KEYED, payloadOf(1), { signal: already.signal }).catch((caught: unknown) => caught);
  assert.ok(refused instanceof AbortedError && refused.writeOutcome === 'not_applied', String(refused));
});

test('a deadline that comes while a request waits for a slot leaves the connection alone and the request unsent', async () => {
  const ring = await ringServer();
  const connection = await dial(ring, { maxInFlight: 1 });
  const holder = connection.request(KEYED, payloadOf(1), { id: idOf(1) });
  await until(() => ring.seen.length === 1, 'the first request');
  const waiting = await connection.request(KEYED, payloadOf(2), { id: idOf(2), timeoutMs: 40 }).catch((caught: unknown) => caught);
  assert.ok(waiting instanceof RequestTimeoutError && waiting.writeOutcome === 'not_applied', String(waiting));
  assert.equal(connection.queued, 0);
  assert.equal(connection.closed, false);
  assert.equal(ring.seen.length, 1, 'the request that never got a slot was never sent');
  const entry = ring.seen[0] as Ring['seen'][number];
  entry.on.reply(RING_REPLY, entry.frame.requestId, payloadOf(1));
  await holder;
});

// ---- the connection ends --------------------------------------------------------------------------------

test('a server that closes the socket fails every request in flight with one error, and later requests are refused as not sent', async () => {
  const ring = await ringServer();
  const connection = await dial(ring);
  const answers = [connection.request(KEYED, payloadOf(1), { id: idOf(1) }), connection.request(KEYED, payloadOf(2), { id: idOf(2) })];
  await until(() => ring.seen.length === 2, 'both requests');
  ring.server.connections[0]?.destroy();
  const settled = await Promise.allSettled(answers);
  assert.ok(settled.every((result) => result.status === 'rejected' && result.reason instanceof ConnectionError));
  assert.equal((settled[0] as PromiseRejectedResult).reason, (settled[1] as PromiseRejectedResult).reason, 'the same error for both');
  assert.equal(connection.closed, true);
  const later = await connection.request(KEYED, payloadOf(3)).catch((caught: unknown) => caught);
  assert.ok(later instanceof ConnectionError && later.writeOutcome === 'not_applied', String(later));
});

test('an error that says the login is gone ends the connection after it is delivered to the request it answers', async () => {
  const ring = await ringServer();
  const connection = await dial(ring);
  const answer = connection.request(KEYED, payloadOf(1), { id: idOf(1) });
  await until(() => ring.seen.length === 1, 'the request');
  const entry = ring.seen[0] as Ring['seen'][number];
  entry.on.replyDoc(Op.ERROR, entry.frame.requestId, { code: 12, message: 'not authenticated' });
  const frame = await answer;
  assert.equal(frame.opcode, Op.ERROR);
  await until(() => connection.closed, 'the connection to end');
  const later = await connection.request(KEYED, payloadOf(2)).catch((caught: unknown) => caught);
  assert.ok(later instanceof ConnectionError && /revoked the login/.test(later.message), String(later));
});

test('an error frame with no request id ends the connection with the server\'s own words', async () => {
  const ring = await ringServer();
  const connection = await dial(ring);
  const answer = connection.request(KEYED, payloadOf(1), { id: idOf(1) });
  await until(() => ring.seen.length === 1, 'the request');
  (ring.seen[0] as Ring['seen'][number]).on.replyDoc(Op.ERROR, new Uint8Array(16), { code: 13, message: 'server connection limit reached (1000, HOARDDB_TCP_MAX_CONNS); retry shortly' });
  const error = await answer.catch((caught: unknown) => caught);
  assert.ok(error instanceof TooManyConnectionsError, String(error));
  assert.equal(connection.closed, true);
});

test('bytes that are not a frame end the connection with a protocol error', async () => {
  const ring = await ringServer();
  const connection = await dial(ring);
  const answer = connection.request(KEYED, payloadOf(1), { id: idOf(1) });
  await until(() => ring.seen.length === 1, 'the request');
  (ring.seen[0] as Ring['seen'][number]).on.writeRaw(Uint8Array.of(9, 255, 255, 255, 255, 0));
  const error = await answer.catch((caught: unknown) => caught);
  assert.ok(error instanceof ProtocolError, String(error));
  assert.equal(connection.closed, true);
});

test('close refuses what is in flight and what waits, runs the close listeners once, and leaves no timer behind', async () => {
  const ring = await ringServer();
  const timersBefore = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const connection = await RingConnection.dial({ host: '127.0.0.1', port: ring.server.port, trust: pinned(), login: loginFor(ring.node), dialTimeoutMs: 5000, maxInFlight: 1, writeStallMs: 5000 });
  const reasons: (Error | undefined)[] = [];
  connection.onClose((reason) => reasons.push(reason));
  const inFlight = connection.request(KEYED, payloadOf(1), { id: idOf(1), timeoutMs: 60_000 });
  const waiting = connection.request(KEYED, payloadOf(2), { id: idOf(2), timeoutMs: 60_000 });
  await until(() => ring.seen.length === 1, 'the first request');
  connection.close();
  connection.close();
  const settled = await Promise.allSettled([inFlight, waiting]);
  assert.ok(settled.every((result) => result.status === 'rejected' && result.reason instanceof ClientClosedError));
  assert.equal(connection.closed, true);
  assert.equal(reasons.length, 1);
  await until(() => ring.server.connections[0]?.closed === true, 'the server to see the close');
  await pause(20);
  const timersAfter = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  assert.ok(timersAfter <= timersBefore, `${timersAfter - timersBefore} timers left after close`);
  await assert.rejects(connection.request(KEYED, payloadOf(3)), ClientClosedError);
});
