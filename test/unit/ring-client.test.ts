// SPDX-License-Identifier: Apache-2.0
//
// The ring client over a fake in-process server (a real TLS 1.3 handshake and the real login; a real server
// is unit 14's): describe, the header cache, and the one keyed call path. Each test is a rule of the Go
// driver's Bucket.keyed and callKeyed (clients/go/ring/bucket.go, lone.go): the header is learned once and
// kept; SCHEMA_NOT_CURRENT learns it again and sends the request again under the same id; the write_outcome
// trail is held across the whole request id, a header refresh included; a refusal a later send may follow is
// sent again until the caller's deadline; a lost write is declared unknown and never sent a second time here.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { ClientClosedError, ConnectionError } from '../../src/errors.js';
import { writeCanonical } from '../../src/ring/canonical.js';
import { CODES, OPCODE, READ_CLASS, UPDATE_OPERATOR, WRITE_CLASS } from '../../src/ring/constants.js';
import { RingClient, type RingClientOptions } from '../../src/ring/client.js';
import { RingError, SchemaNotCurrentError } from '../../src/ring/errors.js';
import { decodeRingKeyed, type RingKeyedRequest } from '../../src/ring/keyed.js';
import type { RingBucketInfo } from '../../src/ring/describe.js';
import { UndeclaredFieldError } from '../../src/ring/bucket.js';
import { declaredUnknownOutcome } from '../../src/ring/outcome.js';
import { RingLogin } from '../../src/ring/login.js';
import { encodeStringId } from '../../src/ring/primitives.js';
import { makeTrustPolicy } from '../../src/trust.js';
import { requestIdHex, type Frame } from '../../src/wire/frame.js';
import { Op } from '../../src/wire/opcodes.js';
import { standInDerive } from '../helpers/fake-scram-node.js';
import { type FakeConnection, type FakeServer } from '../helpers/fake-server.js';
import { PASSWORD, RING_REPLY, startRingServer, type Ring } from '../helpers/ring-server.js';
import { document, element, int32, stringElement } from '../helpers/raw-bson.js';
import { makeTlsIdentity, removeTlsIdentity, type TlsIdentity } from '../helpers/tls-identity.js';

const ADMIN = 221;
const KEYED = 220;
const codeOf = (name: string): number => (CODES.find((code) => code.name === name) as { value: number }).value;

let identity: TlsIdentity;
const servers: FakeServer[] = [];
const clients: RingClient[] = [];

before(() => {
  identity = makeTlsIdentity();
});

after(async () => {
  for (const client of clients) client.close();
  for (const server of servers) await server.close();
  removeTlsIdentity(identity);
});

// ---- the fake server ------------------------------------------------------------------------------

type Answer = (frame: Frame, on: FakeConnection) => void;

/** What the server says to each ring frame, in order: one script of answers per opcode. */
interface Scripts {
  admin: Answer[];
  keyed: Answer[];
}

const describePayload = (declVersion: number, options: { id?: string; schema?: number; fields?: { id: number; name: string; type: string }[] } = {}): Uint8Array =>
  writeCanonical('adminBucketReplyDoc', {
    cmd: 'describe_bucket', bucket_id: options.id ?? '1f4a2c9b7de30015', state: 'active', decl_version: declVersion, schema_version_seen: options.schema ?? declVersion,
    fields: options.fields ?? [{ id: 1, name: '_id_', type: 'any' }, { id: 2, name: 'Name', type: 'string' }],
  });

const describes = (declVersion: number, options: Parameters<typeof describePayload>[1] = {}): Answer => (frame, on) => on.reply(RING_REPLY, frame.requestId, describePayload(declVersion, options));
const refusing = (code: string, message: string, word?: string): Answer => (frame, on) =>
  on.reply(Op.ERROR, frame.requestId, document(element(0x10, 'code', int32(codeOf(code))), stringElement('message', message), ...(word === undefined ? [] : [stringElement('write_outcome', word)])));
const answering = (members: Record<string, unknown> = { found: true }): Answer => (frame, on) => on.reply(RING_REPLY, frame.requestId, writeCanonical('RingReplyDoc', members));
const hangingUp: Answer = (_frame, on) => on.destroy();

interface Scene {
  ring: Ring;
  scripts: Scripts;
  client: RingClient;
  /** Every ring frame the server saw, in order. */
  frames: Frame[];
  keyedFrames: () => RingKeyedRequest[];
}

async function scene(scripts: Partial<Scripts>, options: Partial<RingClientOptions> = {}): Promise<Scene> {
  const full: Scripts = { admin: scripts.admin ?? [], keyed: scripts.keyed ?? [] };
  const frames: Frame[] = [];
  const ring = await startRingServer(identity, {
    onRing: (frame, on) => {
      // A node that cannot say who owns what: the client has no view and every call goes to this node.
      if (frame.opcode === OPCODE.OpRingTopology) return void refusing('INVALID_ARGUMENT', 'this scene serves no topology')(frame, on);
      frames.push(frame);
      const script = frame.opcode === ADMIN ? full.admin : full.keyed;
      const next = script.shift();
      if (next === undefined) assert.fail(`the server was sent an unscripted frame (opcode ${frame.opcode}, number ${frames.length})`);
      next(frame, on);
    },
  }, servers);
  const client = await RingClient.connect({
    host: '127.0.0.1', port: ring.server.port, dialTimeoutMs: 5000, backoffRandom: () => 0.01,
    trust: makeTrustPolicy({ fingerprints: [identity.fingerprint], knownServersPath: false }, [], 1),
    login: new RingLogin({ username: ring.node.username, password: PASSWORD, deriveSalted: standInDerive }),
    ...options,
  });
  clients.push(client);
  return { ring, scripts: full, client, frames, keyedFrames: () => frames.filter((frame) => frame.opcode === KEYED).map((frame) => decodeRingKeyed(frame.payload)) };
}

const typedInt32 = (value: number): Uint8Array => {
  const out = new Uint8Array(5);
  out[0] = 0x10;
  new DataView(out.buffer).setInt32(1, value, true);
  return out;
};

const prologue = { epoch: 0, stateSeq: 0, deadlineMs: 0 };
const target = (info: RingBucketInfo): { bucketId: bigint; declVersion: number | bigint; schemaSeen: number | bigint; encodedId: Uint8Array } =>
  ({ bucketId: info.id, declVersion: info.declVersion, schemaSeen: info.schemaVersionSeen, encodedId: encodeStringId('ada') });

/** A get: a read, repeated until the deadline. */
const getRequest = (info: RingBucketInfo): RingKeyedRequest => ({ prologue, read: { class: READ_CLASS.RingClassGet, ...target(info) } });
/** A delete: a write that applies to the same effect, so it is repeated until the deadline. */
const deleteRequest = (info: RingBucketInfo): RingKeyedRequest => ({ prologue, write: { class: WRITE_CLASS.OpDelete, ...target(info) } });
/** An increment: a write that would apply again, so it is sent again only where nothing was written. */
const incRequest = (info: RingBucketInfo): RingKeyedRequest =>
  ({ prologue, write: { class: WRITE_CLASS.OpUpdate, ...target(info), fields: [{ fieldId: 2, updateOp: UPDATE_OPERATOR.UpdateInc, value: typedInt32(1) }] } });

const idsOf = (frames: Frame[]): string[] => frames.map((frame) => requestIdHex(frame.requestId));
const opcodesOf = (frames: Frame[]): number[] => frames.map((frame) => frame.opcode);

// ---- describe and the header cache ------------------------------------------------------------------

test('describe sends describe_bucket, returns the header, and keeps it: info() then sends nothing', async () => {
  const { client, frames } = await scene({ admin: [describes(3)] });
  const described = await client.describeBucket('app', 'User');
  assert.equal(described.id, 0x1f4a2c9b7de30015n);
  assert.equal(described.declVersion, 3);
  assert.deepEqual(described.fields.map((field) => field.name), ['_id_', 'Name']);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.opcode, ADMIN);
  const again = await client.bucket('app', 'User').info();
  assert.equal(again.declVersion, 3);
  assert.equal(frames.length, 1, 'the cached header was used');
});

test('a describe the server refuses is the server\'s refusal, and nothing is cached', async () => {
  const { client, frames } = await scene({ admin: [refusing('PERMISSION_DENIED', 'no role on app'), describes(1)] });
  await assert.rejects(client.describeBucket('app', 'User'), (error: unknown) => error instanceof RingError && error.code === 'PERMISSION_DENIED');
  await client.bucket('app', 'User').info();
  assert.equal(frames.length, 2, 'the refused describe left nothing in the cache, so the next call asked again');
});

test('a describe is sent under a fresh request id each time, and the ids are 16 bytes and not zero', async () => {
  const { client, frames } = await scene({ admin: [describes(1), describes(1)] });
  await client.describeBucket('app', 'User');
  await client.describeBucket('app', 'User');
  const ids = idsOf(frames);
  assert.notEqual(ids[0], ids[1]);
  for (const id of [client.nextRequestId(), client.nextRequestId()]) {
    assert.equal(id.length, 16);
    assert.ok(id.some((byte) => byte !== 0));
  }
});

// ---- keyed: the header and the same-id resend --------------------------------------------------------

test('a keyed call describes the bucket first and sends the header it learned; the next call describes nothing', async () => {
  const { client, frames, keyedFrames } = await scene({ admin: [describes(3)], keyed: [answering(), answering()] });
  const bucket = client.bucket('app', 'User');
  const reply = await bucket.keyed(undefined, getRequest);
  assert.equal(reply.found, true);
  await bucket.keyed(undefined, getRequest);
  assert.deepEqual(opcodesOf(frames), [ADMIN, KEYED, KEYED]);
  for (const request of keyedFrames()) {
    assert.equal(request.read?.bucketId, 0x1f4a2c9b7de30015n);
    assert.equal(Number(request.read?.declVersion), 3);
    assert.equal(Number(request.read?.schemaSeen), 3);
  }
});

test('SCHEMA_NOT_CURRENT refreshes the header and resends under the same id', async () => {
  const { client, frames, keyedFrames } = await scene({
    admin: [describes(1), describes(2)],
    keyed: [refusing('SCHEMA_NOT_CURRENT', 'the schema moved'), answering()],
  });
  const reply = await client.bucket('app', 'User').keyed(undefined, deleteRequest);
  assert.equal(reply.found, true);
  assert.deepEqual(opcodesOf(frames), [ADMIN, KEYED, ADMIN, KEYED]);
  const [, firstId, , secondId] = idsOf(frames);
  assert.equal(firstId, secondId, 'the refusal wrote nothing, so the id is still unused and is sent again');
  const [first, second] = keyedFrames();
  assert.equal(Number(first?.write?.declVersion), 1);
  assert.equal(Number(second?.write?.declVersion), 2, 'the resend carries the header just learned');
});

test('a second SCHEMA_NOT_CURRENT is the caller\'s: the header is refreshed once, not chased', async () => {
  const { client, frames } = await scene({
    admin: [describes(1), describes(2)],
    keyed: [refusing('SCHEMA_NOT_CURRENT', 'moved'), refusing('SCHEMA_NOT_CURRENT', 'moved again')],
  });
  await assert.rejects(client.bucket('app', 'User').keyed(undefined, getRequest), SchemaNotCurrentError);
  assert.deepEqual(opcodesOf(frames), [ADMIN, KEYED, ADMIN, KEYED]);
});

const unknownBucket = 'no bucket has the id 1f4a2c9b7de30015 in database app. Describe the bucket again';

test('an unknown bucket id after the bucket was dropped and created again describes and resends when the header changed', async () => {
  const { client, frames, keyedFrames } = await scene({
    admin: [describes(1, { id: '1f4a2c9b7de30015' }), describes(1, { id: '2222222222222222' })],
    keyed: [refusing('NOT_FOUND', unknownBucket), answering()],
  });
  await client.bucket('app', 'User').keyed(undefined, getRequest);
  assert.deepEqual(opcodesOf(frames), [ADMIN, KEYED, ADMIN, KEYED]);
  assert.equal(keyedFrames()[1]?.read?.bucketId, 0x2222222222222222n);
});

test('an unknown bucket id with an unchanged header is true, and is returned with no second keyed frame', async () => {
  const { client, frames } = await scene({
    admin: [describes(1), describes(1)],
    keyed: [refusing('PERMISSION_DENIED', unknownBucket)],
  });
  await assert.rejects(client.bucket('app', 'User').keyed(undefined, getRequest), (error: unknown) => error instanceof RingError && error.code === 'PERMISSION_DENIED');
  assert.deepEqual(opcodesOf(frames), [ADMIN, KEYED, ADMIN]);
});

test('with noResend a stale header is returned as it came, the header is forgotten, and one keyed frame went out', async () => {
  const { client, frames } = await scene({
    admin: [describes(1), describes(2)],
    keyed: [refusing('SCHEMA_NOT_CURRENT', 'moved'), answering()],
  }, { noResend: true });
  const bucket = client.bucket('app', 'User');
  await assert.rejects(bucket.keyed(undefined, getRequest), SchemaNotCurrentError);
  assert.deepEqual(opcodesOf(frames), [ADMIN, KEYED]);
  await bucket.keyed(undefined, getRequest);
  assert.deepEqual(opcodesOf(frames), [ADMIN, KEYED, ADMIN, KEYED], 'the next call described the bucket again');
});

test('a request that names a field the cached header lacks learns the header again once, then says which fields exist', async () => {
  const { client, frames } = await scene({ admin: [describes(1), describes(2, { fields: [{ id: 1, name: '_id_', type: 'any' }, { id: 2, name: 'Name', type: 'string' }, { id: 3, name: 'Email', type: 'string' }] })], keyed: [answering()] });
  const bucket = client.bucket('app', 'User');
  const reply = await bucket.keyed(undefined, (info) => {
    if (!info.fields.some((field) => field.name === 'Email')) throw new UndeclaredFieldError('bucket app.User declares no field "Email"');
    return getRequest(info);
  });
  assert.equal(reply.found, true);
  assert.deepEqual(opcodesOf(frames), [ADMIN, ADMIN, KEYED]);

  const second = await scene({ admin: [describes(1), describes(1)] });
  await assert.rejects(
    second.client.bucket('app', 'User').keyed(undefined, () => { throw new UndeclaredFieldError('bucket app.User declares no field "Ghost"'); }),
    (error: unknown) => error instanceof RingError && error.code === 'FIELD_TYPE' && /Ghost/.test(error.message),
  );
  assert.deepEqual(opcodesOf(second.frames), [ADMIN, ADMIN], 'learned again once, and not a third time');
});

// ---- the write_outcome trail -------------------------------------------------------------------------

test('the trail is held across a schema refresh: a write that may have applied before the refresh is never reported as untouched', async () => {
  const { client, frames } = await scene({
    admin: [describes(1), describes(2)],
    // attempt 1: unknown; the delete repeats, so it is sent again. attempt 2: the schema moved. attempt 3: a refusal that says nothing of the write.
    keyed: [refusing('UNAVAILABLE', 'not synced', 'unknown'), refusing('SCHEMA_NOT_CURRENT', 'moved'), refusing('PERMISSION_DENIED', 'no role')],
  });
  const error = await client.bucket('app', 'User').keyed(undefined, deleteRequest).catch((caught: unknown) => caught);
  assert.ok(declaredUnknownOutcome(error), `the refusal after an unknown attempt is declared unknown, got ${String(error)}`);
  assert.equal(new Set(idsOf(frames.filter((frame) => frame.opcode === KEYED))).size, 1, 'all three attempts went under one id');
});

test('the trail keeps the word applied across a refresh: the final refusal carries it', async () => {
  const { client } = await scene({
    admin: [describes(1), describes(2)],
    keyed: [refusing('UNAVAILABLE', 'not synced', 'applied'), refusing('SCHEMA_NOT_CURRENT', 'moved'), refusing('PERMISSION_DENIED', 'no role')],
  });
  const error = await client.bucket('app', 'User').keyed(undefined, deleteRequest).catch((caught: unknown) => caught);
  assert.ok(error instanceof RingError && error.code === 'PERMISSION_DENIED', String(error));
  assert.equal(error.writeOutcome, 'applied');
});

test('an increment answered UNAVAILABLE with unknown is not sent again and is declared unknown', async () => {
  const { client } = await scene({ admin: [describes(1)], keyed: [refusing('UNAVAILABLE', 'not synced', 'unknown')] });
  const error = await client.bucket('app', 'User').keyed(undefined, incRequest).catch((caught: unknown) => caught);
  assert.ok(declaredUnknownOutcome(error), 'an increment answered unknown is not sent again and is declared unknown');
  assert.match((error as Error).message, /request id [0-9a-f]{32}/);
});

// ---- the refusals a later send may follow --------------------------------------------------------------

test('a read answered UNAVAILABLE is sent again under the same id until it is answered', async () => {
  const { client, frames } = await scene({ admin: [describes(1)], keyed: [refusing('UNAVAILABLE', 'not ready'), refusing('UNAVAILABLE', 'not ready'), answering()] });
  const reply = await client.bucket('app', 'User').keyed(undefined, getRequest);
  assert.equal(reply.found, true);
  assert.equal(new Set(idsOf(frames.filter((frame) => frame.opcode === KEYED))).size, 1);
  assert.equal(frames.filter((frame) => frame.opcode === KEYED).length, 3);
});

test('a write answered UNAVAILABLE with not_applied is sent again, any write, under the same id', async () => {
  const { client, frames } = await scene({ admin: [describes(1)], keyed: [refusing('UNAVAILABLE', 'not synced', 'not_applied'), answering({ write_outcome: 'applied', copies_confirmed: 1 })] });
  const reply = await client.bucket('app', 'User').keyed(undefined, incRequest);
  assert.equal(reply.writeOutcome, 'applied');
  assert.equal(new Set(idsOf(frames.filter((frame) => frame.opcode === KEYED))).size, 1);
});

test('STOPPING is sent again for any write: the node refused before it ordered anything', async () => {
  const { client, frames } = await scene({ admin: [describes(1)], keyed: [refusing('STOPPING', 'stopping'), answering({ write_outcome: 'applied', copies_confirmed: 1 })] });
  await client.bucket('app', 'User').keyed(undefined, incRequest);
  assert.equal(frames.filter((frame) => frame.opcode === KEYED).length, 2);
});

test('a refusal no later send can change is returned at once, with no second frame', async () => {
  const { client, frames } = await scene({ admin: [describes(1)], keyed: [refusing('PERMISSION_DENIED', 'no role')] });
  await assert.rejects(client.bucket('app', 'User').keyed(undefined, getRequest), (error: unknown) => error instanceof RingError && error.code === 'PERMISSION_DENIED');
  assert.equal(frames.filter((frame) => frame.opcode === KEYED).length, 1);
});

test('with noResend nothing is sent again, a refusal a later send could follow included', async () => {
  const { client, frames } = await scene({ admin: [describes(1)], keyed: [refusing('UNAVAILABLE', 'not ready')] }, { noResend: true });
  await assert.rejects(client.bucket('app', 'User').keyed(undefined, getRequest), (error: unknown) => error instanceof RingError && error.code === 'UNAVAILABLE');
  assert.equal(frames.filter((frame) => frame.opcode === KEYED).length, 1);
});

test('the caller\'s deadline ends the waiting and the last refusal is returned, not a timeout', async () => {
  const refusals = Array.from({ length: 50 }, () => refusing('UNAVAILABLE', 'not ready'));
  const { client } = await scene({ admin: [describes(1)], keyed: refusals });
  const error = await client.bucket('app', 'User').keyed({ timeoutMs: 400 }, getRequest).catch((caught: unknown) => caught);
  assert.ok(error instanceof RingError && error.code === 'UNAVAILABLE', String(error));
});

test('close ends a call that is waiting to send again: it settles with ClientClosedError and leaves no timer', async () => {
  const refusals = Array.from({ length: 50 }, () => refusing('UNAVAILABLE', 'not ready'));
  const { client } = await scene({ admin: [describes(1)], keyed: refusals }, { backoffRandom: () => 0.99 });
  const pending = client.bucket('app', 'User').keyed({ timeoutMs: 20_000 }, getRequest).catch((caught: unknown) => caught);
  await new Promise((resolve) => setTimeout(resolve, 150));
  client.close();
  const error = await pending;
  assert.ok(error instanceof ClientClosedError, String(error));
});

// ---- a lost connection --------------------------------------------------------------------------------

test('a write whose connection ended after it was sent is declared unknown and names the id to retry with', async () => {
  const { client, frames } = await scene({ admin: [describes(1)], keyed: [hangingUp] });
  const error = await client.bucket('app', 'User').keyed(undefined, deleteRequest).catch((caught: unknown) => caught);
  assert.ok(declaredUnknownOutcome(error), String(error));
  const id = requestIdHex((frames.find((frame) => frame.opcode === KEYED) as Frame).requestId);
  assert.ok((error as Error).message.includes(id), 'the message names the request id');
});

test('a read whose connection ended is the connection error, not an unknown outcome', async () => {
  const { client } = await scene({ admin: [describes(1)], keyed: [hangingUp] });
  const error = await client.bucket('app', 'User').keyed(undefined, getRequest).catch((caught: unknown) => caught);
  assert.ok(error instanceof ConnectionError, String(error));
  assert.equal(declaredUnknownOutcome(error), false);
});

test('a caller\'s own request id is the one on the wire', async () => {
  const { client, frames } = await scene({ admin: [describes(1)], keyed: [answering()] });
  const id = client.nextRequestId();
  await client.bucket('app', 'User').keyed({ requestId: id }, deleteRequest);
  assert.equal(requestIdHex((frames.find((frame) => frame.opcode === KEYED) as Frame).requestId), requestIdHex(id));
});
