// SPDX-License-Identifier: Apache-2.0
//
// create_database and create_bucket (unit 13): the bodies are the frozen rows of ring-inputs.json byte for
// byte; the client sends them, reads the answers, keeps the bucket's header (so the first call on it needs no
// describe), and treats an existing database as the caller asked. dial opens a client from an address, an
// account and a fingerprint, running the real login derivation against a node that runs it too.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { ConfigError, ConnectionError, TlsTrustError } from '../../src/errors.js';
import { encodeCreateBucket, encodeCreateDatabase } from '../../src/ring/admin.js';
import { RingClient } from '../../src/ring/client.js';
import { refusalOf } from '../../src/ring/errors.js';
import { writeOutcomeOf } from '../../src/ring/outcome.js';
import { InvalidArgumentError } from '../../src/errors.js';
import { argon2id } from '../../src/ring/argon2.js';
import { OPCODE } from '../../src/ring/constants.js';
import { writeCanonical, readCanonical } from '../../src/ring/canonical.js';
import { FakeScramNode, saltOf } from '../helpers/fake-scram-node.js';
import type { FakeServer } from '../helpers/fake-server.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { PASSWORD, RING_REPLY, startRingServer } from '../helpers/ring-server.js';
import { refusing, type Answer } from '../helpers/ring-doc-scene.js';
import { decodeDocument } from '../../src/codec/index.js';
import { RingLogin } from '../../src/ring/login.js';
import { makeTrustPolicy } from '../../src/trust.js';
import type { Frame } from '../../src/wire/frame.js';
import { standInDerive } from '../helpers/fake-scram-node.js';
import { makeTlsIdentity, removeTlsIdentity, type TlsIdentity } from '../helpers/tls-identity.js';
import { bytesToHex } from '../helpers/vectors.js';

const inputs = loadRingInputs();
const rowHex = (name: string): string => {
  const row = inputs.rows.find((candidate) => candidate.row === name);
  assert.ok(row !== undefined, `the vector row "${name}" exists`);
  return row.payload_hex;
};

test('create_database writes the frozen row, with the factor when it is given and without it when it is not', () => {
  assert.equal(bytesToHex(encodeCreateDatabase('app', 2)), rowHex('ring admin: create a database'));
  assert.notEqual(bytesToHex(encodeCreateDatabase('app')), rowHex('ring admin: create a database'));
  assert.deepEqual(Array.from(encodeCreateDatabase('app', 0)), Array.from(encodeCreateDatabase('app')), 'a factor of 0 is left to the server, as the Go driver sends it');
});

test('create_bucket writes the frozen row', () => {
  assert.equal(bytesToHex(encodeCreateBucket('app', 'User', [{ name: 'Name', type: 'string' }])), rowHex('ring admin: a bucket that already exists'));
});

test('a database name that is empty and a factor that is not a whole number are refused before anything is sent', () => {
  assert.throws(() => encodeCreateDatabase(''), InvalidArgumentError);
  assert.throws(() => encodeCreateDatabase('app', 1.5), InvalidArgumentError);
  assert.throws(() => encodeCreateBucket('app', '', []), InvalidArgumentError);
});

/** A node that answers each admin frame from a script, in order, and a client dialled at it. */
async function scene(options: { admin: Answer[]; keyed?: Answer[] }): Promise<{ client: RingClient; frames: Frame[]; describes: () => number }> {
  const admin = [...options.admin];
  const keyed = [...(options.keyed ?? [])];
  const frames: Frame[] = [];
  const ring = await startRingServer(identity, {
    onRing: (frame, on) => {
      if (frame.opcode === OPCODE.OpRingTopology) return void refusing('INVALID_ARGUMENT', 'this scene serves no topology')(frame, on);
      frames.push(frame);
      const next = (frame.opcode === OPCODE.OpRingAdmin ? admin : keyed).shift();
      if (next === undefined) assert.fail(`the node was sent an unscripted frame (opcode ${frame.opcode})`);
      next(frame, on);
    },
  }, servers);
  const client = await RingClient.connect({
    host: '127.0.0.1', port: ring.server.port, dialTimeoutMs: 5000, backoffRandom: () => 0.01,
    trust: makeTrustPolicy({ fingerprints: [identity.fingerprint], knownServersPath: false }, [], 1),
    login: new RingLogin({ username: ring.node.username, password: PASSWORD, deriveSalted: standInDerive }),
  });
  clients.push(client);
  return { client, frames, describes: () => frames.filter((frame) => frame.opcode === OPCODE.OpRingAdmin && decodeDocument(frame.payload, 'safe')['cmd'] === 'describe_bucket').length };
}
const clients: RingClient[] = [];
const adminReply = (members: Record<string, unknown>, document: string): Answer => (frame, on) => on.reply(RING_REPLY, frame.requestId, writeCanonical(document, members));
const created = (): Answer => adminReply({ cmd: 'create_database', database_id: 7, rf: 2, storage: 'disk' }, 'adminDatabaseReplyDoc');
const bucketCreated = (): Answer => adminReply({
  cmd: 'create_bucket', bucket_id: '1f4a2c9b7de30015', state: 'active', decl_version: 1, schema_version_seen: 1,
  fields: [{ id: 1, name: '_id_', type: 'any' }, { id: 2, name: 'Name', type: 'string' }, { id: 3, name: 'Purchases', type: 'fifoStore' }],
}, 'adminBucketReplyDoc');

test('createDatabase sends the create_database frame and returns what the server answers', async () => {
  const { client, frames } = await scene({ admin: [created()] });
  const info = await client.createDatabase('app', { rf: 2 });
  assert.deepEqual(info, { id: 7, rf: 2, storage: 'disk' });
  const sent = frames.filter((frame) => frame.opcode === OPCODE.OpRingAdmin);
  assert.equal(readCanonical('adminCreateDatabaseDoc', (sent[0] as { payload: Uint8Array }).payload, 'request')['name'], 'app');
});

test('an existing database is a CONFLICT refusal, or undefined when the caller said ifNotExists', async () => {
  const first = await scene({ admin: [refusing('CONFLICT', 'database "app" exists')] });
  await assert.rejects(first.client.createDatabase('app'), (error: unknown) => refusalOf(error)?.code === 'CONFLICT');
  const second = await scene({ admin: [refusing('CONFLICT', 'database "app" exists')] });
  assert.equal(await second.client.createDatabase('app', { ifNotExists: true }), undefined);
  const third = await scene({ admin: [refusing('PERMISSION_DENIED', 'no role')] });
  await assert.rejects(third.client.createDatabase('app', { ifNotExists: true }), (error: unknown) => refusalOf(error)?.code === 'PERMISSION_DENIED', 'only an existing database is let through');
});

test('createBucket sends the create_bucket frame, returns the declaration and keeps it: the next call describes nothing', async () => {
  const { client, frames, describes } = await scene({ admin: [bucketCreated()], keyed: [(frame, on) => on.reply(RING_REPLY, frame.requestId, writeCanonical('RingReplyDoc', { write_outcome: 'applied' }))] });
  const info = await client.createBucket('app', 'User', [{ name: 'Name', type: 'string' }, { name: 'Purchases', type: 'fifoStore' }]);
  assert.deepEqual(info.fields.map((field) => `${field.id}:${field.name}:${field.type}`), ['1:_id_:any', '2:Name:string', '3:Purchases:fifoStore']);
  const body = readCanonical('adminCreateBucketDoc', (frames.filter((frame) => frame.opcode === OPCODE.OpRingAdmin)[0] as { payload: Uint8Array }).payload, 'request');
  assert.deepEqual(body['fields'], [{ name: 'Name', type: 'string' }, { name: 'Purchases', type: 'fifoStore' }]);
  await client.bucket('app', 'User').upsert('ada', { Name: 'Ada' });
  assert.equal(describes(), 0, 'the create is the only admin frame: no describe followed it');
});

test('a bucket that exists with other fields is the BUCKET_EXISTS refusal', async () => {
  const { client } = await scene({ admin: [refusing('BUCKET_EXISTS', 'bucket "User" exists with other fields')] });
  await assert.rejects(client.createBucket('app', 'User', [{ name: 'Name', type: 'string' }]), (error: unknown) => refusalOf(error)?.code === 'BUCKET_EXISTS');
});

// ---- dial ---------------------------------------------------------------------------------------------

let identity: TlsIdentity;
const servers: FakeServer[] = [];
before(() => {
  identity = makeTlsIdentity();
});
after(async () => {
  for (const client of clients) client.close();
  for (const server of servers) await server.close();
  removeTlsIdentity(identity);
});

const argon = (password: Uint8Array, salt: Uint8Array): Promise<Uint8Array> => argon2id({ password, salt, iterations: 3, memoryKiB: 65_536, parallelism: 4, tagLength: 32 });

test('dial pins the fingerprint, logs in with the real derivation, and the client it returns is usable', async () => {
  const node = new FakeScramNode('admin', PASSWORD, saltOf(3), argon);
  const ring = await startRingServer(identity, { node, onRing: (frame, on) => on.reply(RING_REPLY, frame.requestId, writeCanonical('adminDatabaseReplyDoc', { cmd: 'create_database', database_id: 1, rf: 1, storage: 'disk' })) }, servers);
  const client = await RingClient.dial({ address: `127.0.0.1:${ring.server.port}`, password: PASSWORD, fingerprint: identity.fingerprint, knownServersPath: false });
  try {
    assert.equal((await client.createDatabase('app'))?.rf, 1);
    assert.equal(node.opened, 1);
  } finally {
    client.close();
  }
});

test('dial refuses a wrong fingerprint before it sends the password, a missing password, and an address that is not host:port', async () => {
  const node = new FakeScramNode('admin', PASSWORD, saltOf(3), argon);
  const ring = await startRingServer(identity, { node }, servers);
  const address = `127.0.0.1:${ring.server.port}`;
  await assert.rejects(RingClient.dial({ address, password: PASSWORD, fingerprint: `SHA256:${'0'.repeat(64)}`, knownServersPath: false }));
  assert.equal(node.opened, 0, 'nothing of the login was sent to a server whose key did not match');
  await assert.rejects(RingClient.dial({ address, password: '', fingerprint: identity.fingerprint, knownServersPath: false }), (error: unknown) => error instanceof ConfigError && /password/.test(error.message));
  await assert.rejects(RingClient.dial({ address: 'localhost', password: PASSWORD, knownServersPath: false }), (error: unknown) => error instanceof ConfigError && /host:port/.test(error.message));
});

test('dial takes a list of fingerprints for a cluster whose members each have a key of their own: a member may present any one', async () => {
  const other = makeTlsIdentity();
  try {
    assert.notEqual(other.fingerprint, identity.fingerprint);
    const node = new FakeScramNode('admin', PASSWORD, saltOf(3), argon);
    const home = await startRingServer(identity, { node, answer: true }, servers);
    const second = await startRingServer(other, { node, answer: true }, servers);
    const reachSecond = async (client: RingClient): Promise<Uint8Array> => {
      const frame = await client.poolFor(`127.0.0.1:${second.server.port}`).roundtrip(OPCODE.OpRingAdmin, Uint8Array.of(1, 2, 3, 4), client.nextRequestId(), { timeoutMs: 5000 });
      return frame.payload;
    };

    const pinnedOne = await RingClient.dial({ address: `127.0.0.1:${home.server.port}`, password: PASSWORD, fingerprint: identity.fingerprint, knownServersPath: false });
    try {
      await assert.rejects(reachSecond(pinnedOne), (error: unknown) => error instanceof TlsTrustError && error.code === 'TLS_FINGERPRINT_MISMATCH');
    } finally {
      pinnedOne.close();
    }

    const pinnedBoth = await RingClient.dial({ address: `127.0.0.1:${home.server.port}`, password: PASSWORD, fingerprint: [identity.fingerprint, other.fingerprint], knownServersPath: false });
    try {
      assert.deepEqual([...(await reachSecond(pinnedBoth))], [1, 2, 3, 4]);
    } finally {
      pinnedBoth.close();
    }

    const stranger = `SHA256:${'0'.repeat(64)}`;
    const opened = node.opened;
    await assert.rejects(
      RingClient.dial({ address: `127.0.0.1:${home.server.port}`, password: PASSWORD, fingerprint: [stranger, other.fingerprint], knownServersPath: false }),
      (error: unknown) => error instanceof TlsTrustError && error.code === 'TLS_FINGERPRINT_MISMATCH' && error.message.includes(stranger) && error.message.includes(other.fingerprint),
    );
    assert.equal(node.opened, opened, 'nothing of the login was sent to a server whose key is none of the pins');
  } finally {
    removeTlsIdentity(other);
  }
});

test('an admin change whose connection ended after it was sent says its outcome is unknown', async () => {
  const { client } = await scene({ admin: [(_frame, on) => on.destroy()] });
  await assert.rejects(client.createBucket('app', 'User', [{ name: 'Name', type: 'string' }]), (error: unknown) => {
    assert.ok(error instanceof ConnectionError, `a connection error, got ${String(error)}`);
    assert.equal(error.writeOutcome, 'unknown', 'the command was written, so it may have been applied');
    assert.equal(writeOutcomeOf(error), 'unknown');
    return true;
  });
});
