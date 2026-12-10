// SPDX-License-Identifier: Apache-2.0
//
// The cluster and retries: the members the client knows, a bucket's declaration, and what to do when a
// write's outcome is unknown. A write that ends with UnknownOutcomeError may or may not have been applied;
// run it again under the id the error names and the owner answers from its record instead of applying twice.
import { caughtUp } from 'hoarddb';
import { connectFromEnv } from './connect.mjs';

const client = await connectFromEnv();
try {
  const view = await client.topology();
  console.log(`${view.members.length} member(s), epoch ${view.epoch}`);

  await client.createDatabase('example_cluster', { ifNotExists: true });
  await client.createBucket('example_cluster', 'Counter', [{ name: 'Hits', type: 'int' }]);
  const counters = client.bucket('example_cluster', 'Counter');
  console.log((await client.describeBucket('example_cluster', 'Counter')).fields.length, 'fields');

  const requestId = client.nextRequestId(); // keep it: it is the write's name
  await counters.upsert('home', { Hits: 1 }, { requestId, timeoutMs: 5000 });
  await counters.upsert('home', { Hits: 1 }, { requestId }); // the same write again: applied once
  // ---- administration: the calls an operator makes -------------------------------------------

  const databases = await client.showDatabases();
  console.log(`${databases.databases.length} database(s)`);
  const app = await client.describeDatabase('example_cluster');
  console.log(`${app.name}: ${app.buckets.length} bucket(s), ${app.storage}`);
  const buckets = await client.showBuckets('example_cluster');
  console.log(`${buckets.buckets.length} bucket(s)${buckets.more ? ' on this page' : ''}`);

  const node = await client.describeNode();
  console.log(`${node.nodeId} ${node.version}, ${node.serving}, caught up: ${caughtUp(node.catchUp)}`);
  const upgrade = await client.upgradeStatus();
  console.log(`${upgrade.total} member(s) in the upgrade report`);
  const seeding = await client.seedingStatus({ database: 'example_cluster' });
  console.log(`${seeding.rows.length} seeding row(s)`);

  // A buffered database answers a write before its log is on disk; syncDatabase makes what was
  // acknowledged durable, and alterDatabaseDurable turns the mode off.
  await client.createDatabaseBuffered('example_buffered', 1, '');
  console.log(`buffered ${(await client.syncDatabase('example_buffered')).syncedNodes} node(s)`);
  console.log(`${(await client.alterDatabaseDurable('example_buffered')).syncedNodes} node(s) made it durable`);
  await client.createDatabaseWithStorage('example_memory', 1, 'memory');

  // A bucket that expires its documents, and one whose fields are aggregates.
  await client.createBucketExpiring('example_cluster', 'Session', 'Expires', [{ name: 'Expires', type: 'datetime' }]);
  const expiring = await client.alterBucket('example_cluster', 'Session', { add: [{ name: 'Agent', type: 'string' }] });
  console.log(`${expiring.fields.length} fields after the alter`);

  // The user store: a password is derived on this side and never travels, so the server cannot measure it. The
  // shortest one it accepts came with the login.
  console.log(`passwords are at least ${client.passwordMinLength()} characters`);
  const accounts = await client.showUsers();
  await client.createUser('example_reader', 'correct horse battery staple', [{ role: 'reader', db: 'example_cluster' }], accounts.dropSeq);
  const reader = await client.describeUser('example_reader');
  console.log(`${reader.user.name}: ${reader.user.roles.map((grant) => `${grant.role}@${grant.db}`).join(', ')}`);
  await client.grantRole('example_reader', { role: 'writer', db: 'example_cluster' }, reader.user.revision);
  await client.revokeRole('example_reader', { role: 'writer', db: 'example_cluster' });
  await client.alterUser('example_reader', { enabled: false });
  await client.dropUser('example_reader');

  // These change the cluster itself (who is in it, and which node holds what), so they run only when
  // the operator asks for them: HOARDDB_ADMIN_EXAMPLE=destructive node examples/ring/cluster.mjs
  if (process.env.HOARDDB_ADMIN_EXAMPLE === 'destructive') {
    const member = view.members[0];
    if (member !== undefined) {
      const changed = await client.replaceNodeWithKey(member.id, member.dataAddr, '', false);
      console.log(`replace_node committed at ${changed.stateSeq}`);
      const joined = await client.joinWithKey(member.id, member.dataAddr, '', false);
      console.log(`join committed at ${joined.stateSeq}`);
      const joinedPlain = await client.join(member.id, member.dataAddr, false);
      console.log(`join without a key id committed at ${joinedPlain.stateSeq}`);
      console.log(`promote answered ${(await client.promote(member.id)).result}`);
      await client.replaceNode(member.id, member.dataAddr);
      console.log(`leave committed at ${(await client.leave(member.id)).stateSeq}`);
      await client.removeNode(member.id, false);
    }
    await client.alterDatabase('example_cluster', 2);
    // finalize moves the cluster version, cannot be undone, and needs every member to run the new one, so the
    // example asks for the version the upgrade report puts above the one the cluster runs.
    if (upgrade.nextVersion > upgrade.clusterVersion) console.log(`finalize committed at ${(await client.finalize(upgrade.nextVersion)).stateSeq}`);
    const row = seeding.rows[0];
    if (row !== undefined) {
      await client.seedingRetry(row.database, row.slot);
      await client.seedingForget(row.database, row.slot, false);
    }
    await client.dropBucketExpecting('example_cluster', 'Session', 'Session', (await client.describeBucket('example_cluster', 'Session')).id);
  } else {
    await client.dropBucket('example_cluster', 'Session', 'Session');
  }

} finally {
  client.close();
}
