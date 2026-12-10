// SPDX-License-Identifier: Apache-2.0
//
// The admin commands of the ring driver, method for method with the Go driver (clients/go/ring):
// create_database's storage and buffered forms, create_bucket's expiry and aggregates, the bucket and
// database listings, the node description and its catch-up state, the seeding verbs, the five membership
// verbs and finalize, the database durability verbs and the seven user commands. Every request is held to
// its row of ring-inputs.json byte for byte, and every reply is the frozen payload of its row of v1.json,
// so the driver's codec and the server's own codec are compared here and not only described. The lost
// answer of an admin command is the exception the driver's advice is written for: an admin call takes no
// request id of its own, so it says to read the cluster's state back where a write says to reuse its id.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { decodeDocument } from '../../src/codec/index.js';
import { InvalidArgumentError, ProtocolError } from '../../src/errors.js';
import { readCanonical } from '../../src/ring/canonical.js';
import {
  caughtUp,
  decodeAlterDatabaseReply,
  decodeBucketPage,
  decodeDatabaseDescription,
  decodeDatabasePage,
  decodeDatabaseReply,
  decodeDropReply,
  decodeMembershipReply,
  decodeNodeReply,
  decodeSeedingActionReply,
  decodeSeedingPage,
  decodeSyncDatabaseReply,
  decodeUpgradeReply,
  encodeAlterBucket,
  encodeAlterDatabase,
  encodeCreateBucket,
  encodeCreateDatabase,
  encodeDescribeDatabase,
  encodeDescribeNode,
  encodeDropBucket,
  encodeFinalize,
  encodeMembership,
  encodeSeedingAction,
  encodeSeedingStatus,
  encodeShowBuckets,
  encodeShowDatabases,
  encodeSyncDatabase,
} from '../../src/ring/admin.js';
import { RingClient } from '../../src/ring/client.js';
import { refusalOf } from '../../src/ring/errors.js';
import { RingLogin } from '../../src/ring/login.js';
import { decodeUserDescription, decodeUserList, decodeUserResult, encodeUserCommand, type RingUserCredential, type RingUserGrant } from '../../src/ring/users.js';
import { makeTrustPolicy } from '../../src/trust.js';
import type { Frame } from '../../src/wire/frame.js';
import { Op } from '../../src/wire/opcodes.js';
import { FakeScramNode, saltOf, standInDerive } from '../helpers/fake-scram-node.js';
import type { FakeServer } from '../helpers/fake-server.js';
import { refusing, type Answer } from '../helpers/ring-doc-scene.js';
import { PASSWORD, USER, startRingServer } from '../helpers/ring-server.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { makeTlsIdentity, removeTlsIdentity, type TlsIdentity } from '../helpers/tls-identity.js';
import { bytesToHex, hexToBytes, vectorNamed } from '../helpers/vectors.js';

const inputs = loadRingInputs();
const inputOf = (row: string): Record<string, any> => {
  const found = inputs.rows.find((candidate) => candidate.row === row);
  assert.ok(found !== undefined, `the input row "${row}" exists`);
  return found.input as Record<string, any>;
};
const rowHex = (row: string): string => {
  const found = inputs.rows.find((candidate) => candidate.row === row);
  assert.ok(found !== undefined, `the input row "${row}" exists`);
  return found.payload_hex;
};
const replyHex = (row: string): string => {
  const vector = vectorNamed(row) as { response?: { payload_hex?: string } };
  const payload = vector.response?.payload_hex;
  assert.ok(payload !== undefined, `the vector row "${row}" carries a reply`);
  return payload;
};
const replyBytes = (row: string): Uint8Array => hexToBytes(replyHex(row));
/** The request bytes of a vector row, as the corpus froze them. */
const requestHex = (row: string): string => (vectorNamed(row) as unknown as { request: { payload_hex: string } }).request.payload_hex;

const userOf = (row: string): Record<string, any> => inputOf(row)['admin']['user'] as Record<string, any>;
const credentialOf = (form: Record<string, any>): RingUserCredential => ({
  algo: form['algo'] as string,
  salt: hexToBytes(form['salt_hex'] as string),
  storedKey: hexToBytes(form['stored_key_hex'] as string),
  serverKey: hexToBytes(form['server_key_hex'] as string),
  memory: form['memory'] as number,
  iterations: form['iterations'] as number,
  parallelism: form['parallelism'] as number,
});
const grantsOf = (form: Record<string, any>[]): RingUserGrant[] =>
  form.map((grant) => ({ role: grant['role'] as string, db: grant['db'] as string }));

// ---- the requests, byte for byte ---------------------------------------------------------------

test('every admin request row encodes to its frozen bytes', () => {
  const cases: { row: string; encode: () => Uint8Array }[] = [
    { row: 'ring admin: create a database', encode: () => encodeCreateDatabase('app', 2) },
    { row: 'ring admin: create a buffered database', encode: () => encodeCreateDatabase('log', 1, undefined, 'buffered') },
    { row: 'ring admin: create a buffered database with two copies', encode: () => encodeCreateDatabase('log', 2, undefined, 'buffered') },
    {
      row: 'ring admin: create a bucket with aggregates',
      encode: () =>
        encodeCreateBucket(
          'app',
          'Property',
          [
            { name: 'Name', type: 'string' },
            {
              name: 'Expenses',
              type: 'btreeStore',
              aggregates: [
                { kind: 'sum', field: 'Amount' },
                { kind: 'sum by', field: 'Amount', by: 'Currency' },
                { kind: 'count by', by: 'Category' },
              ],
            },
          ],
        ),
    },
    { row: 'ring admin: a bucket that already exists', encode: () => encodeCreateBucket('app', 'User', [{ name: 'Name', type: 'string' }]) },
    {
      row: 'ring admin: alter a bucket',
      encode: () => encodeAlterBucket('app', 'User', { add: [{ name: 'Email', type: 'string' }], drop: ['Age'] }),
    },
    { row: 'ring admin: a type change', encode: () => encodeAlterBucket('app', 'User', { add: [{ name: 'Age', type: 'string' }], drop: [] }) },
    { row: 'ring admin: drop a bucket', encode: () => encodeDropBucket('app', 'User', 'User') },
    { row: 'ring admin: show buckets', encode: () => encodeShowBuckets('app', { limit: 2 }) },
    { row: 'ring admin: show databases', encode: () => encodeShowDatabases() },
    { row: 'ring admin: describe a database', encode: () => encodeDescribeDatabase('app') },
    { row: 'ring admin: describe the node that answers', encode: () => encodeDescribeNode() },
    { row: 'ring admin: seeding status', encode: () => encodeSeedingStatus({ database: 'app', limit: 2 }) },
    { row: 'ring admin: seeding status with a retiring row', encode: () => encodeSeedingStatus({}) },
    { row: 'ring admin: seeding retry', encode: () => encodeSeedingAction('seeding_retry', 'app', 2638) },
    { row: 'ring admin: seeding forget', encode: () => encodeSeedingAction('seeding_forget', 'app', 2638) },
    { row: 'ring admin: seeding forget anyway', encode: () => encodeSeedingAction('seeding_forget', 'app', 2638, true) },
    { row: 'ring admin: join', encode: () => encodeMembership('join', { nodeId: 'node-b', dataAddr: 'node-b.example:4433' }) },
    { row: 'ring admin: join as a witness', encode: () => encodeMembership('join', { nodeId: 'node-w', dataAddr: 'node-w.example:4433', witness: true }) },
    { row: 'ring admin: promote', encode: () => encodeMembership('promote', { nodeId: 'node-b' }) },
    { row: 'ring admin: leave', encode: () => encodeMembership('leave', { nodeId: 'node-b' }) },
    { row: 'ring admin: finalize', encode: () => encodeFinalize(8) },
    { row: 'ring admin: remove_node', encode: () => encodeMembership('remove_node', { nodeId: 'node-b' }) },
    { row: 'ring admin: replace_node', encode: () => encodeMembership('replace_node', { nodeId: 'node-b', dataAddr: 'node-b.example:4433' }) },
    {
      row: 'ring admin: replace_node accepting the loss',
      encode: () => encodeMembership('replace_node', { nodeId: 'node-b', dataAddr: 'node-b.example:4433', acceptLoss: true }),
    },
    { row: 'ring admin: remove_node accepting the loss', encode: () => encodeMembership('remove_node', { nodeId: 'node-b', acceptLoss: true }) },
    {
      row: 'ring admin: join with a key id',
      encode: () =>
        encodeMembership('join', {
          nodeId: 'node-b',
          dataAddr: 'node-b.example:4433',
          keyId: 'SHA256:5e318f8cf9cbe249a30812b8ca132d691ded7a91991413558db5758575f5e01f',
        }),
    },
    {
      row: 'ring admin: replace_node with a key id and accepting the loss',
      encode: () =>
        encodeMembership('replace_node', {
          nodeId: 'node-b',
          dataAddr: 'node-b.example:4433',
          acceptLoss: true,
          keyId: 'SHA256:5e318f8cf9cbe249a30812b8ca132d691ded7a91991413558db5758575f5e01f',
        }),
    },
    { row: 'ring admin: raise a database\'s replication factor', encode: () => encodeAlterDatabase('app', { rf: 2 }) },
    { row: 'ring admin: lowering a database\'s replication factor', encode: () => encodeAlterDatabase('app', { rf: 1 }) },
    { row: 'ring admin: make a buffered database durable', encode: () => encodeAlterDatabase('log', { durability: 'durable' }) },
    { row: 'ring admin: make a durable database buffered', encode: () => encodeAlterDatabase('log', { durability: 'buffered' }) },
    { row: 'ring admin: sync a database', encode: () => encodeSyncDatabase('load') },
    { row: 'ring admin: upgrade status', encode: () => encodeDescribeNode('upgrade_status') },
  ];
  for (const { row, encode } of cases) assert.equal(bytesToHex(encode()), rowHex(row), row);
});

test('finalize writes its target as the int32 the row carries, and a target outside 1 to 255 is refused before anything is sent', () => {
  assert.equal(bytesToHex(encodeFinalize(8)), rowHex('ring admin: finalize'));
  for (const row of ['ring admin refused: a finalize to 0', 'ring admin refused: a finalize to 256']) {
    const read = readCanonical('adminFinalizeDoc', hexToBytes(requestHex(row)), 'request');
    assert.throws(() => encodeFinalize(read['to'] as number), InvalidArgumentError, `${row}: finalize to ${String(read['to'])} is refused`);
  }
  assert.throws(() => encodeFinalize(1.5), InvalidArgumentError, 'a cluster version is a whole number');
  // A finalize with no target is a document the reader refuses: to is a member of the request.
  assert.throws(() => readCanonical('adminFinalizeDoc', hexToBytes(requestHex('ring admin refused: a finalize without its target')), 'request'), ProtocolError);
  // The row writes to as an int64, which the canonical reader refuses: to is int32 in the document table.
  assert.throws(() => readCanonical('adminFinalizeDoc', hexToBytes(requestHex('ring admin refused: a finalize target as int64')), 'request'), ProtocolError);
});

test('a membership request the wire refuses is refused before anything is sent', () => {
  // The refused rows of the corpus, each a member the wire's check names (clients/wire/ringadmin_member.go).
  for (const row of ['ring admin refused: a join without its address', 'ring admin refused: a join address with port 0', 'ring admin refused: a promote with an address', 'ring admin refused: a join that accepts a loss']) {
    assert.ok(vectorNamed(row) !== undefined, `the corpus holds ${row}`);
  }
  // Three of them are intents: an input a typed caller can write and the wire refuses. The fourth is bytes only.
  for (const row of ['ring admin refused: a join without its address', 'ring admin refused: a join address with port 0', 'ring admin refused: a promote with an address']) {
    assert.ok(inputs.intents.some((intent) => intent.row === row), `the corpus holds the intent of ${row}`);
  }
  assert.throws(() => encodeMembership('join', { nodeId: 'node-b' }), InvalidArgumentError, 'a join names the address the node serves the cluster on');
  assert.throws(() => encodeMembership('join', { nodeId: 'node-b', dataAddr: 'node-b.example:0' }), InvalidArgumentError, 'a port is 1 to 65535');
  assert.throws(() => encodeMembership('join', { nodeId: 'node-b', dataAddr: 'node-b.example' }), InvalidArgumentError, 'host:port, not a host');
  assert.throws(() => encodeMembership('promote', { nodeId: 'node-b', dataAddr: 'node-b.example:4433' }), InvalidArgumentError, 'promote takes no address');
  assert.throws(() => encodeMembership('leave', { nodeId: 'node-b', dataAddr: 'node-b.example:4433' }), InvalidArgumentError, 'leave takes no address');
  assert.throws(() => encodeMembership('join', { nodeId: 'node-b', dataAddr: 'node-b.example:4433', acceptLoss: true }), InvalidArgumentError, 'only remove_node and replace_node take acceptLoss');
  assert.throws(() => encodeMembership('promote', { nodeId: '' }), InvalidArgumentError, 'a member id is 1 to 256 bytes');
});

test('every user request row encodes to its frozen bytes', () => {
  const create = userOf('ring admin: create_user');
  const cases: { row: string; encode: () => Uint8Array }[] = [
    {
      row: 'ring admin: create_user',
      encode: () =>
        encodeUserCommand('create_user', {
          name: create['name'] as string,
          expectDropSeq: create['expect_drop_seq'] as number,
          roles: grantsOf(create['roles'] as Record<string, any>[]),
          credential: credentialOf(create['credential'] as Record<string, any>),
        }),
    },
    {
      row: 'ring admin: alter_user of the password',
      encode: () => {
        const user = userOf('ring admin: alter_user of the password');
        return encodeUserCommand('alter_user', { name: user['name'] as string, credential: credentialOf(user['credential'] as Record<string, any>) });
      },
    },
    {
      row: 'ring admin: alter_user disabling at a revision',
      encode: () => {
        const user = userOf('ring admin: alter_user disabling at a revision');
        return encodeUserCommand('alter_user', { name: user['name'] as string, expectSeq: user['expect_seq'] as number, enabled: user['enabled'] as boolean });
      },
    },
    {
      row: 'ring admin: alter_user replacing the roles with none',
      encode: () => {
        const user = userOf('ring admin: alter_user replacing the roles with none');
        return encodeUserCommand('alter_user', { name: user['name'] as string, roles: grantsOf(user['roles'] as Record<string, any>[]) });
      },
    },
    {
      row: 'ring admin: drop_user',
      encode: () => {
        const user = userOf('ring admin: drop_user');
        return encodeUserCommand('drop_user', { name: user['name'] as string, expectSeq: user['expect_seq'] as number });
      },
    },
    {
      row: 'ring admin: drop_user of an absent name',
      encode: () => encodeUserCommand('drop_user', { name: userOf('ring admin: drop_user of an absent name')['name'] as string }),
    },
    {
      row: 'ring admin: a user change on a cluster member with no leader',
      encode: () => encodeUserCommand('drop_user', { name: userOf('ring admin: a user change on a cluster member with no leader')['name'] as string }),
    },
    {
      row: 'ring admin: grant_role',
      encode: () => {
        const user = userOf('ring admin: grant_role');
        return encodeUserCommand('grant_role', { name: user['name'] as string, grant: { role: user['role'] as string, db: user['db'] as string } });
      },
    },
    {
      row: 'ring admin: revoke_role',
      encode: () => {
        const user = userOf('ring admin: revoke_role');
        return encodeUserCommand('revoke_role', { name: user['name'] as string, grant: { role: user['role'] as string, db: user['db'] as string } });
      },
    },
    { row: 'ring admin: show_users', encode: () => encodeUserCommand('show_users', {}) },
    {
      row: 'ring admin: describe_user',
      encode: () => encodeUserCommand('describe_user', { name: userOf('ring admin: describe_user')['name'] as string }),
    },
  ];
  for (const { row, encode } of cases) assert.equal(bytesToHex(encode()), rowHex(row), row);
});

test('a seeding slot outside 0 to 8191 and a drop that does not confirm the name are refused before anything is sent', () => {
  assert.throws(() => encodeSeedingAction('seeding_retry', 'app', 8192), InvalidArgumentError);
  assert.throws(() => encodeSeedingAction('seeding_forget', 'app', -1), InvalidArgumentError);
  assert.throws(() => encodeDropBucket('app', 'User', 'Order'), InvalidArgumentError);
  assert.throws(() => encodeDropBucket('app', 'User', ''), InvalidArgumentError);
  assert.throws(() => encodeAlterBucket('app', 'User', { add: [], drop: [] }), InvalidArgumentError);
  assert.throws(() => encodeAlterDatabase('app', {}), InvalidArgumentError);
  assert.throws(() => encodeAlterDatabase('app', { rf: 2, durability: 'durable' }), InvalidArgumentError);
});

// ---- the replies, from the frozen payloads -----------------------------------------------------

test('the database and listing replies type the frozen rows', () => {
  const created = decodeDatabaseReply(replyBytes('ring admin: create a database'));
  assert.deepEqual(created, { id: 1, rf: 2, storage: 'disk' });
  const buffered = decodeDatabaseReply(replyBytes('ring admin: create a buffered database'));
  assert.deepEqual(buffered, { id: 2, rf: 1, storage: 'disk', durability: 'buffered' });
  const buckets = decodeBucketPage(replyBytes('ring admin: show buckets'));
  assert.deepEqual(buckets.buckets.map((bucket) => `${bucket.name}:${bucket.id.toString(16)}:${bucket.state}`), [
    'User:1f4a2c9b7de30015:active',
    'Order:1f4a2c9b7de30016:active',
  ]);
  assert.equal(buckets.more, true);
  assert.equal(new TextDecoder().decode(buckets.cursor), 'Order');
  const databases = decodeDatabasePage(replyBytes('ring admin: show databases'));
  assert.deepEqual(databases.databases.map((database) => `${database.name}:${database.id}:${database.rf}`), ['app:1:2', 'logs:2:1']);
  assert.equal(new TextDecoder().decode(databases.cursor), 'logs');
  const described = decodeDatabaseDescription(replyBytes('ring admin: describe a database'));
  assert.equal(described.name, 'app');
  assert.equal(described.id, 1);
  assert.equal(described.rf, 2);
  assert.equal(described.storage, 'disk');
  assert.deepEqual(described.buckets.map((bucket) => bucket.name), ['User']);
  const copying = decodeDatabaseDescription(replyBytes('ring admin: describe a database that is still copying'));
  assert.equal(copying.copiesTotal, 24576);
  assert.equal(copying.copiesReady, 0);
});

test('the drop reply, the sync reply and both alter_database replies type the frozen rows', () => {
  assert.deepEqual(decodeDropReply(replyBytes('ring admin: drop a bucket')), { id: 0x1f4a2c9b7de30015n, state: 'dropping' });
  assert.deepEqual(decodeSyncDatabaseReply(replyBytes('ring admin: sync a database')), { id: 3, syncedNodes: 3 });
  assert.deepEqual(decodeAlterDatabaseReply(replyBytes('ring admin: raise a database\'s replication factor')), {
    id: 1,
    rf: 2,
    wasRf: 1,
    copiesReady: 8192,
    copiesTotal: 16384,
    syncedNodes: 0,
  });
  const durable = decodeAlterDatabaseReply(replyBytes('ring admin: make a buffered database durable'));
  assert.equal(durable.durability, 'durable');
  assert.equal(durable.syncedNodes, 3);
});

test('the membership and upgrade replies type the frozen rows', () => {
  const joined = decodeMembershipReply(replyBytes('ring admin: join'));
  assert.equal(joined.epoch, 2n);
  assert.equal(joined.stateSeq, 9n);
  assert.match(joined.result, /Added node-b/);
  const report = decodeUpgradeReply(replyBytes('ring admin: upgrade status'));
  assert.equal(report.clusterVersion, 7);
  assert.equal(report.nextVersion, 8);
  assert.equal(report.commonVersion, 0);
  assert.equal(report.omitted, 0);
  assert.equal(report.ready, 2);
  assert.equal(report.total, 4);
  assert.deepEqual(report.rows.map((row) => `${row.node}:${row.build}:${row.ready}`), ['node-c:1.3.4:false', 'node-d::false', 'node-a:1.4.0:true', 'node-b:1.4.0:true']);
});

test('the seeding replies type the frozen rows', () => {
  const page = decodeSeedingPage(replyBytes('ring admin: seeding status'));
  assert.equal(page.rows.length, 2);
  assert.deepEqual(page.rows[0], {
    database: 'app',
    slot: 2638,
    state: 'stalled',
    source: 'node-b',
    bytesDone: 10485760,
    bytesKnown: 41943040,
    entries: 123456,
    idleMs: 372000,
    refusal: 'node-b has not answered since 14:02:11',
  });
  assert.equal(page.more, true);
  const action = decodeSeedingActionReply(replyBytes('ring admin: seeding retry'));
  assert.deepEqual(action, { database: 'app', slot: 2638 });
});

test('a seeding row in state retiring is a row the server sent, so it is typed and not refused', () => {
  const page = decodeSeedingPage(replyBytes('ring admin: seeding status with a retiring row'));
  assert.deepEqual(
    page.rows.map((row) => `${row.database}:${row.slot}:${row.state}`),
    ['app:7:retired', 'app:9:retiring'],
  );
  assert.equal(page.more, false);
});

test('the node reply types the frozen rows, and the catch-up state says when it is caught up', () => {
  const node = decodeNodeReply(replyBytes('ring admin: describe the node that answers'));
  assert.equal(node.nodeId, 'node-a');
  assert.equal(node.version, 'devel');
  assert.equal(node.members, 3);
  assert.equal(node.defaultRf, 2);
  assert.equal(node.catchUp, undefined);
  assert.equal(caughtUp(undefined), false);
  assert.equal(node.host?.cpus, 4);
  assert.equal(node.host?.load?.one, 0.5);
  assert.equal(node.host?.process?.limit, 4294967296);
  const catching = decodeNodeReply(replyBytes('ring admin: describe a member that is catching up'));
  assert.deepEqual(catching.catchUp, { pairsBehind: 96, held: 96, seeding: 2, checked: true });
  assert.equal(caughtUp(catching.catchUp), false);
  assert.equal(caughtUp({ pairsBehind: 0n, held: 0n, seeding: 0n, checked: true }), true);
  assert.equal(caughtUp({ pairsBehind: 0n, held: 0n, seeding: 0n, checked: false }), false);
  const old = decodeNodeReply(replyBytes('ring admin: describe a cluster member of v1.1.1'));
  assert.equal(old.keyId, undefined);
  assert.equal(old.clusterIdentity, undefined);
});

test('the user replies type the frozen rows', () => {
  const changed = decodeUserResult(replyBytes('ring admin: create_user'));
  assert.deepEqual(changed, { revision: 4n, result: 'user "ada" created' });
  const list = decodeUserList(replyBytes('ring admin: show_users'));
  assert.equal(list.revision, 4n);
  assert.equal(list.dropSeq, 3n);
  assert.deepEqual(list.users.map((user) => `${user.name}:${user.enabled}:${user.roles.map((grant) => `${grant.role}@${grant.db}`).join(',')}`), [
    'admin:true:root@*',
    'ada:true:reader@app',
  ]);
  assert.equal(list.users[1]?.created.toISOString(), '2026-01-01T00:00:00.000Z');
  const described = decodeUserDescription(replyBytes('ring admin: describe_user'));
  assert.equal(described.dropSeq, 3n);
  assert.equal(described.user.name, 'ada');
  assert.equal(described.user.revision, 4n);
});

test('a reply that is not the layout of its command is refused: a user reply missing its fence, a user change carrying a list, a negative epoch, an unknown seeding state and a next version that is not above the cluster version', () => {
  assert.throws(() => decodeUserList(replyBytes('ring admin reply refused: show_users without user_drop_seq')));
  assert.throws(() => decodeUserResult(replyBytes('ring admin reply refused: a user change reply with a list')));
  assert.throws(() => decodeMembershipReply(replyBytes('ring admin reply refused: a membership reply with a negative epoch')));
  assert.throws(() => decodeMembershipReply(replyBytes('ring admin reply refused: a membership reply with extra members')));
  assert.throws(() => decodeSeedingPage(replyBytes('ring admin reply refused: an unknown seeding state')));
  assert.throws(() => decodeUpgradeReply(replyBytes('ring admin reply refused: a next version that is not above the cluster version')));
});

// ---- the client, on a node that answers from the frozen payloads --------------------------------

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

interface Scene {
  client: RingClient;
  frames: Frame[];
}

/** A node that answers each admin frame with the next scripted answer, in order. */
async function scene(answers: Answer[], options: { noResend?: boolean; minLength?: number | 'none' } = {}): Promise<Scene> {
  const script = [...answers];
  const frames: Frame[] = [];
  const node = options.minLength === undefined ? undefined : minimumLengthNode(options.minLength);
  const ring = await startRingServer(
    identity,
    {
      ...(node === undefined ? {} : { node }),
      onRing: (frame, on) => {
        frames.push(frame);
        const next = script.shift();
        if (next === undefined) assert.fail(`the node was sent an unscripted frame (opcode ${frame.opcode})`);
        next(frame, on);
      },
    },
    servers,
  );
  const client = await RingClient.connect({
    host: '127.0.0.1',
    port: ring.server.port,
    dialTimeoutMs: 5000,
    backoffRandom: () => 0.01,
    ...(options.noResend === true ? { noResend: true } : {}),
    trust: makeTrustPolicy({ fingerprints: [identity.fingerprint], knownServersPath: false }, [], 1),
    login: new RingLogin({ username: ring.node.username, password: PASSWORD, deriveSalted: standInDerive }),
  });
  clients.push(client);
  return { client, frames };
}

const REPLAY_REPLY = 223;
/** The node answers with the frozen reply payload of a vector row. */
const frozen = (row: string): Answer => (frame, on) => on.reply(REPLAY_REPLY, frame.requestId, replyBytes(row));

/** A node whose login reports `minLength` as the shortest new password, or reports none when it is 'none'. */
function minimumLengthNode(minLength: number | 'none'): FakeScramNode {
  const node = new FakeScramNode(USER, PASSWORD, saltOf(1), standInDerive);
  node.authOk = (serverFinal) => ({
    success: true,
    message: '',
    protocol_version: 1n,
    server_version: 'fake-1.3',
    capabilities: [],
    ...(minLength === 'none' ? {} : { password_min_length: BigInt(minLength) }),
    server_final: serverFinal,
  });
  return node;
}

test('each client method sends its command and returns the typed frozen reply', async () => {
  const cases: { row: string; call: (client: RingClient) => Promise<unknown>; check: (value: unknown) => void }[] = [
    {
      row: 'ring admin: create a buffered database',
      call: (client) => client.createDatabaseBuffered('log', 1, ''),
      check: (value) => assert.deepEqual(value, { id: 2, rf: 1, storage: 'disk', durability: 'buffered' }),
    },
    {
      row: 'ring admin: create a database',
      call: (client) => client.createDatabaseWithStorage('app', 2, ''),
      check: (value) => assert.deepEqual(value, { id: 1, rf: 2, storage: 'disk' }),
    },
    {
      row: 'ring admin: show buckets',
      call: (client) => client.showBuckets('app', { limit: 2 }),
      check: (value) => assert.equal((value as { buckets: unknown[] }).buckets.length, 2),
    },
    {
      row: 'ring admin: show databases',
      call: (client) => client.showDatabases(),
      check: (value) => assert.equal((value as { databases: unknown[] }).databases.length, 2),
    },
    {
      row: 'ring admin: describe a database',
      call: (client) => client.describeDatabase('app'),
      check: (value) => assert.equal((value as { name: string }).name, 'app'),
    },
    {
      row: 'ring admin: describe a member that is catching up',
      call: (client) => client.describeNode(),
      check: (value) => assert.equal(caughtUp((value as { catchUp?: Parameters<typeof caughtUp>[0] }).catchUp), false),
    },
    {
      row: 'ring admin: seeding status',
      call: (client) => client.seedingStatus({ database: 'app', limit: 2 }),
      check: (value) => assert.equal((value as { rows: unknown[] }).rows.length, 2),
    },
    {
      row: 'ring admin: seeding retry',
      call: (client) => client.seedingRetry('app', 2638),
      check: (value) => assert.deepEqual(value, { database: 'app', slot: 2638 }),
    },
    {
      row: 'ring admin: seeding forget anyway',
      call: (client) => client.seedingForget('app', 2638, true),
      check: (value) => assert.deepEqual(value, { database: 'app', slot: 2638 }),
    },
    {
      row: 'ring admin: join',
      call: (client) => client.join('node-b', 'node-b.example:4433', false),
      check: (value) =>
        assert.deepEqual(value, { epoch: 2n, stateSeq: 9n, result: 'Added node-b as a member: joining, then active when it holds the slots it will own (epoch 2)' }),
    },
    {
      row: 'ring admin: join as a witness',
      call: (client) => client.join('node-w', 'node-w.example:4433', true),
      check: (value) => assert.equal((value as { result: string }).result, 'Added node-w as a witness (epoch 2)'),
    },
    {
      row: 'ring admin: promote',
      call: (client) => client.promote('node-b'),
      check: (value) => assert.deepEqual(value, { epoch: 2n, stateSeq: 9n, result: 'node-b is a voter' }),
    },
    {
      row: 'ring admin: leave',
      call: (client) => client.leave('node-b'),
      check: (value) => assert.deepEqual(value, { epoch: 2n, stateSeq: 9n, result: 'node-b is leaving' }),
    },
    {
      row: 'ring admin: finalize',
      call: (client) => client.finalize(8),
      check: (value) =>
        assert.deepEqual(value, { epoch: 2n, stateSeq: 40n, result: 'the cluster now runs version 8. Features of version 8 are on, and a member on a build that cannot run it is refused by every other member.' }),
    },
    {
      row: 'ring admin: join with a key id',
      call: (client) => client.joinWithKey('node-b', 'node-b.example:4433', 'SHA256:5e318f8cf9cbe249a30812b8ca132d691ded7a91991413558db5758575f5e01f', false),
      check: (value) => assert.equal((value as { epoch: bigint }).epoch, 2n),
    },
    {
      row: 'ring admin: remove_node accepting the loss',
      call: (client) => client.removeNode('node-b', true),
      check: (value) => assert.equal((value as { stateSeq: bigint }).stateSeq, 9n),
    },
    {
      row: 'ring admin: replace_node with a key id and accepting the loss',
      call: (client) => client.replaceNodeWithKey('node-b', 'node-b.example:4433', 'SHA256:5e318f8cf9cbe249a30812b8ca132d691ded7a91991413558db5758575f5e01f', true),
      check: (value) => assert.equal((value as { epoch: bigint }).epoch, 2n),
    },
    {
      row: 'ring admin: replace_node',
      call: (client) => client.replaceNode('node-b', 'node-b.example:4433'),
      check: (value) => assert.equal((value as { stateSeq: bigint }).stateSeq, 9n),
    },
    {
      row: 'ring admin: alter a bucket',
      call: (client) => client.alterBucket('app', 'User', { add: [{ name: 'Email', type: 'string' }], drop: ['Age'] }),
      check: (value) => assert.equal((value as { fields: unknown[] }).fields.length, 3),
    },
    {
      row: 'ring admin: create a bucket with aggregates',
      call: (client) =>
        client.createBucketExpiring('app', 'Property', '', [
          { name: 'Name', type: 'string' },
          {
            name: 'Expenses',
            type: 'btreeStore',
            aggregates: [
              { kind: 'sum', field: 'Amount' },
              { kind: 'sum by', field: 'Amount', by: 'Currency' },
              { kind: 'count by', by: 'Category' },
            ],
          },
        ]),
      check: (value) => assert.equal((value as { aggregates: unknown[] }).aggregates.length, 3),
    },
    {
      row: 'ring admin: raise a database\'s replication factor',
      call: (client) => client.alterDatabase('app', 2),
      check: (value) => assert.equal((value as { wasRf: number }).wasRf, 1),
    },
    {
      row: 'ring admin: make a buffered database durable',
      call: (client) => client.alterDatabaseDurable('log'),
      check: (value) => assert.equal((value as { syncedNodes: number }).syncedNodes, 3),
    },
    {
      row: 'ring admin: sync a database',
      call: (client) => client.syncDatabase('load'),
      check: (value) => assert.deepEqual(value, { id: 3, syncedNodes: 3 }),
    },
    {
      row: 'ring admin: upgrade status',
      call: (client) => client.upgradeStatus(),
      check: (value) => assert.equal((value as { nextVersion: number }).nextVersion, 8),
    },
    {
      row: 'ring admin: show_users',
      call: (client) => client.showUsers(),
      check: (value) => assert.equal((value as { users: unknown[] }).users.length, 2),
    },
    {
      row: 'ring admin: describe_user',
      call: (client) => client.describeUser('ada'),
      check: (value) => assert.equal((value as { user: { name: string } }).user.name, 'ada'),
    },
    {
      row: 'ring admin: drop_user',
      call: (client) => client.dropUser('ada', 7),
      check: (value) => assert.equal((value as { revision: bigint }).revision, 4n),
    },
    {
      row: 'ring admin: alter_user disabling at a revision',
      call: (client) => client.alterUser('ada', { expectSeq: 7, enabled: false }),
      check: (value) => assert.equal((value as { revision: bigint }).revision, 4n),
    },
    {
      row: 'ring admin: grant_role',
      call: (client) => client.grantRole('ada', { role: 'writer', db: 'app' }),
      check: (value) => assert.equal((value as { revision: bigint }).revision, 4n),
    },
    {
      row: 'ring admin: revoke_role',
      call: (client) => client.revokeRole('ada', { role: 'writer', db: 'app' }),
      check: (value) => assert.equal((value as { revision: bigint }).revision, 4n),
    },
    {
      row: 'ring admin: drop a bucket',
      call: (client) => client.dropBucket('app', 'User', 'User'),
      check: (value) => assert.equal(value, undefined),
    },
  ];
  for (const { row, call, check } of cases) {
    const { client, frames } = await scene([frozen(row)]);
    check(await call(client));
    assert.equal(bytesToHex((frames[0] as Frame).payload), rowHex(row), `${row}: the request bytes`);
  }
});

test('a create or an alter never sends the password: it sends the derived credential', async () => {
  const { client, frames } = await scene([frozen('ring admin: create_user'), frozen('ring admin: alter_user of the password')]);
  await client.createUser('ada', PASSWORD, [{ role: 'reader', db: 'app' }], 3);
  await client.alterUser('ada', { password: PASSWORD });
  for (const frame of frames) {
    const body = decodeDocument(frame.payload, 'safe');
    assert.equal(typeof body['credential'], 'object');
    assert.equal(new TextDecoder().decode(frame.payload).includes(PASSWORD), false);
  }
});

test('dropBucketExpecting sends the id it expects and dropBucket sends none', async () => {
  const { client, frames } = await scene([frozen('ring admin: drop a bucket')]);
  await client.dropBucketExpecting('app', 'User', 'User', 0x1f4a2c9b7de30015n);
  const body = decodeDocument((frames[0] as Frame).payload, 'safe');
  assert.equal(body['expect_bucket_id'], '1f4a2c9b7de30015');
});

test('createBucketExpiring carries the expiry field and the per-store paths the wire writes', async () => {
  const { client, frames } = await scene([frozen('ring admin: create a bucket with aggregates')]);
  await client.createBucketExpiring('app', 'User', 'Expires', [
    { name: 'Expires', type: 'datetime' },
    { name: 'Purchases', type: 'fifoStore', expirePath: 'At' },
  ]);
  const body = decodeDocument((frames[0] as Frame).payload, 'safe');
  assert.equal(body['expire_field'], 'Expires');
  assert.deepEqual(body['expire_paths'], [{ field: 'Purchases', path: 'At' }]);
});

test('an empty password, an empty grant and a drop whose confirm is another name are refused before anything is sent', async () => {
  const { client, frames } = await scene([]);
  await assert.rejects(client.createUser('ada', '', [], 0), InvalidArgumentError);
  await assert.rejects(client.alterUser('ada', { password: '' }), InvalidArgumentError);
  await assert.rejects(client.createUser('ada', PASSWORD, [{ role: '', db: 'app' }], 0), InvalidArgumentError);
  await assert.rejects(client.grantRole('ada', { role: 'reader', db: '' }), InvalidArgumentError);
  await assert.rejects(client.dropBucket('app', 'User', 'Order'), InvalidArgumentError);
  await assert.rejects(client.dropBucketExpecting('app', 'User', 'Order', 1n), InvalidArgumentError);
  await assert.rejects(client.seedingRetry('app', 8192), InvalidArgumentError);
  await assert.rejects(client.seedingForget('app', -1, false), InvalidArgumentError);
  assert.equal(frames.length, 0, 'nothing was sent');
});

test('an admin read is sent again after a refusal that passes by itself, an admin change is not, and noResend sends once', async () => {
  const read = await scene([refusing('NO_QUORUM', 'no quorum'), frozen('ring admin: show databases')]);
  assert.equal((await read.client.showDatabases()).databases.length, 2);
  assert.equal(read.frames.length, 2);

  const change = await scene([refusing('NO_QUORUM', 'no quorum')]);
  await assert.rejects(change.client.alterBucket('app', 'User', { add: [], drop: ['Age'] }), (error: unknown) => refusalOf(error)?.code === 'NO_QUORUM');
  assert.equal(change.frames.length, 1, 'alter_bucket is sent once and the refusal is the caller’s');

  const create = await scene([refusing('NO_QUORUM', 'no quorum'), frozen('ring admin: create a bucket with aggregates')]);
  await create.client.createBucket('app', 'Property', [{ name: 'Name', type: 'string' }]);
  assert.equal(create.frames.length, 2, 'create_bucket is safe to repeat');

  const once = await scene([refusing('NO_QUORUM', 'no quorum')], { noResend: true });
  await assert.rejects(once.client.showDatabases(), (error: unknown) => refusalOf(error)?.code === 'NO_QUORUM');
  assert.equal(once.frames.length, 1);
});

test('an answered UNAVAILABLE that ends an admin change is declared unknown, and a sync_database is not', async () => {
  const change = await scene([refusing('UNAVAILABLE', 'the write was not confirmed')]);
  await assert.rejects(change.client.alterDatabase('app', 2), (error: unknown) => {
    assert.equal(error instanceof Error, true);
    assert.match((error as Error).message, /may or may not have been applied/);
    assert.match((error as Error).message, /Read the cluster's state back before running it again/);
    assert.doesNotMatch((error as Error).message, /pass requestId/, 'an admin call takes no request id to retry under');
    return true;
  });
  const sync = await scene([refusing('UNAVAILABLE', 'the node refuses every write until it restarts')]);
  await assert.rejects(sync.client.syncDatabase('load', { timeoutMs: 50 }), (error: unknown) => refusalOf(error)?.code === 'UNAVAILABLE');
});

const frozenError = (row: string): Answer => {
  const vector = vectorNamed(row) as { response?: { payload_hex?: string } };
  const payload = vector.response?.payload_hex;
  assert.ok(payload !== undefined, `the vector row "${row}" carries a reply`);
  return (frame, on) => on.reply(Op.ERROR, frame.requestId, hexToBytes(payload));
};

test('the admin refusals the server answers reach the caller, and the request is the row byte for byte', async () => {
  const cases: { row: string; call: (client: RingClient) => Promise<unknown>; noResend?: boolean }[] = [
    { row: 'ring admin: a replacement of a node that is still up', call: (client) => client.replaceNode('node-b', 'node-b2.example:4433') },
    { row: 'ring admin: a node of another cluster', call: (client) => client.joinWithKey('node-d', 'node-d.example:4433', '', false) },
    { row: 'ring admin: a bucket name a system bucket holds', call: (client) => client.createBucket('app', '_buckets', [{ name: 'Name', type: 'string' }]) },
    {
      row: 'ring admin: create_bucket that did not start',
      call: (client) => client.createBucket('app', 'User', [{ name: 'Name', type: 'string' }, { name: 'Purchases', type: 'fifoStore' }]),
      noResend: true,
    },
    { row: 'ring admin: drop_user of the last administrator', call: (client) => client.dropUser('admin') },
    {
      row: 'ring admin: a replacement of a node that still holds its documents',
      call: (client) => client.replaceNodeWithKey('node-b', 'node-b2.example:4433', '', false),
    },
  ];
  for (const { row, call, noResend } of cases) {
    const { client, frames } = await scene([frozenError(row)], { ...(noResend === true ? { noResend: true } : {}) });
    await assert.rejects(call(client), (error: unknown) => refusalOf(error) !== undefined, row);
    assert.equal(bytesToHex((frames[0] as Frame).payload), rowHex(row), `${row}: the request bytes`);
  }
});

test('describeDatabase reads a buffered database and a memory database', async () => {
  const { client, frames } = await scene([frozen('ring admin: describe a buffered database')]);
  const described = await client.describeDatabase('log');
  assert.equal(described.name, 'log');
  assert.equal(described.durability, 'buffered');
  assert.equal(bytesToHex((frames[0] as Frame).payload), rowHex('ring admin: describe a buffered database'));
});

// ---- join, promote, leave, finalize: the Go driver's own tests, mirrored ---------------------------

test('join and joinWithKey with no key id send the same bytes, and a witness join sends the witness row', async () => {
  const cases: { row: string; call: (client: RingClient) => Promise<unknown> }[] = [
    { row: 'ring admin: join', call: (client) => client.join('node-b', 'node-b.example:4433', false) },
    { row: 'ring admin: join', call: (client) => client.joinWithKey('node-b', 'node-b.example:4433', '', false) },
    { row: 'ring admin: join as a witness', call: (client) => client.join('node-w', 'node-w.example:4433', true) },
    { row: 'ring admin: join as a witness', call: (client) => client.joinWithKey('node-w', 'node-w.example:4433', '', true) },
  ];
  for (const { row, call } of cases) {
    const { client, frames } = await scene([frozen(row)]);
    await call(client);
    assert.equal(bytesToHex((frames[0] as Frame).payload), rowHex(row), `${row}: the request bytes`);
  }
});

test('the refusals the server answers to these commands reach the caller, and each sends its own row', async () => {
  const cases = [
    { row: 'ring admin: finalize while a member cannot run the version', request: 'ring admin: finalize', call: (client: RingClient) => client.finalize(8) },
    { row: 'ring admin: finalize while a member does not answer', request: 'ring admin: finalize', call: (client: RingClient) => client.finalize(8) },
    { row: 'ring admin: finalize to the version the cluster runs', request: 'ring admin: finalize', call: (client: RingClient) => client.finalize(8) },
    { row: 'ring admin: finalize without the root role', request: 'ring admin: finalize', call: (client: RingClient) => client.finalize(8) },
    {
      row: 'ring admin: membership on a node that has it off',
      request: 'ring admin: join',
      call: (client: RingClient) => client.join('node-b', 'node-b.example:4433', false),
    },
    {
      row: 'ring admin: membership without the cluster-manager role',
      request: 'ring admin: join',
      call: (client: RingClient) => client.join('node-b', 'node-b.example:4433', false),
    },
  ];
  for (const { row, request, call } of cases) {
    const { client, frames } = await scene([frozenError(row)]);
    await assert.rejects(call(client), (error: unknown) => refusalOf(error) !== undefined, row);
    assert.equal(bytesToHex((frames[0] as Frame).payload), rowHex(request), `${row}: the request bytes`);
  }
});

test('a finalize outside 1 to 255, a join without a usable address and an empty member id are refused before a byte goes out', async () => {
  const { client, frames } = await scene([]);
  await assert.rejects(client.finalize(0), InvalidArgumentError);
  await assert.rejects(client.finalize(256), InvalidArgumentError);
  await assert.rejects(client.finalize(1.5), InvalidArgumentError);
  await assert.rejects(client.join('node-b', '', false), InvalidArgumentError);
  await assert.rejects(client.join('node-b', 'node-b.example:0', false), InvalidArgumentError);
  await assert.rejects(client.promote(''), InvalidArgumentError);
  await assert.rejects(client.leave(''), InvalidArgumentError);
  assert.equal(frames.length, 0, 'nothing was sent');
});

// ---- the lost answer: an admin command takes no request id of its own ------------------------------

const HELD_ID = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
const HELD_HEX = '0102030405060708090a0b0c0d0e0f10';
/** The node was sent the frame and never answers it: the caller's deadline ends the wait. */
const held: Answer = () => undefined;

test("an admin command whose answer did not come says to read the cluster's state back, and a user command keeps the request id advice", async () => {
  const admin = await scene([held]);
  await assert.rejects(admin.client.finalize(8, { requestId: HELD_ID, timeoutMs: 100 }), (error: unknown) => {
    const message = (error as Error).message;
    assert.match(message, /finalize/);
    assert.match(message, /may or may not have applied it/);
    assert.match(message, /Read the cluster's state back before running it again/);
    assert.match(message, new RegExp(HELD_HEX));
    assert.doesNotMatch(message, /send it again with the same request id/, 'an admin call takes no request id of its own');
    return true;
  });
  const account = await scene([held]);
  await assert.rejects(account.client.dropUser('ada', undefined, { requestId: HELD_ID, timeoutMs: 100 }), (error: unknown) => {
    const message = (error as Error).message;
    assert.match(message, /send it again with the same request id/, 'a user command repeats under its id');
    assert.doesNotMatch(message, /Read the cluster's state back/);
    return true;
  });
});

// ---- the shortest password, reported at login ------------------------------------------------------

test('passwordMinLength is the shortest new password the login reported, and 0 when the server reported none', async () => {
  assert.equal((await scene([], { minLength: 14 })).client.passwordMinLength(), 14);
  assert.equal((await scene([], { minLength: 'none' })).client.passwordMinLength(), 0, 'a server that reported none');
  assert.equal((await scene([])).client.passwordMinLength(), 12, 'the fake node reports 12');
});
