// SPDX-License-Identifier: Apache-2.0
//
// The login of a ring connection: what it sends, what it keeps and what ends it. Each test runs the whole
// exchange against a node that holds the account (test/helpers/fake-scram-node.ts), with a fast stand-in for
// the derivation; the real Argon2id is proven in ring-argon2.test.ts. The Go driver's login tests are the
// reference for every rule here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import { AuthenticationError } from '../../src/errors.js';
import {
  ChallengeRefusedError, LAG_GRACE_MS, LaggingNodeError, LoginEndedError, LoginHoldingOffError, LoginRefusedError, PasswordChangedError,
  RATE_LIMITED_HOLD_MS, RingLogin, ServerProofError, type LoginOptions, type LoginTransport,
} from '../../src/ring/login.js';
import { AUTH, AUTH_FAIL, FakeScramNode, authFailFrame, frameOf, saltOf, standInDerive } from '../helpers/fake-scram-node.js';

const USER = 'ada';
const PASSWORD = 'correct horse battery staple';

/** A clock the test moves. */
class Clock {
  now = 1_800_000_000_000;
  advance(ms: number): void {
    this.now += ms;
  }
}

function loginFor(node: FakeScramNode, overrides: Partial<LoginOptions> = {}, clock: Clock = new Clock()): { login: RingLogin; derives: { count: number }; clock: Clock } {
  const derives = { count: 0 };
  const login = new RingLogin({
    username: node.username, password: PASSWORD, clientName: 'login-test', now: () => clock.now, deriveSalted: standInDerive,
    onDerive: () => {
      derives.count += 1;
    },
    ...overrides,
  });
  return { login, derives, clock };
}

const exchangeOn = (login: RingLogin, node: FakeScramNode): ReturnType<RingLogin['exchange']> => login.exchange(node.connection(), node.address);

test('the lag grace is five seconds and a rate-limited login is held off for five seconds', () => {
  assert.equal(LAG_GRACE_MS, 5000);
  assert.equal(RATE_LIMITED_HOLD_MS, 5000);
});

test('an exchange logs in, sends the opening frame the vectors show and reports what the server said', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  const { login } = loginFor(node);
  const info = await exchangeOn(login, node);
  assert.deepEqual(info, { serverVersion: 'fake-1.3', protocolVersion: 1, capabilities: [], passwordMinLength: 12 });
  const opening = node.requests[0] as Record<string, unknown>;
  assert.deepEqual(Object.keys(opening), ['mechanism', 'message', 'protocol_version', 'capabilities', 'client']);
  assert.equal(opening['mechanism'], 'scram-argon2id');
  assert.match(opening['message'] as string, /^n,,n=ada,r=[A-Za-z0-9+/]{32}$/);
  assert.equal(opening['protocol_version'], 1n);
  assert.deepEqual(opening['capabilities'], []);
  assert.equal(opening['client'], 'login-test');
  assert.deepEqual(Object.keys(node.requests[1] as Record<string, unknown>), ['message'], 'the second frame is the proof alone');
});

test('a user name with a comma and an equals sign logs in', async () => {
  const node = new FakeScramNode('ops,team=blue', PASSWORD, saltOf(1));
  const { login } = loginFor(node);
  await exchangeOn(login, node);
  assert.match(node.clientFirsts[0] as string, /^n,,n=ops=2Cteam=3Dblue,r=/);
});

test('the keys are derived once however many connections log in, and at once', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  const { login, derives } = loginFor(node);
  await Promise.all(Array.from({ length: 8 }, () => exchangeOn(login, node)));
  await exchangeOn(login, node);
  assert.equal(derives.count, 1);
  assert.equal(node.opened, 9);
});

test('every connection sends a fresh nonce', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  const { login } = loginFor(node);
  for (let attempt = 0; attempt < 4; attempt += 1) await exchangeOn(login, node);
  assert.equal(new Set(node.clientFirsts).size, 4);
});

/** A login that has ended refuses at ready() and never touches a transport. */
async function assertEndedWithoutDial(login: RingLogin, node: FakeScramNode, first: unknown): Promise<void> {
  const opened = node.opened;
  assert.throws(() => login.ready(), (error: unknown) => error === first || (error instanceof Error && error.cause === first));
  await assert.rejects(exchangeOn(login, node));
  assert.equal(node.opened, opened, 'an ended login does not open an exchange');
}

test('a forged server signature ends the login with ServerProofError', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  node.authOk = () => ({ success: true, protocol_version: 1n, server_version: 'fake-1.3', server_final: `v=${'A'.repeat(43)}=` });
  const { login } = loginFor(node);
  const error = await exchangeOn(login, node).catch((caught: unknown) => caught);
  assert.ok(error instanceof ServerProofError, String(error));
  assert.match((error as Error).message, /could not prove it holds the credential of user "ada"/);
  await assertEndedWithoutDial(login, node, error);
});

test('an AUTH_OK with no server_final ends the login with ServerProofError', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  node.authOk = () => ({ success: true, protocol_version: 1n, server_version: 'fake-1.3' });
  const { login } = loginFor(node);
  const error = await exchangeOn(login, node).catch((caught: unknown) => caught);
  assert.ok(error instanceof ServerProofError && /carries no server_final/.test(error.message), String(error));
  await assertEndedWithoutDial(login, node, error);
});

test('the server_final is checked before any other field of AUTH_OK is read', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  node.authOk = () => ({ success: true, server_version: 'fake-1.3', capabilities: 'not-a-list', server_final: `v=${'B'.repeat(43)}=` });
  const { login } = loginFor(node);
  assert.ok((await exchangeOn(login, node).catch((caught: unknown) => caught)) instanceof ServerProofError);
});

test('a challenge outside the window is refused, and nothing is derived or sent', async () => {
  const overrides: Record<string, (clientNonce: string) => string> = {
    'memory 1 GiB': (nonce) => `r=${nonce}${'s'.repeat(32)},s=AQEBAQEBAQEBAQEBAQEBAQ==,i=3,k=1048576,l=4`,
    'one pass': (nonce) => `r=${nonce}${'s'.repeat(32)},s=AQEBAQEBAQEBAQEBAQEBAQ==,i=1,k=65536,l=4`,
    'eight-byte salt': (nonce) => `r=${nonce}${'s'.repeat(32)},s=AQEBAQEBAQE=,i=3,k=65536,l=4`,
  };
  for (const [name, override] of Object.entries(overrides)) {
    const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
    node.challengeOverride = override;
    const { login, derives } = loginFor(node);
    const error = await exchangeOn(login, node).catch((caught: unknown) => caught);
    assert.ok(error instanceof ChallengeRefusedError && /outside the work this driver derives at/.test(error.message), `${name}: ${String(error)}`);
    assert.equal(derives.count, 0, name);
    assert.equal(node.proofs, 0, name);
  }
});

test('a challenge whose nonce does not extend the client\'s is answered with nothing, and does not end the login', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  node.challengeOverride = () => `r=${'x'.repeat(64)},s=AQEBAQEBAQEBAQEBAQEBAQ==,i=3,k=65536,l=4`;
  const { login, derives } = loginFor(node);
  const error = await exchangeOn(login, node).catch((caught: unknown) => caught);
  assert.ok(error instanceof ChallengeRefusedError && /does not start with the nonce this client sent/.test(error.message), String(error));
  assert.equal(derives.count, 0);
  assert.equal(node.proofs, 0);
  node.challengeOverride = undefined;
  await exchangeOn(login, node);
});

test('a node with another salt is a lagging node inside the grace, and the login lives', async () => {
  const current = new FakeScramNode(USER, PASSWORD, saltOf(2));
  const lagging = new FakeScramNode(USER, 'the old password', saltOf(1));
  const { login, derives, clock } = loginFor(current);
  await exchangeOn(login, current);
  for (const step of [0, LAG_GRACE_MS - 1]) {
    clock.now = 1_800_000_000_000 + step;
    await assert.rejects(exchangeOn(login, lagging), LaggingNodeError);
    await exchangeOn(login, current);
  }
  assert.equal(derives.count, 1);
  assert.equal(lagging.proofs, 0, 'no proof is sent to a node on a foreign salt');
});

test('the same foreign salt after the grace ends the login with PasswordChangedError', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  const { login, derives, clock } = loginFor(node);
  await exchangeOn(login, node);
  node.changePassword('a new password', saltOf(9));
  await assert.rejects(exchangeOn(login, node), LaggingNodeError);
  clock.advance(LAG_GRACE_MS);
  const error = await exchangeOn(login, node).catch((caught: unknown) => caught);
  assert.ok(error instanceof PasswordChangedError, String(error));
  assert.equal((error as Error).message, 'the password for user "ada" changed; reconnect with the new password (create a new client with it)');
  assert.equal(derives.count, 1, 'the password is gone after the first derivation');
  await assertEndedWithoutDial(login, node, error);
});

test('a login on the current salt clears a stale sighting', async () => {
  const current = new FakeScramNode(USER, PASSWORD, saltOf(1));
  const firstLagging = new FakeScramNode(USER, 'before', saltOf(7));
  const secondLagging = new FakeScramNode(USER, 'before', saltOf(7));
  const { login, clock } = loginFor(current);
  await exchangeOn(login, current);
  await assert.rejects(exchangeOn(login, firstLagging), LaggingNodeError);
  await exchangeOn(login, current);
  clock.advance(LAG_GRACE_MS + 1000);
  await assert.rejects(exchangeOn(login, secondLagging), LaggingNodeError);
  await exchangeOn(login, current);
});

test('the grace runs from the first sighting and a repeat inside it does not restart it', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  const { login, clock } = loginFor(node);
  await exchangeOn(login, node);
  node.changePassword('a new password', saltOf(9));
  const start = clock.now;
  for (const after of [0, LAG_GRACE_MS - 1000]) {
    clock.now = start + after;
    await assert.rejects(exchangeOn(login, node), LaggingNodeError);
  }
  clock.now = start + LAG_GRACE_MS;
  await assert.rejects(exchangeOn(login, node), PasswordChangedError);
});

test('the same foreign salt from a second node ends the login at once', async () => {
  const derivedAt = new FakeScramNode(USER, PASSWORD, saltOf(1));
  const first = new FakeScramNode(USER, 'a new password', saltOf(9));
  const second = new FakeScramNode(USER, 'a new password', saltOf(9));
  const { login } = loginFor(derivedAt);
  await exchangeOn(login, derivedAt);
  await assert.rejects(exchangeOn(login, first), LaggingNodeError);
  await assert.rejects(exchangeOn(login, second), PasswordChangedError);
});

test('a different foreign salt restarts the grace', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  const { login, clock } = loginFor(node);
  await exchangeOn(login, node);
  node.changePassword('second', saltOf(8));
  await assert.rejects(exchangeOn(login, node), LaggingNodeError);
  clock.advance(LAG_GRACE_MS);
  node.changePassword('third', saltOf(7));
  await assert.rejects(exchangeOn(login, node), LaggingNodeError);
});

test('a first login at a lagging node derives at its stale salt, is refused, and ends the login', async () => {
  const lagging = new FakeScramNode(USER, 'the old password', saltOf(1));
  const current = new FakeScramNode(USER, PASSWORD, saltOf(2));
  const { login, derives } = loginFor(lagging);
  const error = await exchangeOn(login, lagging).catch((caught: unknown) => caught);
  assert.ok(error instanceof LoginRefusedError && error.reason === 'CREDENTIALS', String(error));
  await assert.rejects(exchangeOn(login, current), LoginEndedError);
  assert.equal(current.opened, 0);
  assert.equal(derives.count, 1);
});

test('after a wrong password, 64 more logins produce no exchange at all', async () => {
  const node = new FakeScramNode(USER, 'not the password', saltOf(1));
  const { login } = loginFor(node);
  const first = await exchangeOn(login, node).catch((caught: unknown) => caught);
  assert.ok(first instanceof LoginRefusedError && first.reason === 'CREDENTIALS');
  const opened = node.opened;
  const results = await Promise.allSettled(Array.from({ length: 64 }, () => exchangeOn(login, node)));
  assert.ok(results.every((result) => result.status === 'rejected' && result.reason instanceof LoginEndedError && result.reason.reason === 'CREDENTIALS'));
  assert.equal(node.opened, opened);
});

test('which refusals end the login: an exchange that broke a rule, a protocol mismatch and a wrong credential do; the rest do not', async () => {
  const table: { reason: number; name: string; atOpen: boolean; ends: boolean }[] = [
    { reason: 9, name: 'CREDENTIALS', atOpen: true, ends: true },
    { reason: 9, name: 'CREDENTIALS', atOpen: false, ends: true },
    { reason: 5, name: 'PROTOCOL_MISMATCH', atOpen: true, ends: true },
    { reason: 1, name: 'CREDENTIALS', atOpen: false, ends: true },
    { reason: 7, name: 'ALREADY_AUTHED', atOpen: true, ends: false },
    { reason: 8, name: 'INTERNAL', atOpen: true, ends: false },
    { reason: 2, name: 'CREDENTIALS', atOpen: true, ends: false },
  ];
  for (const row of table) {
    const label = `reason ${row.reason} at ${row.atOpen ? 'open' : 'proof'}`;
    const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
    if (row.atOpen) node.openingReply = authFailFrame(row.reason, 'refused');
    else node.proofReply = authFailFrame(row.reason, 'refused');
    const { login } = loginFor(node);
    const error = await exchangeOn(login, node).catch((caught: unknown) => caught);
    assert.ok(error instanceof LoginRefusedError && error instanceof AuthenticationError && error.authFailCode === row.reason, `${label}: ${String(error)}`);
    node.openingReply = undefined;
    node.proofReply = undefined;
    const opened = node.opened;
    const next = await exchangeOn(login, node).then(() => undefined, (caught: unknown) => caught);
    assert.equal(next instanceof LoginEndedError, row.ends, `${label}: the next login gave ${String(next)}`);
    if (row.ends) assert.equal(node.opened, opened, `${label}: an ended login does not open an exchange`);
  }
});

test('a rate-limited login holds logins off for five seconds, then goes on', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  node.openingReply = authFailFrame(6, 'too many failed logins');
  const { login, clock } = loginFor(node);
  const first = await exchangeOn(login, node).catch((caught: unknown) => caught);
  assert.ok(first instanceof LoginRefusedError && first.reason === 'RATE_LIMITED' && first.retryable);
  node.openingReply = undefined;
  const opened = node.opened;
  await assert.rejects(exchangeOn(login, node), LoginHoldingOffError);
  assert.throws(() => login.ready(), LoginHoldingOffError);
  assert.equal(node.opened, opened, 'no exchange is opened while the login is held off');
  clock.advance(RATE_LIMITED_HOLD_MS);
  await exchangeOn(login, node);
});

test('a login with no password or an impossible user name never opens an exchange', async () => {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1));
  for (const options of [{ password: '' }, { username: '' }, { username: 'bad\u0000name' }]) {
    const { login } = loginFor(node, options);
    assert.throws(() => login.ready(), (error: unknown) => error instanceof Error && /password|user/i.test(error.message));
    await assert.rejects(exchangeOn(login, node));
  }
  assert.equal(node.opened, 0);
});

test('the answers a node can give that are not a login are named, and the password never leaves the login', async () => {
  const wrongOpcode: LoginTransport = { exchange: async () => frameOf(0x02, { success: true }) };
  const { login } = loginFor(new FakeScramNode(USER, PASSWORD, saltOf(1)));
  await assert.rejects(login.exchange(wrongOpcode, 'node:1'), /answered AUTH with an unexpected AUTH_OK frame/);
  const refusal: LoginTransport = { exchange: async () => frameOf(0xa2, { code: 12, message: 'no' }) };
  await assert.rejects(login.exchange(refusal, 'node:1'), /answered AUTH with an error/);
  const text = [String(login), JSON.stringify(login), inspect(login, { depth: 5 })].join('\n');
  assert.ok(!text.includes(PASSWORD), 'the password is in no text of the login');
  assert.ok(text.includes('ada'));
  assert.equal(AUTH_FAIL, 3);
  assert.equal(AUTH, 1);
});
