// SPDX-License-Identifier: Apache-2.0
//
// The contract steps: every public method of the ring client, its bucket handles and its entity and
// store handles, named as Type.Method with the one call that exercises it against a real ring. The
// live test runs the rows in order (a step builds on what the ones before it left on the ring), and
// the unit test holds the table to the source, so a public method with no row fails the suite.

import assert from 'node:assert/strict';

import { InvalidArgumentError } from '../../src/errors.js';
import type { RingNodeDescription } from '../../src/ring/admin.js';
import { RingClient, type RingClientOptions, type RingDialOptions } from '../../src/ring/client.js';
import { refusalOf } from '../../src/ring/errors.js';
import type { RingBucket } from '../../src/ring/bucket.js';
import type { GetManyResult } from '../../src/ring/get-many-call.js';
import type { RingEntity, RingStore } from '../../src/ring/entity.js';
import { readDocument } from '../../src/ring/read-document.js';

/** What the steps share: how to open the clients, the names this run creates, and what the steps before left. */
export interface RingContractScene {
  /** What `RingClient.dial` is called with; the live test fills it from the environment. */
  dial: RingDialOptions;
  /** What `RingClient.connect` is called with, built by the live test from the same trust decision as `dial`. */
  connect?: RingClientOptions;
  /** Every driver address the ring was built with, for the topology step. */
  expectedAddresses: readonly string[];
  client?: RingClient;
  second?: RingClient;
  /** The database this run creates; unique per run so a second run needs nothing cleaned up. */
  database: string;
  bucketName: string;
  bucket?: RingBucket;
  entity?: RingEntity;
  store?: RingStore;
  /** What the describeNode step read, so joinWithKey can name the key the node printed. */
  node?: RingNodeDescription;
  /** The drop fence showUsers read, which createUser passes so a dropped account is never recreated. */
  dropSeq?: bigint;
}

/** One row of the table: a public method and the call that exercises it, or why the live run holds it. */
export interface RingContractStep {
  /** The method as the source names it, `Type.Method`. */
  method: string;
  /** The call that exercises it against a real ring. */
  run(scene: RingContractScene): Promise<void>;
}

/** The bucket the run creates: one scalar field and one field of each store type. */
const FIELDS = [
  { name: 'Name', type: 'string' },
  { name: 'Age', type: 'int' },
  { name: 'Purchases', type: 'fifoStore' },
  { name: 'Photos', type: 'lifoStore' },
  { name: 'Tags', type: 'hashStore' },
  { name: 'Scores', type: 'btreeStore' },
  { name: 'Jobs', type: 'heapStore' },
  { name: 'Data', type: 'blobStore' },
  {
    name: 'Totals',
    type: 'hashStore',
    aggregates: [{ kind: 'sum', field: 'count' }, { kind: 'sum by', field: 'count', by: 'kind' }, { kind: 'count by', by: 'kind' }],
  },
] as const;


function client(scene: RingContractScene): RingClient {
  if (scene.client === undefined) throw new Error('the RingClient.dial step did not leave a client');
  return scene.client;
}

function bucket(scene: RingContractScene): RingBucket {
  if (scene.bucket === undefined) throw new Error('the RingClient.bucket step did not leave a bucket');
  return scene.bucket;
}

function entity(scene: RingContractScene): RingEntity {
  if (scene.entity === undefined) throw new Error('the RingBucket.entity step did not leave an entity');
  return scene.entity;
}

/** A handle on one store of `id`: the store steps make their own, so each one sends the verb it names. */
function store(scene: RingContractScene, id: string, field: string): RingStore {
  return bucket(scene).field(id, field);
}

/**
 * Runs `call` on the member that owns the keys of a statement that rewrites a declaration (an alter or
 * a drop): such a statement cannot be forwarded, so every other member refuses it NOT_OWNER and says
 * where to run it. One statement rewrites more than one key — a drop writes the dropping marker, the
 * reverse index and then deletes the declaration and the reverse document — and each key has an owner
 * of its own, so a refusal after some of that work is progress, not a failure, and the server's own
 * text says the statement is safe to repeat. The step therefore cycles the ring, keeping the
 * connections it opened, until a member accepts the statement.
 */
async function onOwner<T>(scene: RingContractScene, name: string, call: (owner: RingClient) => Promise<T>): Promise<T> {
  const dialled = client(scene);
  const dialledAddress = scene.dial.address;
  if (dialledAddress === undefined) throw new Error('the live test did not build the dial address');
  const addresses = [dialledAddress, ...scene.expectedAddresses.filter((address) => address !== dialledAddress)];
  const owners = new Map<string, RingClient>([[dialledAddress, dialled]]);
  let refused: unknown;
  try {
    // Each round reaches every member once, and each member advances the statement as far as the keys
    // it owns: three rounds cover a drop's four writes on a three-member ring, and the rest is margin.
    for (let round = 0; round < addresses.length + 3; round += 1) {
      for (const address of addresses) {
        let owner = owners.get(address);
        if (owner === undefined) {
          owner = await RingClient.dial({ ...scene.dial, address });
          owners.set(address, owner);
        }
        try {
          return await call(owner);
        } catch (error) {
          if (refusalOf(error)?.code !== 'NOT_OWNER') throw error;
          refused = error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    for (const owner of owners.values()) if (owner !== dialled) owner.close();
  }
  throw new Error(`no member accepted the statement on bucket "${name}": ${String(refused)}`);
}

/** The buffered database the durability steps create; unique per run because `scene.database` is. */
function bufferedDatabaseOf(scene: RingContractScene): string {
  return `${scene.database}_buffered`;
}

/** The account the user steps create, change and drop; unique per run because `scene.database` is. */
function userNameOf(scene: RingContractScene): string {
  return `${scene.database}_user`;
}

/** A database that no step creates, so a seeding verb names a slot this node cannot hold. */
function absentDatabaseOf(scene: RingContractScene): string {
  return `${scene.database}_absent`;
}

/** The password the user steps create their own account with, and the one alterUser changes it to. */
const USER_PASSWORD = 'contract-Passw0rd-2026';
const USER_PASSWORD_CHANGED = 'contract-Passw0rd-2027';

/** Whether one key of a get-many came back as a document; a key's own refusal is thrown, not read as absent. */
function foundOf(result: GetManyResult | undefined): boolean {
  if (result === undefined) return false;
  if ('error' in result) throw result.error;
  return result.found;
}

/** The document a get answered with, read with the driver's own reader. */
function documentOf(bytes: Uint8Array): Record<string, unknown> {
  return readDocument(bytes);
}

/** Pushes `count` elements onto `field` so a peek, a pop or a claim has something to take. */
async function fill(handle: RingBucket, field: string, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) await handle.push('ada', field, { item: index });
}

/**
 * The rows, in the order they run. A row that fails stops the run, because the later rows read the
 * document, the store or the lease the earlier ones wrote.
 */
export function ringContractSteps(): RingContractStep[] {
  return [
    {
      method: 'RingClient.dial',
      run: async (scene) => {
        scene.client = await RingClient.dial(scene.dial);
        assert.equal(typeof scene.client.nextRequestId, 'function');
      },
    },
    {
      method: 'RingClient.connect',
      run: async (scene) => {
        const connect = scene.connect;
        if (connect === undefined) throw new Error('the live test did not build the connect options');
        // Kept open until the RingClient.close step, so that step closes a connection this one made.
        scene.second = await RingClient.connect(connect);
        assert.equal(typeof scene.second.noResend, 'boolean');
      },
    },
    {
      method: 'RingClient.nextRequestId',
      run: async (scene) => {
        const first = client(scene).nextRequestId();
        const second = client(scene).nextRequestId();
        assert.equal(first.length, 16, 'a request id is the 16 bytes of the wire');
        assert.notDeepEqual(first, second, 'two request ids are different');
      },
    },
    {
      method: 'RingClient.createDatabase',
      run: async (scene) => {
        const info = await client(scene).createDatabase(scene.database, { rf: 1 });
        assert.notEqual(info, undefined, 'a new database was created');
        // A keyed call routed with a view that does not list the database cannot know its factor, so it goes
        // to the dialled node; a store verb there is refused NOT_OWNER because it cannot be forwarded. Wait
        // until the cluster's own view lists the database, so the client's first routed call sees it too.
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const view = await client(scene).topology();
          if (view.databases.some((database) => database.name === scene.database)) return;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        assert.fail(`the cluster's view never listed database ${scene.database}`);
      },
    },
    {
      method: 'RingClient.showDatabases',
      run: async (scene) => {
        // A read that pages by cursor: keep asking while the server says there is more, and stop once the
        // database this run created is on a page.
        let page = await client(scene).showDatabases();
        let listed = page.databases.some((database) => database.name === scene.database);
        for (let at = 0; page.more && at < 20 && !listed; at += 1) {
          page = await client(scene).showDatabases({ cursor: page.cursor });
          listed = page.databases.some((database) => database.name === scene.database);
        }
        assert.ok(listed, `showDatabases lists ${scene.database}`);
      },
    },
    {
      method: 'RingClient.describeDatabase',
      run: async (scene) => {
        const described = await client(scene).describeDatabase(scene.database);
        assert.equal(described.name, scene.database);
        assert.equal(described.rf, 1);
        assert.equal(described.storage, 'disk');
      },
    },
    {
      method: 'RingClient.describeNode',
      run: async (scene) => {
        const node = await client(scene).describeNode();
        assert.ok(node.nodeId.length > 0, 'describeNode names the node that answered');
        assert.ok((node.keyId ?? '').startsWith('SHA256:'), `describeNode reports the key id the node printed: ${String(node.keyId)}`);
        scene.node = node;
      },
    },
    {
      method: 'RingClient.createDatabaseWithStorage',
      run: async (scene) => {
        const info = await client(scene).createDatabaseWithStorage(`${scene.database}_disk`, 1, 'disk');
        assert.equal(info.storage, 'disk', 'the storage word the server answered is the one the database keeps');
      },
    },
    {
      method: 'RingClient.createDatabaseBuffered',
      run: async (scene) => {
        const info = await client(scene).createDatabaseBuffered(bufferedDatabaseOf(scene), 1, 'disk');
        assert.equal(info.durability, 'buffered');
      },
    },
    {
      method: 'RingClient.alterDatabase',
      run: async (scene) => {
        // A raise to the factor already in force commits nothing, so the call exercises the verb without
        // moving a single copy, and the databases the later steps read keep the factor they were created with.
        const altered = await client(scene).alterDatabase(scene.database, 1);
        assert.equal(altered.rf, 1);
        assert.equal(altered.wasRf, 1);
      },
    },
    {
      method: 'RingClient.syncDatabase',
      run: async (scene) => {
        // A server that serves sync_database confirms its members' logs; a server built before the
        // durability admin commands refuses the command name itself and changes nothing. The step keeps
        // the server's own answer, so the table runs against both builds.
        const answer = await client(scene).syncDatabase(bufferedDatabaseOf(scene)).then(
          (synced) => `confirmed by ${synced.syncedNodes} member(s)`,
          (error: unknown) => {
            assert.match((error as Error).message, /is not an admin command/);
            return 'refused by a server that does not serve sync_database';
          },
        );
        assert.ok(answer.length > 0);
      },
    },
    {
      method: 'RingClient.alterDatabaseDurable',
      run: async (scene) => {
        // On a server that serves the durability alter the buffered database becomes durable and every
        // member's log is synced; on a server built before it the alter is refused as a stray member and
        // nothing changes. Either answer leaves the database and the ring as they were for the steps after.
        const answer = await client(scene).alterDatabaseDurable(bufferedDatabaseOf(scene)).then(
          async (made) => {
            assert.ok(made.syncedNodes >= 1, `alterDatabaseDurable names the members that confirmed: ${made.syncedNodes}`);
            const described = await client(scene).describeDatabase(bufferedDatabaseOf(scene));
            assert.notEqual(described.durability, 'buffered', 'the database is durable after the alter');
            return `made durable, confirmed by ${made.syncedNodes} member(s)`;
          },
          (error: unknown) => {
            // A server built before the durability alter drops the member and then finds no rf, and one that
            // knows the member but not the change refuses it as a stray; both refuse and change nothing.
            assert.match((error as Error).message, /is not an admin command|alter_database: rf is 0|alter_database takes only database rf/);
            return 'refused by a server that does not serve the durability alter';
          },
        );
        assert.ok(answer.length > 0);
      },
    },
    {
      method: 'RingClient.upgradeStatus',
      run: async (scene) => {
        const report = await client(scene).upgradeStatus();
        assert.ok(report.total >= 1, `upgradeStatus reports the members: ${report.total}`);
        assert.ok(Array.isArray(report.rows), 'upgradeStatus reports one row per member it asked');
      },
    },
    {
      method: 'RingClient.seedingStatus',
      run: async (scene) => {
        const page = await client(scene).seedingStatus({ database: scene.database });
        assert.ok(Array.isArray(page.rows), 'seedingStatus answers a rows array');
        for (const row of page.rows) assert.equal(row.database, scene.database);
      },
    },
    {
      method: 'RingClient.seedingRetry',
      run: async (scene) => {
        // A database no step creates has no slot record on this node, so the retry is refused SEED_NOT_HELD
        // and changes nothing; the slot the step names is one the ring keeps for a database it never had.
        await assert.rejects(client(scene).seedingRetry(absentDatabaseOf(scene), 0), (error: unknown) => {
          const refusal = refusalOf(error);
          assert.ok(refusal !== undefined, `seedingRetry refused with a ring refusal: ${String(error)}`);
          assert.equal(refusal.code, 'SEED_NOT_HELD');
          assert.match(refusal.message, /is absent on this node/);
          return true;
        });
      },
    },
    {
      method: 'RingClient.seedingForget',
      run: async (scene) => {
        // The same absent database: no record to forget, so the forget is refused SEED_NOT_HELD with the
        // forget text and no range, copy or retired record is touched.
        await assert.rejects(client(scene).seedingForget(absentDatabaseOf(scene), 0, false), (error: unknown) => {
          const refusal = refusalOf(error);
          assert.ok(refusal !== undefined, `seedingForget refused with a ring refusal: ${String(error)}`);
          assert.equal(refusal.code, 'SEED_NOT_HELD');
          assert.match(refusal.message, /has no record on this node/);
          return true;
        });
      },
    },
    {
      method: 'RingClient.createBucket',
      run: async (scene) => {
        const info = await client(scene).createBucket(scene.database, scene.bucketName, [...FIELDS]);
        assert.equal(info.name, scene.bucketName);
      },
    },
    {
      method: 'RingClient.describeBucket',
      run: async (scene) => {
        const info = await client(scene).describeBucket(scene.database, scene.bucketName);
        assert.deepEqual(info.fields.map((field) => field.name).slice(0, 2), ['_id_', 'Name']);
      },
    },
    {
      method: 'RingClient.showBuckets',
      run: async (scene) => {
        // A read that pages by cursor, stopped as soon as the bucket this run created is on a page.
        let page = await client(scene).showBuckets(scene.database);
        let listed = page.buckets.some((candidate) => candidate.name === scene.bucketName);
        for (let at = 0; page.more && at < 20 && !listed; at += 1) {
          page = await client(scene).showBuckets(scene.database, { cursor: page.cursor });
          listed = page.buckets.some((candidate) => candidate.name === scene.bucketName);
        }
        assert.ok(listed, `showBuckets lists ${scene.bucketName}`);
      },
    },
    {
      method: 'RingClient.createBucketExpiring',
      run: async (scene) => {
        // A bucket of its own, with a datetime field its documents expire at: the drop steps below take it
        // out, and the main bucket the later steps read is never altered or dropped.
        const info = await client(scene).createBucketExpiring(
          scene.database,
          'Expiring',
          'ExpiresAt',
          [{ name: 'Name', type: 'string' }, { name: 'ExpiresAt', type: 'datetime' }],
        );
        assert.equal(info.name, 'Expiring');
      },
    },
    {
      method: 'RingClient.alterBucket',
      run: async (scene) => {
        const info = await onOwner(scene, 'Expiring', (owner) =>
          owner.alterBucket(scene.database, 'Expiring', { add: [{ name: 'Note', type: 'string' }] }),
        );
        assert.ok(info.fields.some((field) => field.name === 'Note'), 'the declaration in force holds the added field');
      },
    },
    {
      method: 'RingClient.dropBucketExpecting',
      run: async (scene) => {
        // The id describeBucket answers is the one the alter left in force, so the drop matches the bucket
        // the step means and removes nothing else.
        await onOwner(scene, 'Expiring', async (owner) => {
          const target = await owner.describeBucket(scene.database, 'Expiring');
          await owner.dropBucketExpecting(scene.database, 'Expiring', 'Expiring', target.id);
        });
      },
    },
    {
      method: 'RingClient.dropBucket',
      run: async (scene) => {
        // A second bucket of the step's own, so the drop has a name no earlier step created and the main
        // bucket stays for the document and store steps. The create can be forwarded; the drop goes to the
        // owner.
        await client(scene).createBucket(scene.database, 'Dropped', [{ name: 'Name', type: 'string' }]);
        await onOwner(scene, 'Dropped', (owner) => owner.dropBucket(scene.database, 'Dropped', 'Dropped'));
      },
    },
    {
      method: 'RingClient.bucket',
      run: async (scene) => {
        scene.bucket = client(scene).bucket(scene.database, scene.bucketName);
        assert.equal(scene.bucket.where, `${scene.database}.${scene.bucketName}`);
      },
    },
    {
      method: 'RingClient.topology',
      run: async (scene) => {
        const view = await client(scene).topology();
        const listed = [...view.members, ...view.witnesses].map((member) => member.clientAddr);
        assert.ok(view.members.length >= 3, `the ring lists ${view.members.length} data members; this test needs the three it was pointed at`);
        for (const address of scene.expectedAddresses) assert.ok(listed.includes(address), `the topology lists ${address}: ${listed.join(', ')}`);
      },
    },
    {
      method: 'RingClient.passwordMinLength',
      run: async (scene) => {
        const shortest = client(scene).passwordMinLength();
        assert.ok(shortest >= 0, `the login reported ${shortest} as the shortest password`);
      },
    },
    {
      method: 'RingClient.join',
      run: async (scene) => {
        // One of the ring's own members, joined again at the address it already publishes: a join of a known
        // id at the same address answers the same result, so the three nodes the later steps need stay.
        const member = (await client(scene).topology()).members[0];
        if (member === undefined) throw new Error('the topology step listed no member to join again');
        const answer = await client(scene).join(member.id, member.dataAddr, false).then(
          (joined) => `committed at ${joined.stateSeq}`,
          (error: unknown) => {
            // A v1.2 leader refuses a join that names no key id, and its refusal names the fix.
            assert.match((error as Error).message, /key id/i);
            return 'refused for its key id';
          },
        );
        assert.ok(answer.length > 0);
      },
    },
    {
      method: 'RingClient.joinWithKey',
      run: async (scene) => {
        // The node this connection is on, joined again at the address it already publishes with the key id
        // it printed: a known id at the same address answers its committed facts, so no member is added,
        // removed or moved, and the three nodes the later steps read stay as they are.
        const node = scene.node;
        if (node === undefined) throw new Error('the describeNode step did not leave a node');
        if (node.keyId === undefined) throw new Error('describeNode did not report the node key id');
        const member = (await client(scene).topology()).members.find((candidate) => candidate.id === node.nodeId);
        if (member === undefined) throw new Error(`the topology does not list ${node.nodeId}`);
        const joined = await client(scene).joinWithKey(member.id, member.dataAddr, node.keyId, false);
        assert.ok(joined.stateSeq >= 0n, `joinWithKey answered the committed position ${joined.stateSeq}`);
      },
    },
    {
      method: 'RingClient.promote',
      run: async (scene) => {
        // A member that already votes is answered with the facts and nothing changes.
        const voter = (await client(scene).topology()).members.find((member) => member.votes);
        if (voter === undefined) throw new Error('the ring lists no voting member to promote');
        const promoted = await client(scene).promote(voter.id);
        assert.ok(promoted.stateSeq >= 0n, `promote answered the committed position ${promoted.stateSeq}`);
      },
    },
    {
      method: 'RingClient.leave',
      run: async (scene) => {
        // A leave of a node the cluster does not know is refused and removes nobody: a real leave would take
        // one of the three nodes this run needs.
        await assert.rejects(client(scene).leave('node-that-left-before-this-run'), (error: unknown) => refusalOf(error) !== undefined);
      },
    },
    {
      method: 'RingClient.finalize',
      run: async (scene) => {
        // A finalize cannot be undone, so the live call is its argument check: a version outside 1 to 255 is
        // refused before a byte goes out, and the ring keeps the version every member already runs.
        await assert.rejects(client(scene).finalize(0), InvalidArgumentError);
      },
    },
    {
      method: 'RingClient.removeNode',
      run: async (scene) => {
        // A node the cluster does not know is refused NOT_FOUND, and nothing is removed: a real removal
        // would take one of the three nodes this run reads.
        await assert.rejects(client(scene).removeNode('node-that-left-before-this-run', false), (error: unknown) => {
          const refusal = refusalOf(error);
          assert.ok(refusal !== undefined, `removeNode refused with a ring refusal: ${String(error)}`);
          assert.equal(refusal.code, 'NOT_FOUND');
          assert.match(refusal.message, /is not a member of this cluster/);
          return true;
        });
      },
    },
    {
      method: 'RingClient.replaceNode',
      run: async (scene) => {
        // replaceNode sends an empty key id, and the server refuses that INVALID_ARGUMENT before it looks at
        // a member or dials a machine, so the statement cannot touch the ring.
        await assert.rejects(client(scene).replaceNode('node-that-left-before-this-run', 'node-that-left-before-this-run.example:4433'), (error: unknown) => {
          const refusal = refusalOf(error);
          assert.ok(refusal !== undefined, `replaceNode refused with a ring refusal: ${String(error)}`);
          assert.equal(refusal.code, 'INVALID_ARGUMENT');
          assert.match(refusal.message, /needs --key-id/);
          return true;
        });
      },
    },
    {
      method: 'RingClient.replaceNodeWithKey',
      run: async (scene) => {
        // With a key id the key check passes and the unknown member is refused NOT_FOUND before any machine
        // is dialled, so no member is replaced and no address is contacted.
        await assert.rejects(
          client(scene).replaceNodeWithKey('node-that-left-before-this-run', 'node-that-left-before-this-run.example:4433', `SHA256:${'0'.repeat(64)}`, false),
          (error: unknown) => {
            const refusal = refusalOf(error);
            assert.ok(refusal !== undefined, `replaceNodeWithKey refused with a ring refusal: ${String(error)}`);
            assert.equal(refusal.code, 'NOT_FOUND');
            assert.match(refusal.message, /is not a member of this cluster/);
            return true;
          },
        );
      },
    },
    {
      method: 'RingBucket.info',
      run: async (scene) => {
        const info = await bucket(scene).info();
        assert.equal(info.id, (await client(scene).describeBucket(scene.database, scene.bucketName)).id);
      },
    },
    {
      method: 'RingBucket.insert',
      run: async (scene) => {
        const written = await bucket(scene).insert('ada', { Name: 'Ada', Age: 36 });
        assert.equal(written.notApplied, false, `insert was applied: ${String(written.reason)}`);
      },
    },
    {
      method: 'RingBucket.get',
      run: async (scene) => {
        const profile = documentOf(await bucket(scene).get('ada'));
        assert.equal(profile['Name'], 'Ada');
      },
    },
    {
      method: 'RingBucket.upsert',
      run: async (scene) => {
        await bucket(scene).upsert('ada', { Name: 'Ada Lovelace', Age: 37 });
        assert.equal(documentOf(await bucket(scene).get('ada'))['Name'], 'Ada Lovelace');
      },
    },
    {
      method: 'RingBucket.update',
      run: async (scene) => {
        await bucket(scene).update('ada', { set: { Age: 38 } });
        assert.equal(documentOf(await bucket(scene).get('ada'))['Age'], 38);
      },
    },
    // The field reads come after the upsert, the way the entity rows run: they check the name upsert wrote.
    {
      method: 'RingBucket.getFields',
      run: async (scene) => {
        const named = documentOf(await bucket(scene).getFields('ada', ['Name']));
        assert.equal(named['Name'], 'Ada Lovelace');
        assert.equal(named['Age'], undefined, 'a field the call did not name is not in the answer');
      },
    },
    {
      method: 'RingBucket.getExpanded',
      run: async (scene) => {
        const read = await bucket(scene).getExpanded('ada');
        assert.equal(documentOf(read.document)['Name'], 'Ada Lovelace');
      },
    },
    {
      method: 'RingBucket.getMany',
      run: async (scene) => {
        const [found] = await bucket(scene).getMany(['ada']);
        assert.equal(foundOf(found), true);
      },
    },
    {
      method: 'RingClient.getMany',
      run: async (scene) => {
        const [found] = await client(scene).getMany([{ bucket: bucket(scene), id: 'ada' }]);
        assert.equal(foundOf(found), true);
      },
    },
    {
      method: 'RingBucket.push',
      run: async (scene) => {
        await bucket(scene).push('ada', 'Purchases', { item: 'coffee' });
      },
    },
    {
      method: 'RingBucket.pop',
      run: async (scene) => {
        const popped = documentOf(await bucket(scene).pop('ada', 'Purchases'));
        assert.notEqual(popped['item'], undefined, 'the pop returns the element the push added');
      },
    },
    {
      method: 'RingBucket.popN',
      run: async (scene) => {
        await fill(bucket(scene), 'Purchases', 3);
        const popped = await bucket(scene).popN('ada', 'Purchases', 2);
        assert.equal(popped.length, 2);
      },
    },
    {
      method: 'RingBucket.claim',
      run: async (scene) => {
        await fill(bucket(scene), 'Purchases', 2);
        const lease = await bucket(scene).claim('ada', 'Purchases', 2);
        assert.equal(lease.elements.length, 2);
      },
    },
    {
      method: 'RingBucket.ack',
      run: async (scene) => {
        await fill(bucket(scene), 'Purchases', 1);
        const lease = await bucket(scene).claim('ada', 'Purchases', 1);
        const acked = await bucket(scene).ack('ada', 'Purchases', lease.id);
        assert.equal(acked.live, false, 'an ack leaves live false');
      },
    },
    {
      method: 'RingBucket.release',
      run: async (scene) => {
        await fill(bucket(scene), 'Purchases', 1);
        const lease = await bucket(scene).claim('ada', 'Purchases', 1);
        const released = await bucket(scene).release('ada', 'Purchases', lease.id);
        assert.equal(released.live, true, 'the lease was live');
      },
    },
    {
      method: 'RingBucket.extend',
      run: async (scene) => {
        await fill(bucket(scene), 'Purchases', 1);
        const lease = await bucket(scene).claim('ada', 'Purchases', 1);
        const extended = await bucket(scene).extend('ada', 'Purchases', lease.id, 60_000);
        assert.equal(extended.live, true, 'the lease was live');
      },
    },
    {
      method: 'RingBucket.leaseGet',
      run: async (scene) => {
        await fill(bucket(scene), 'Purchases', 1);
        const lease = await bucket(scene).claim('ada', 'Purchases', 1);
        const read = await bucket(scene).leaseGet('ada', 'Purchases', lease.id);
        assert.equal(read.found, true);
        assert.equal(read.elements.length, 1);
      },
    },
    {
      method: 'RingBucket.put',
      run: async (scene) => {
        const written = await bucket(scene).put('ada', 'Tags', 'first', { tag: 'coffee' });
        assert.equal(written.notApplied, false, `put was applied: ${String(written.reason)}`);
      },
    },
    {
      method: 'RingBucket.inc',
      run: async (scene) => {
        await bucket(scene).inc('ada', 'Tags', 'visits', { count: 1 });
      },
    },
    {
      method: 'RingBucket.incAfter',
      run: async (scene) => {
        const added = await bucket(scene).incAfter('ada', 'Tags', 'visits', { count: 1 });
        assert.equal(added.result.notApplied, false);
        assert.notEqual(added.element, undefined, 'incAfter returns the element after the add');
      },
    },
    {
      method: 'RingBucket.putMany',
      run: async (scene) => {
        const written = await bucket(scene).putMany('ada', 'Tags', [
          { key: 'many-1', element: { tag: 'tea', count: 1 } },
          { key: 'many-2', element: { tag: 'cake', count: 2 } },
        ]);
        assert.equal(written.notApplied, false, `putMany was applied: ${String(written.reason)}`);
      },
    },
    {
      method: 'RingBucket.pushMany',
      run: async (scene) => {
        const written = await bucket(scene).pushMany('ada', 'Photos', [{ photo: 'one' }, { photo: 'two' }]);
        assert.equal(written.notApplied, false, `pushMany was applied: ${String(written.reason)}`);
      },
    },
    {
      method: 'RingBucket.pushHeapMany',
      run: async (scene) => {
        const written = await bucket(scene).pushHeapMany('ada', 'Jobs', [{ entryId: 'job-3', priority: 7, element: { job: 'ship' } }]);
        assert.equal(written.notApplied, false, `pushHeapMany was applied: ${String(written.reason)}`);
      },
    },
    {
      method: 'RingBucket.peekKeyed',
      run: async (scene) => {
        // Peek takes a queue or a heap, not a hash, so the step names Photos: pushMany left it two elements.
        const page = await bucket(scene).peekKeyed('ada', 'Photos', 2);
        assert.ok(page.elements.length <= 2, `the page holds at most the 2 elements asked for, read ${page.elements.length}`);
      },
    },
    {
      method: 'RingBucket.storeGet',
      run: async (scene) => {
        assert.equal(documentOf(await bucket(scene).storeGet('ada', 'Tags', 'many-1'))['tag'], 'tea');
      },
    },
    {
      method: 'RingBucket.storeList',
      run: async (scene) => {
        const page = await bucket(scene).storeList('ada', 'Tags', { limit: 10 });
        assert.ok(page.keys.length >= 2, 'the page lists the keys the many-element put wrote');
      },
    },
    {
      method: 'RingBucket.storeListExpanded',
      run: async (scene) => {
        // Totals names no far bucket, so the page is plain: the step proves the call and the page it reads.
        const page = await bucket(scene).storeListExpanded('ada', 'Totals', { limit: 10 });
        assert.equal(typeof page.more, 'boolean');
      },
    },
    {
      method: 'RingBucket.storeCount',
      run: async (scene) => {
        assert.ok(Number(await bucket(scene).storeCount('ada', 'Tags')) >= 2);
      },
    },
    {
      method: 'RingBucket.sum',
      run: async (scene) => {
        await bucket(scene).put('ada', 'Totals', 'coffee', { count: 2, kind: 'drink' });
        await bucket(scene).put('ada', 'Totals', 'cake', { count: 3, kind: 'food' });
        assert.equal(Number(await bucket(scene).sum('ada', 'Totals', 'count')), 5);
      },
    },
    {
      method: 'RingBucket.sumBy',
      run: async (scene) => {
        const page = await bucket(scene).sumBy('ada', 'Totals', 'count', 'kind');
        assert.ok(page.document.length > 0, 'the sum-by page carries its document');
      },
    },
    {
      method: 'RingBucket.countBy',
      run: async (scene) => {
        const page = await bucket(scene).countBy('ada', 'Totals', 'kind');
        assert.ok(page.document.length > 0, 'the count-by page carries its document');
      },
    },
    {
      method: 'RingBucket.describeStore',
      run: async (scene) => {
        const described = documentOf(await bucket(scene).describeStore('ada', 'Totals'));
        assert.ok(Object.keys(described).length > 0, 'the field keeps at least one aggregate');
      },
    },
    {
      method: 'RingBucket.take',
      run: async (scene) => {
        const taken = documentOf(await bucket(scene).take('ada', 'Tags', 'first'));
        assert.equal(taken['tag'], 'coffee');
      },
    },
    {
      method: 'RingBucket.pushHeap',
      run: async (scene) => {
        await bucket(scene).pushHeap('ada', 'Jobs', 'job-1', 5, { job: 'build' });
      },
    },
    {
      method: 'RingBucket.entity',
      run: async (scene) => {
        scene.entity = bucket(scene).entity('bob');
        assert.equal(scene.entity.id, 'bob');
      },
    },
    {
      method: 'RingBucket.field',
      run: async (scene) => {
        const photos = bucket(scene).field('bob', 'Photos');
        assert.equal(photos.field, 'Photos');
      },
    },
    {
      method: 'RingEntity.store',
      run: async (scene) => {
        scene.store = entity(scene).store('Purchases');
        assert.equal(scene.store.field, 'Purchases');
      },
    },
    {
      method: 'RingEntity.insert',
      run: async (scene) => {
        await entity(scene).insert({ Name: 'Bob', Age: 20 });
        assert.equal(documentOf(await entity(scene).get())['Name'], 'Bob');
      },
    },
    {
      method: 'RingEntity.get',
      run: async (scene) => {
        assert.equal(documentOf(await entity(scene).get())['Age'], 20);
      },
    },
    {
      method: 'RingEntity.upsert',
      run: async (scene) => {
        await entity(scene).upsert({ Name: 'Bob Builder', Age: 21 });
        assert.equal(documentOf(await entity(scene).get())['Name'], 'Bob Builder');
      },
    },
    {
      method: 'RingEntity.update',
      run: async (scene) => {
        await entity(scene).update({ set: { Age: 22 } });
        assert.equal(documentOf(await entity(scene).get())['Age'], 22);
      },
    },
    {
      method: 'RingEntity.getFields',
      run: async (scene) => {
        const named = documentOf(await entity(scene).getFields(['Name']));
        assert.equal(named['Name'], 'Bob Builder');
      },
    },
    {
      method: 'RingEntity.getExpanded',
      run: async (scene) => {
        const read = await entity(scene).getExpanded();
        assert.equal(documentOf(read.document)['Name'], 'Bob Builder');
      },
    },
    {
      method: 'RingEntity.delete',
      run: async (scene) => {
        await scene.entity?.delete();
        assert.equal(foundOf((await bucket(scene).getMany(['bob']))[0]), false, 'the entity is gone');
      },
    },
    {
      method: 'RingStore.push',
      run: async (scene) => {
        await store(scene, 'ada', 'Purchases').push({ item: 'tea' });
      },
    },
    {
      method: 'RingStore.pop',
      run: async (scene) => {
        // The queue holds what the bucket steps left, so the pop is checked for being an element, not for a name.
        assert.notEqual(documentOf(await store(scene, 'ada', 'Purchases').pop())['item'], undefined);
      },
    },
    {
      method: 'RingStore.popN',
      run: async (scene) => {
        await fill(bucket(scene), 'Purchases', 2);
        assert.equal((await store(scene, 'ada', 'Purchases').popN(2)).length, 2);
      },
    },
    {
      method: 'RingStore.take',
      run: async (scene) => {
        const scores = store(scene, 'ada', 'Scores');
        await scores.put('first', { score: 1 });
        assert.equal(documentOf(await scores.take('first'))['score'], 1);
      },
    },
    {
      method: 'RingStore.claim',
      run: async (scene) => {
        await fill(bucket(scene), 'Purchases', 1);
        const lease = await store(scene, 'ada', 'Purchases').claim(1);
        assert.equal(lease.elements.length, 1);
      },
    },
    {
      method: 'RingStore.ack',
      run: async (scene) => {
        const purchases = store(scene, 'ada', 'Purchases');
        await fill(bucket(scene), 'Purchases', 1);
        const lease = await purchases.claim(1);
        assert.equal((await purchases.ack(lease.id)).result.notApplied, false);
      },
    },
    {
      method: 'RingStore.release',
      run: async (scene) => {
        const purchases = store(scene, 'ada', 'Purchases');
        await fill(bucket(scene), 'Purchases', 1);
        const lease = await purchases.claim(1);
        assert.equal((await purchases.release(lease.id)).live, true);
      },
    },
    {
      method: 'RingStore.extend',
      run: async (scene) => {
        const purchases = store(scene, 'ada', 'Purchases');
        await fill(bucket(scene), 'Purchases', 1);
        const lease = await purchases.claim(1);
        assert.equal((await purchases.extend(lease.id, 60_000)).live, true);
      },
    },
    {
      method: 'RingStore.leaseGet',
      run: async (scene) => {
        const purchases = store(scene, 'ada', 'Purchases');
        await fill(bucket(scene), 'Purchases', 1);
        const lease = await purchases.claim(1);
        assert.equal((await purchases.leaseGet(lease.id)).found, true);
      },
    },
    {
      method: 'RingStore.pushHeap',
      run: async (scene) => {
        await store(scene, 'ada', 'Jobs').pushHeap('job-2', 6, { job: 'test' });
      },
    },
    {
      method: 'RingStore.put',
      run: async (scene) => {
        await store(scene, 'ada', 'Tags').put('second', { tag: 'tea' });
      },
    },
    {
      method: 'RingStore.inc',
      run: async (scene) => {
        await store(scene, 'ada', 'Tags').inc('visits', { count: 2 });
      },
    },
    {
      method: 'RingStore.incAfter',
      run: async (scene) => {
        const added = await store(scene, 'ada', 'Tags').incAfter('visits', { count: 1 });
        assert.notEqual(added.element, undefined);
      },
    },
    {
      method: 'RingClient.showUsers',
      run: async (scene) => {
        // A read, and the drop fence the create below passes: no account this step creates can arrive
        // because a dropped one did, which is what the fence exists for.
        const list = await client(scene).showUsers();
        assert.ok(Array.isArray(list.users), 'showUsers answers a users array');
        scene.dropSeq = list.dropSeq;
      },
    },
    {
      method: 'RingClient.createUser',
      run: async (scene) => {
        if (scene.dropSeq === undefined) throw new Error('the showUsers step did not leave the drop fence');
        const created = await client(scene).createUser(userNameOf(scene), USER_PASSWORD, [{ role: 'reader', db: scene.database }], scene.dropSeq);
        assert.ok(created.revision > 0n, `createUser answered the revision ${created.revision}`);
      },
    },
    {
      method: 'RingClient.grantRole',
      run: async (scene) => {
        const granted = await client(scene).grantRole(userNameOf(scene), { role: 'writer', db: scene.database });
        assert.ok(granted.revision > 0n, `grantRole answered the revision ${granted.revision}`);
      },
    },
    {
      method: 'RingClient.alterUser',
      run: async (scene) => {
        const changed = await client(scene).alterUser(userNameOf(scene), { password: USER_PASSWORD_CHANGED });
        assert.ok(changed.revision > 0n, `alterUser answered the revision ${changed.revision}`);
      },
    },
    {
      method: 'RingClient.describeUser',
      run: async (scene) => {
        const described = await client(scene).describeUser(userNameOf(scene));
        assert.equal(described.user.name, userNameOf(scene));
        assert.ok(described.dropSeq >= 0n);
      },
    },
    {
      method: 'RingClient.revokeRole',
      run: async (scene) => {
        const revoked = await client(scene).revokeRole(userNameOf(scene), { role: 'writer', db: scene.database });
        assert.ok(revoked.revision > 0n, `revokeRole answered the revision ${revoked.revision}`);
      },
    },
    {
      method: 'RingClient.dropUser',
      run: async (scene) => {
        // The step's own account, dropped by the name it created: the ring keeps no account this run made.
        const dropped = await client(scene).dropUser(userNameOf(scene));
        assert.ok(dropped.revision > 0n, `dropUser answered the revision ${dropped.revision}`);
        await assert.rejects(client(scene).describeUser(userNameOf(scene)), (error: unknown) => refusalOf(error)?.code === 'NOT_FOUND');
      },
    },
    {
      method: 'RingStore.pushMany',
      run: async (scene) => {
        const written = await store(scene, 'ada', 'Photos').pushMany([{ photo: 'three' }]);
        assert.equal(written.notApplied, false, `pushMany was applied: ${String(written.reason)}`);
      },
    },
    {
      method: 'RingStore.pushHeapMany',
      run: async (scene) => {
        const written = await store(scene, 'ada', 'Jobs').pushHeapMany([{ entryId: 'job-4', priority: 4, element: { job: 'rest' } }]);
        assert.equal(written.notApplied, false, `pushHeapMany was applied: ${String(written.reason)}`);
      },
    },
    {
      method: 'RingStore.putMany',
      run: async (scene) => {
        const written = await store(scene, 'ada', 'Tags').putMany([{ key: 'store-1', element: { tag: 'water', count: 1 } }]);
        assert.equal(written.notApplied, false, `putMany was applied: ${String(written.reason)}`);
      },
    },
    {
      method: 'RingStore.peekKeyed',
      run: async (scene) => {
        // Photos again: a lifoStore, and the pushMany steps above keep at least one element in it.
        const page = await store(scene, 'ada', 'Photos').peekKeyed(1);
        assert.equal(page.elements.length, 1);
      },
    },
    {
      method: 'RingStore.get',
      run: async (scene) => {
        const scores = store(scene, 'ada', 'Scores');
        await scores.put('kept', { score: 9 });
        assert.equal(documentOf(await scores.get('kept'))['score'], 9);
      },
    },
    {
      method: 'RingStore.list',
      run: async (scene) => {
        const page = await store(scene, 'ada', 'Tags').list({ limit: 5 });
        assert.ok(page.elements.length > 0, 'the page holds the elements the earlier steps wrote');
      },
    },
    {
      method: 'RingStore.listExpanded',
      run: async (scene) => {
        const page = await store(scene, 'ada', 'Totals').listExpanded({ limit: 5 });
        assert.equal(typeof page.more, 'boolean');
      },
    },
    {
      method: 'RingStore.count',
      run: async (scene) => {
        assert.ok(Number(await store(scene, 'ada', 'Tags').count()) > 0);
      },
    },
    {
      method: 'RingStore.sum',
      run: async (scene) => {
        assert.equal(Number(await store(scene, 'ada', 'Totals').sum('count')), 5, 'the two elements the bucket sum step put');
      },
    },
    {
      method: 'RingStore.sumBy',
      run: async (scene) => {
        const page = await store(scene, 'ada', 'Totals').sumBy('count', 'kind');
        assert.ok(page.document.length > 0, 'the sum-by page carries its document');
      },
    },
    {
      method: 'RingStore.countBy',
      run: async (scene) => {
        const page = await store(scene, 'ada', 'Totals').countBy('kind');
        assert.ok(page.document.length > 0, 'the count-by page carries its document');
      },
    },
    {
      method: 'RingStore.describe',
      run: async (scene) => {
        const described = documentOf(await store(scene, 'ada', 'Totals').describe());
        assert.ok(Object.keys(described).length > 0, 'the field keeps at least one aggregate');
      },
    },
    {
      method: 'RingClient.newBatch',
      run: async (scene) => {
        const batch = client(scene).newBatch();
        assert.equal(batch.len(), 0, 'a new batch queues nothing');
      },
    },
    {
      method: 'RingBucket.in',
      run: async (scene) => {
        const batch = client(scene).newBatch();
        const queued = bucket(scene).in(batch);
        await queued.upsert('cleo', { Name: 'Cleo', Age: 30 });
        const sent = await batch.send({ writeDeadlineMs: 5000 });
        assert.equal(sent.outcome, 'ok', `the batch was answered: ${sent.answers.map((answer) => answer.error?.message ?? 'ok').join(', ')}`);
        assert.equal(documentOf(await bucket(scene).get('cleo'))['Name'], 'Cleo', 'the queued upsert was applied');
      },
    },
    {
      method: 'RingBucket.delete',
      run: async (scene) => {
        await bucket(scene).delete('ada');
        assert.equal(foundOf((await bucket(scene).getMany(['ada']))[0]), false, 'the document and its stores are gone');
      },
    },
    {
      method: 'RingClient.close',
      run: async (scene) => {
        scene.second?.close();
        scene.client?.close();
        await assert.rejects(client(scene).describeBucket(scene.database, scene.bucketName), /closed/i, 'a call on a closed client is refused');
      },
    },
  ];
}
