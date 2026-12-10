// SPDX-License-Identifier: Apache-2.0
//
// The admin commands of the ring: the database and bucket declarations a program makes, the listings
// and node descriptions an operator reads, the seeding and membership verbs, and the database durability
// verbs. The bodies are canonical documents from the wire's member tables, held to the frozen rows of
// ring-inputs.json byte for byte. The Go driver's methods (clients/go/ring/admin.go, users.go, node.go)
// are the reference; the seven user commands are in users.ts because their members are written one by
// one and have no document table of their own.

import { WORDS } from './constants.js';
import { checkBucketName, readCanonical, writeCanonical } from './canonical.js';
import { decodeDescribeBucket, type RingBucketInfo } from './describe.js';
import { refuseBytes, refuseRequest } from './refusal.js';

/** One aggregate a store field maintains: `sum`, `sum by` or `count by`. */
export interface RingAggregateDecl {
  kind: string;
  field?: string;
  by?: string;
}

/** One field a bucket declares: a scalar type word (`string`, `int`, ...) or one of the six store types (`fifoStore`, `hashStore`, ...). */
export interface RingFieldDecl {
  name: string;
  type: string;
  /** For a field that holds references to another bucket's documents: the far bucket. */
  of?: string;
  /** For a `fifoStore` or `lifoStore`: the element path of the datetime its elements expire at. */
  expirePath?: string;
  /** The maintained aggregates of a store field, in the order written. */
  aggregates?: readonly RingAggregateDecl[];
}

/** What the server says of a database it created. */
export interface RingDatabaseInfo {
  /** The server's id of the database. */
  id: number | bigint;
  /** The replication factor the database keeps. */
  rf: number;
  /** `disk` or `memory`. */
  storage: string;
  /** `buffered` for a database that answers a write before its log is synced; absent for a durable one. */
  durability?: string;
}

/** What sync_database and alterDatabaseDurable answer: the database and how many members confirmed their log is on disk. */
export interface RingDatabaseSync {
  id: number | bigint;
  syncedNodes: number;
}

/** What alterDatabase answers: the factor now in force, the one before it, and the progress of the copies it asks for. */
export interface RingDatabaseAlter {
  id: number | bigint;
  rf: number;
  wasRf: number;
  copiesReady: number;
  copiesTotal: number;
  /** The members that confirmed their log when the alter made a database durable. */
  syncedNodes: number;
  durability?: string;
}

/** One row of a showDatabases page. */
export interface RingDatabaseSummary {
  name: string;
  id: number | bigint;
  rf: number;
}

/** One page of showDatabases. When `more` is true, pass `cursor` back for the next. */
export interface RingDatabasePage {
  databases: readonly RingDatabaseSummary[];
  more: boolean;
  cursor: Uint8Array;
}

/** One row of a showBuckets page. */
export interface RingBucketSummary {
  name: string;
  id: bigint;
  state: string;
}

/** One page of showBuckets. When `more` is true, pass `cursor` back for the next. */
export interface RingBucketPage {
  buckets: readonly RingBucketSummary[];
  more: boolean;
  cursor: Uint8Array;
}

/** A database and one page of its buckets, as describeDatabase answers. */
export interface RingDatabaseDescription {
  name: string;
  id: number | bigint;
  rf: number;
  storage: string;
  durability?: string;
  memoryBytes?: number | bigint;
  memoryCapBytes?: number | bigint;
  copiesReady: number;
  copiesTotal: number;
  buckets: readonly RingBucketSummary[];
  more: boolean;
  cursor: Uint8Array;
}

/** One page of a listing: `limit` 0 or absent takes the server's default. */
export interface RingPageRequest {
  limit?: number;
  cursor?: Uint8Array;
}

/** What alterBucket changes: fields to add and names to drop, and at most one expiry change. */
export interface RingAlterChange {
  add?: readonly RingFieldDecl[];
  drop?: readonly string[];
  /** The datetime field documents expire at. */
  setExpire?: string;
  /** Remove the bucket's expiry. */
  dropExpire?: boolean;
}

/** What alterDatabase changes: one of a replication factor and a durability word. */
export interface RingDatabaseChange {
  /** The replication factor to raise the database to. */
  rf?: number;
  /** `durable` makes a buffered database durable; `buffered` turns a durable one buffered. */
  durability?: string;
}

/** The answer to the membership verbs: the committed position and the server's one-line account. */
export interface RingMembershipResult {
  epoch: bigint;
  stateSeq: bigint;
  result: string;
}

/** One member of an upgrade report. A member that did not answer has an empty `build` and a reason. */
export interface RingUpgradeRow {
  node: string;
  build: string;
  min: number;
  max: number;
  ready: boolean;
  reason: string;
}

/** What every member of the cluster can run, as upgradeStatus answers. */
export interface RingUpgradeReport {
  clusterVersion: number;
  /** The highest version a member that answered can run when it is above `clusterVersion`, else 0. */
  nextVersion: number;
  /** The lowest version every member can run when every member answered, else 0. */
  commonVersion: number;
  omitted: number;
  ready: number;
  total: number;
  rows: readonly RingUpgradeRow[];
}

/** The catch-up state of the node that answered describeNode. While not caught up, stopping another node can lose writes. */
export interface RingCatchUp {
  pairsBehind: number | bigint;
  held: number | bigint;
  seeding: number | bigint;
  /** The node has looked at its copies since it started; until then the counts say nothing, and 0 is not "caught up". */
  checked: boolean;
}

/** The machine load of a node. */
export interface RingLoad {
  one: number;
  five: number;
  fifteen: number;
}

/** What the server process uses and the limit it is measured against, in bytes. */
export interface RingProcessMemory {
  used: number | bigint;
  limit: number | bigint;
}

/** The machine a node runs on; absent when the server could not read it. */
export interface RingHostDescription {
  cpus: number;
  hostCpus?: number;
  load?: RingLoad;
  memUsed?: number | bigint;
  memTotal?: number | bigint;
  memSource?: string;
  process?: RingProcessMemory;
}

/** The node that answered describeNode. */
export interface RingNodeDescription {
  nodeId: string;
  version: string;
  uptimeMs: number | bigint;
  memberState: string;
  members: number;
  voters: number;
  epoch: number | bigint;
  leader: string;
  defaultRf: number;
  /** `ok`, `no_quorum` or `lease_lapsed`. */
  serving: string;
  stateRange?: string;
  refusedPeers?: readonly string[];
  keyId?: string;
  clusterIdentity?: string;
  clusterVersion?: number;
  passwordKey?: string;
  /** Undefined when the server did not send one; undefined is "the server did not say", never "caught up". */
  catchUp?: RingCatchUp;
  host?: RingHostDescription;
}

/**
 * Whether the node that answered describeNode has looked at its copies since it started and has nothing
 * behind, held or still being copied. Three zeros without a checked pass are not caught up.
 */
export function caughtUp(catchUp: RingCatchUp | undefined): boolean {
  const zero = (count: number | bigint): boolean => (typeof count === 'bigint' ? count === 0n : count === 0);
  return catchUp !== undefined && catchUp.checked && zero(catchUp.pairsBehind) && zero(catchUp.held) && zero(catchUp.seeding);
}

/** One slot of one database in the seeding view of the node the client is on. */
export interface RingSeedingRow {
  database: string;
  /** 0 to 8191. */
  slot: number;
  /** `placing`, `seeding`, `stalled`, `ready`, `retired` or `retiring`. */
  state: string;
  source: string;
  bytesDone: number | bigint;
  bytesKnown: number | bigint;
  entries: number | bigint;
  idleMs: number | bigint;
  refusal: string;
}

/** A narrowing of the seeding view: `database` alone keeps one database's rows, with `slot` one slot's. */
export interface RingSeedingQuery {
  database?: string;
  slot?: number;
  limit?: number;
  cursor?: Uint8Array;
}

/** One page of seedingStatus, ordered by database then slot. */
export interface RingSeedingPage {
  rows: readonly RingSeedingRow[];
  more: boolean;
  cursor: Uint8Array;
}

const COMMAND = WORDS.admin_command;
const SEEDING_STATES: readonly string[] = ['placing', 'seeding', 'stalled', 'ready', 'retired', 'retiring'];

/** The RING_ADMIN body of a create_database command. `rf` 0 or absent leaves the factor to the server. */
export function encodeCreateDatabase(name: string, rf?: number, storage?: string, durability?: string): Uint8Array {
  if (name === '') throw refuseRequest('a database name is empty. Name it, for example "app"');
  if (rf !== undefined && (!Number.isInteger(rf) || rf < 0)) throw refuseRequest(`the replication factor is ${rf}. Use a whole number from 1 up, or leave it out`);
  if (storage !== undefined && storage !== '' && storage !== 'disk' && storage !== 'memory') {
    throw refuseRequest(`storage is ${JSON.stringify(storage)}. Use "disk" or "memory", or leave it out for disk`);
  }
  if (durability !== undefined && durability !== '' && durability !== 'durable' && durability !== 'buffered') {
    throw refuseRequest(`durability is ${JSON.stringify(durability)}. Use "buffered" for a database that answers before its log is synced, or leave it out for durable`);
  }
  return writeCanonical('adminCreateDatabaseDoc', {
    cmd: COMMAND.AdminCreateDatabase,
    name,
    ...(rf === undefined || rf === 0 ? {} : { rf }),
    ...(storage === undefined || storage === '' ? {} : { storage }),
    ...(durability === undefined || durability === '' ? {} : { durability }),
  });
}

/** Reads the reply to create_database. */
export function decodeDatabaseReply(payload: Uint8Array): RingDatabaseInfo {
  const read = readCanonical('adminDatabaseReplyDoc', payload, 'reply');
  if (read['cmd'] !== COMMAND.AdminCreateDatabase) {
    throw refuseBytes(`asked ${COMMAND.AdminCreateDatabase} and the server answered ${String(read['cmd'])}. Check that the server is a hoarddb server of this version`);
  }
  return {
    id: read['database_id'] as bigint | number,
    rf: read['rf'] as number,
    storage: read['storage'] as string,
    ...(read['durability'] === undefined ? {} : { durability: read['durability'] as string }),
  };
}

function memberOf(field: RingFieldDecl): Record<string, unknown> {
  return { name: field.name, type: field.type, ...(field.of === undefined || field.of === '' ? {} : { of: field.of }) };
}

function aggregatesOf(fields: readonly RingFieldDecl[]): Record<string, unknown>[] {
  const aggregates: Record<string, unknown>[] = [];
  for (const field of fields) {
    for (const aggregate of field.aggregates ?? []) {
      aggregates.push({
        store: field.name,
        kind: aggregate.kind,
        ...(aggregate.field === undefined || aggregate.field === '' ? {} : { field: aggregate.field }),
        ...(aggregate.by === undefined || aggregate.by === '' ? {} : { by: aggregate.by }),
      });
    }
  }
  return aggregates;
}

/** The RING_ADMIN body of a create_bucket command, expiry and aggregates included. */
export function encodeCreateBucket(database: string, name: string, fields: readonly RingFieldDecl[], expireField = ''): Uint8Array {
  checkBucketName(database, name);
  const aggregates = aggregatesOf(fields);
  const paths = fields
    .filter((field) => field.expirePath !== undefined && field.expirePath !== '')
    .map((field) => ({ field: field.name, path: field.expirePath as string }))
    .sort((left, right) => (left.field < right.field ? -1 : left.field > right.field ? 1 : 0));
  return writeCanonical('adminCreateBucketDoc', {
    cmd: COMMAND.AdminCreateBucket,
    database,
    name,
    fields: fields.map(memberOf),
    ...(aggregates.length === 0 ? {} : { aggregates }),
    ...(expireField === '' ? {} : { expire_field: expireField }),
    ...(paths.length === 0 ? {} : { expire_paths: paths }),
  });
}

/** The RING_ADMIN body of an alter_bucket command. */
export function encodeAlterBucket(database: string, name: string, change: RingAlterChange): Uint8Array {
  checkBucketName(database, name);
  const add = change.add ?? [];
  const drop = change.drop ?? [];
  const setExpire = change.setExpire ?? '';
  const dropExpire = change.dropExpire === true;
  if (setExpire !== '' && dropExpire) {
    throw refuseRequest('an alter sets a new expiry or drops the one in force, not both. Send setExpire or dropExpire');
  }
  if (add.length === 0 && drop.length === 0 && setExpire === '' && !dropExpire) {
    throw refuseRequest('an alter with nothing in it changes nothing. Send a field to add, a field name to drop, setExpire or dropExpire');
  }
  return writeCanonical('adminAlterDoc', {
    cmd: COMMAND.AdminAlterBucket,
    database,
    bucket: name,
    add: add.map(memberOf),
    drop: [...drop],
    ...(setExpire === '' ? {} : { expire_field: setExpire }),
    ...(dropExpire ? { drop_expire: true } : {}),
  });
}

/** The RING_ADMIN body of a drop_bucket command; `confirm` is the name again, typed by the caller. */
export function encodeDropBucket(database: string, name: string, confirm: string, expect?: number | bigint): Uint8Array {
  checkBucketName(database, name);
  if (confirm === '') throw refuseRequest(`the confirm name is empty. Pass the bucket name again, so a drop reads its target from one place: confirm: ${JSON.stringify(name)}`);
  if (confirm !== name) throw refuseRequest(`the confirm name is ${JSON.stringify(confirm)} and the bucket is ${JSON.stringify(name)}. Pass the same name twice`);
  const id = expect === undefined ? 0n : BigInt(expect);
  if (id < 0n || id > 0xffffffffffffffffn) throw refuseRequest(`the expected bucket id is ${String(expect)} and an id is 0 to 2^64-1. Pass the id a describe or a create answered`);
  return writeCanonical('adminDropDoc', {
    cmd: COMMAND.AdminDropBucket,
    database,
    bucket: name,
    confirm,
    ...(id === 0n ? {} : { expect_bucket_id: id.toString(16).padStart(16, '0') }),
  });
}

function cursorOf(page: RingPageRequest | undefined): Uint8Array | undefined {
  const cursor = page?.cursor;
  return cursor === undefined || cursor.length === 0 ? undefined : cursor;
}

/** The RING_ADMIN body of a show_buckets command. */
export function encodeShowBuckets(database: string, page?: RingPageRequest): Uint8Array {
  return writeCanonical('adminShowDoc', {
    cmd: COMMAND.AdminShowBuckets,
    database,
    ...(page?.limit === undefined || page.limit === 0 ? {} : { limit: page.limit }),
    ...(cursorOf(page) === undefined ? {} : { cursor: cursorOf(page) as Uint8Array }),
  });
}

/** The RING_ADMIN body of a show_databases command. */
export function encodeShowDatabases(page?: RingPageRequest): Uint8Array {
  return writeCanonical('adminShowDatabasesDoc', {
    cmd: COMMAND.AdminShowDatabases,
    ...(page?.limit === undefined || page.limit === 0 ? {} : { limit: page.limit }),
    ...(cursorOf(page) === undefined ? {} : { cursor: cursorOf(page) as Uint8Array }),
  });
}

/** The RING_ADMIN body of a describe_database command. */
export function encodeDescribeDatabase(database: string, page?: RingPageRequest): Uint8Array {
  return writeCanonical('adminShowDoc', {
    cmd: COMMAND.AdminDescribeDatabase,
    database,
    ...(page?.limit === undefined || page.limit === 0 ? {} : { limit: page.limit }),
    ...(cursorOf(page) === undefined ? {} : { cursor: cursorOf(page) as Uint8Array }),
  });
}

/** The RING_ADMIN body of a command that carries only cmd: describe_node and upgrade_status. */
export function encodeDescribeNode(command: string = COMMAND.AdminDescribeNode): Uint8Array {
  return writeCanonical('adminNodeRequestDoc', { cmd: command });
}

/** The RING_ADMIN body of an alter_database command. */
export function encodeAlterDatabase(database: string, change: RingDatabaseChange): Uint8Array {
  const rf = change.rf;
  const durability = change.durability ?? '';
  if (rf !== undefined && durability !== '') {
    throw refuseRequest('an alter changes the replication factor or the durability, not both. Send rf or durability, and run the second alter after the first');
  }
  if (rf === undefined && durability === '') {
    throw refuseRequest('an alter with nothing in it changes nothing. Send rf, the factor to raise the database to, or durability: "durable"');
  }
  if (rf !== undefined && (!Number.isInteger(rf) || rf < 1)) throw refuseRequest(`the replication factor is ${rf} and a factor is 1 or more. Send the factor to raise the database to`);
  if (durability !== '' && durability !== 'durable' && durability !== 'buffered') {
    throw refuseRequest(`durability is ${JSON.stringify(durability)}. Send "durable" to make a buffered database durable, or "buffered" to make a durable one buffered`);
  }
  return writeCanonical('adminAlterDatabaseDoc', {
    cmd: COMMAND.AdminAlterDatabase,
    database,
    ...(rf === undefined ? {} : { rf }),
    ...(durability === '' ? {} : { durability }),
  });
}

/** The RING_ADMIN body of a sync_database command. */
export function encodeSyncDatabase(database: string): Uint8Array {
  return writeCanonical('adminSyncDatabaseDoc', { cmd: COMMAND.AdminSyncDatabase, database });
}

function seedingSlot(slot: number): number {
  if (!Number.isInteger(slot) || slot < 0 || slot > 8191) {
    throw refuseRequest(`slot ${slot} is outside 0 to 8191. Send a slot 'status seeding' lists`);
  }
  return slot;
}

/** The RING_ADMIN body of a seeding_status command. */
export function encodeSeedingStatus(query: RingSeedingQuery): Uint8Array {
  const slot = query.slot === undefined ? undefined : seedingSlot(query.slot);
  const cursor = query.cursor;
  return writeCanonical('adminSeedingStatusDoc', {
    cmd: COMMAND.AdminSeedingStatus,
    ...(query.database === undefined || query.database === '' ? {} : { database: query.database }),
    ...(slot === undefined ? {} : { slot }),
    ...(query.limit === undefined || query.limit === 0 ? {} : { limit: query.limit }),
    ...(cursor === undefined || cursor.length === 0 ? {} : { cursor }),
  });
}

/** The RING_ADMIN body of a seeding_retry or seeding_forget command. */
export function encodeSeedingAction(command: string, database: string, slot: number, anyway = false): Uint8Array {
  if (command !== COMMAND.AdminSeedingRetry && command !== COMMAND.AdminSeedingForget) {
    throw refuseRequest(`${command} is not a seeding action. Send seeding_retry or seeding_forget`);
  }
  return writeCanonical('adminSeedingActionDoc', {
    cmd: command,
    database,
    slot: seedingSlot(slot),
    ...(anyway ? { anyway: true } : {}),
  });
}

/** The members a membership verb takes. */
export interface RingMembershipRequest {
  nodeId: string;
  dataAddr?: string;
  witness?: boolean;
  acceptLoss?: boolean;
  keyId?: string;
}

const MEMBERSHIP_DOCUMENT: Readonly<Record<string, string>> = {
  join: 'adminMemberJoinDoc',
  promote: 'adminMemberNodeDoc',
  leave: 'adminMemberNodeDoc',
  remove_node: 'adminMemberRemoveDoc',
  replace_node: 'adminMemberReplaceDoc',
};

/** The longest node id or data address the wire carries, in bytes. */
const MAX_MEMBER_TEXT = 256;
/** The two membership verbs that name the address the node serves the cluster on. */
const TAKES_ADDRESS: readonly string[] = ['join', 'replace_node'];

/** Refuses a node id or a data address that is not 1 to 256 bytes of printable UTF-8, as the wire does. */
function checkMemberText(command: string, member: string, text: string): void {
  const length = Buffer.byteLength(text);
  if (length === 0 || length > MAX_MEMBER_TEXT) {
    const fix = member === 'data_addr'
      ? 'Send host:port, the address the node serves the cluster on, for example node-b.example:4433'
      : "Send the node id that 'nodes' lists";
    throw refuseRequest(`${command}: ${member} is ${length} bytes and it is 1 to ${MAX_MEMBER_TEXT}. ${fix}`);
  }
  const control = /\p{Cc}/u.exec(text);
  if (control !== null) throw refuseRequest(`${command}: ${member} has a control character, which none may hold. Send printable characters`);
}

/** Refuses a data address that is not host:port with a host and a port from 1 to 65535, as the wire does. */
function checkMemberAddress(command: string, address: string): void {
  checkMemberText(command, 'data_addr', address);
  const split = /^\[([^\]]*)\]:(\d+)$/.exec(address) ?? /^([^:[\]]*):(\d+)$/.exec(address);
  if (split === null) {
    throw refuseRequest(`${command}: data_addr ${JSON.stringify(address)} is not host:port. Send the address the node serves the cluster on, for example node-b.example:4433`);
  }
  if ((split[1] as string) === '') throw refuseRequest(`${command}: data_addr ${JSON.stringify(address)} has no host. Send host:port, for example node-b.example:4433`);
  const port = Number(split[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw refuseRequest(`${command}: data_addr ${JSON.stringify(address)} has a port outside 1 to 65535. Send host:port, for example node-b.example:4433`);
  }
}

/** The RING_ADMIN body of one of the five membership commands. */
export function encodeMembership(command: string, members: RingMembershipRequest): Uint8Array {
  const document = MEMBERSHIP_DOCUMENT[command];
  if (document === undefined) throw refuseRequest(`${command} is not a membership command. Send join, promote, leave, remove_node or replace_node`);
  if (command !== 'join' && members.witness === true) {
    throw refuseRequest(`${command} takes no witness, which only join takes. Remove witness; a node is made a witness when it joins`);
  }
  if (command !== 'remove_node' && command !== 'replace_node' && members.acceptLoss === true) {
    throw refuseRequest(`${command} takes no acceptLoss, which only remove_node and replace_node take. Remove acceptLoss`);
  }
  if (command !== 'join' && command !== 'replace_node' && members.keyId !== undefined && members.keyId !== '') {
    throw refuseRequest(`${command} takes no keyId, which only join and replace_node take. Remove keyId`);
  }
  checkMemberText(command, 'node_id', members.nodeId);
  if (TAKES_ADDRESS.includes(command)) {
    checkMemberAddress(command, members.dataAddr ?? '');
  } else if (members.dataAddr !== undefined && members.dataAddr !== '') {
    throw refuseRequest(`${command} takes only node_id and cmd, and this request also sets dataAddr. Remove dataAddr`);
  }
  return writeCanonical(document, {
    cmd: command,
    node_id: members.nodeId,
    ...(members.dataAddr === undefined ? {} : { data_addr: members.dataAddr }),
    ...(members.witness === true ? { witness: true } : {}),
    ...(members.acceptLoss === true ? { accept_loss: true } : {}),
    ...(members.keyId === undefined || members.keyId === '' ? {} : { key_id: members.keyId }),
  });
}

/** The RING_ADMIN body of finalize: the cluster version every member must be able to run, 1 to 255. */
export function encodeFinalize(to: number): Uint8Array {
  if (!Number.isInteger(to) || to < 1 || to > 255) {
    throw refuseRequest(`a cluster version is 1 to 255 and finalize was asked for ${to}. Send the version 'status upgrade' says every member can run`);
  }
  return writeCanonical('adminFinalizeDoc', { cmd: COMMAND.AdminFinalize, to });
}

function bucketIdOf(text: string): bigint {
  if (!/^[0-9a-f]{16}$/.test(text)) throw refuseBytes(`bucket_id ${JSON.stringify(text)} is not 16 lowercase hex digits, for example 1f4a2c9b7de30015`);
  return BigInt(`0x${text}`);
}

function expectCommand(read: Record<string, unknown>, command: string): void {
  if (read['cmd'] !== command) {
    throw refuseBytes(`asked ${command} and the server answered ${String(read['cmd'])}. Check that the server is a hoarddb server of this version`);
  }
}

/** Reads the reply to drop_bucket: the id it dropped and the state it entered. */
export function decodeDropReply(payload: Uint8Array): { id: bigint; state: string } {
  const read = readCanonical('adminDropReplyDoc', payload, 'reply');
  expectCommand(read, COMMAND.AdminDropBucket);
  const state = read['state'] as string;
  if (state !== 'dropping') throw refuseBytes(`a drop_bucket reply says the bucket is dropping, and the server said ${JSON.stringify(state)}`);
  return { id: bucketIdOf(read['bucket_id'] as string), state };
}

/** Reads the reply to alter_database. */
export function decodeAlterDatabaseReply(payload: Uint8Array): RingDatabaseAlter {
  const read = readCanonical('adminAlterDatabaseReplyDoc', payload, 'reply');
  expectCommand(read, COMMAND.AdminAlterDatabase);
  const durability = read['durability'] as string | undefined;
  const syncedNodes = (read['synced_nodes'] as number | undefined) ?? 0;
  if ((durability === undefined) !== (syncedNodes === 0)) {
    throw refuseBytes('an alter_database reply carries durability and synced_nodes together for an alter that made a database durable, and neither otherwise');
  }
  return {
    id: read['database_id'] as number | bigint,
    rf: read['rf'] as number,
    wasRf: read['was_rf'] as number,
    copiesReady: read['copies_ready'] as number,
    copiesTotal: read['copies_total'] as number,
    ...(durability === undefined ? {} : { durability }),
    syncedNodes,
  };
}

/** Reads the reply to sync_database. */
export function decodeSyncDatabaseReply(payload: Uint8Array): RingDatabaseSync {
  const read = readCanonical('adminSyncDatabaseReplyDoc', payload, 'reply');
  expectCommand(read, COMMAND.AdminSyncDatabase);
  return { id: read['database_id'] as number | bigint, syncedNodes: read['synced_nodes'] as number };
}

function listedBuckets(rows: readonly unknown[]): RingBucketSummary[] {
  return (rows as Record<string, unknown>[]).map((row) => ({ name: row['name'] as string, id: bucketIdOf(row['bucket_id'] as string), state: row['state'] as string }));
}

function pageOf(read: Record<string, unknown>): { more: boolean; cursor: Uint8Array } {
  return { more: read['more'] === true, cursor: (read['cursor'] as Uint8Array | undefined) ?? new Uint8Array(0) };
}

/** Reads one page of show_buckets. */
export function decodeBucketPage(payload: Uint8Array): RingBucketPage {
  const read = readCanonical('adminListReplyDoc', payload, 'reply');
  expectCommand(read, COMMAND.AdminShowBuckets);
  return { buckets: listedBuckets((read['buckets'] ?? []) as unknown[]), ...pageOf(read) };
}

/** Reads one page of show_databases. */
export function decodeDatabasePage(payload: Uint8Array): RingDatabasePage {
  const read = readCanonical('adminDatabasesReplyDoc', payload, 'reply');
  expectCommand(read, COMMAND.AdminShowDatabases);
  const databases = ((read['databases'] ?? []) as Record<string, unknown>[]).map((row) => ({
    name: row['name'] as string,
    id: row['database_id'] as number | bigint,
    rf: row['rf'] as number,
  }));
  return { databases, ...pageOf(read) };
}

/** Reads the reply to describe_database: the database and one page of its buckets. */
export function decodeDatabaseDescription(payload: Uint8Array): RingDatabaseDescription {
  const read = readCanonical('adminDescribeDatabaseReplyDoc', payload, 'reply');
  expectCommand(read, COMMAND.AdminDescribeDatabase);
  const description: RingDatabaseDescription = {
    name: read['name'] as string,
    id: read['database_id'] as number | bigint,
    rf: read['rf'] as number,
    storage: read['storage'] as string,
    ...(read['durability'] === undefined ? {} : { durability: read['durability'] as string }),
    ...(read['memory_bytes'] === undefined ? {} : { memoryBytes: read['memory_bytes'] as number | bigint }),
    ...(read['memory_cap_bytes'] === undefined ? {} : { memoryCapBytes: read['memory_cap_bytes'] as number | bigint }),
    copiesReady: (read['copies_ready'] as number | undefined) ?? 0,
    copiesTotal: (read['copies_total'] as number | undefined) ?? 0,
    buckets: listedBuckets((read['buckets'] ?? []) as unknown[]),
    ...pageOf(read),
  };
  return description;
}

/** Reads the reply to describe_node. */
export function decodeNodeReply(payload: Uint8Array): RingNodeDescription {
  const read = readCanonical('adminNodeReplyDoc', payload, 'reply');
  expectCommand(read, COMMAND.AdminDescribeNode);
  const node: RingNodeDescription = {
    nodeId: read['node_id'] as string,
    version: read['version'] as string,
    uptimeMs: read['uptime_ms'] as number | bigint,
    memberState: read['member_state'] as string,
    members: read['members'] as number,
    voters: read['voters'] as number,
    epoch: read['epoch'] as number | bigint,
    leader: read['leader'] as string,
    defaultRf: read['default_rf'] as number,
    serving: read['serving'] as string,
  };
  if (read['state_range'] !== undefined) node.stateRange = read['state_range'] as string;
  if (read['refused_peers'] !== undefined) node.refusedPeers = read['refused_peers'] as string[];
  if (read['key_id'] !== undefined) node.keyId = read['key_id'] as string;
  if (read['cluster_identity'] !== undefined) node.clusterIdentity = read['cluster_identity'] as string;
  if (read['cluster_version'] !== undefined) node.clusterVersion = read['cluster_version'] as number;
  if (read['password_key'] !== undefined) node.passwordKey = read['password_key'] as string;
  if (read['catch_up'] !== undefined) node.catchUp = decodeCatchUp(read['catch_up'] as Uint8Array);
  if (read['host'] !== undefined) node.host = decodeHost(read['host'] as Uint8Array);
  return node;
}

function decodeCatchUp(bytes: Uint8Array): RingCatchUp {
  const read = readCanonical('adminCatchUpDoc', bytes, 'reply');
  return {
    pairsBehind: read['pairs_behind'] as number | bigint,
    held: read['held'] as number | bigint,
    seeding: read['seeding'] as number | bigint,
    checked: read['checked'] as boolean,
  };
}

function decodeHost(bytes: Uint8Array): RingHostDescription {
  const read = readCanonical('adminHostDoc', bytes, 'reply');
  const host: RingHostDescription = { cpus: read['cpus'] as number };
  if (read['host_cpus'] !== undefined) host.hostCpus = read['host_cpus'] as number;
  if (read['load_1'] !== undefined) host.load = { one: read['load_1'] as number, five: read['load_5'] as number, fifteen: read['load_15'] as number };
  if (read['mem_used'] !== undefined) host.memUsed = read['mem_used'] as number | bigint;
  if (read['mem_total'] !== undefined) host.memTotal = read['mem_total'] as number | bigint;
  if (read['mem_source'] !== undefined) host.memSource = read['mem_source'] as string;
  if (read['process_used'] !== undefined) host.process = { used: read['process_used'] as number | bigint, limit: read['process_limit'] as number | bigint };
  return host;
}

/** Reads one page of seeding_status. */
export function decodeSeedingPage(payload: Uint8Array): RingSeedingPage {
  const read = readCanonical('adminSeedingStatusReplyDoc', payload, 'reply');
  expectCommand(read, COMMAND.AdminSeedingStatus);
  const rows = ((read['rows'] ?? []) as Record<string, unknown>[]).map((row) => {
    const state = row['state'] as string;
    if (!SEEDING_STATES.includes(state)) throw refuseBytes(`a seeding row has state ${JSON.stringify(state)}, and a state is ${SEEDING_STATES.join(', ')}`);
    return {
      database: row['database'] as string,
      slot: row['slot'] as number,
      state,
      source: row['source'] as string,
      bytesDone: row['bytes_done'] as number | bigint,
      bytesKnown: row['bytes_known'] as number | bigint,
      entries: row['entries'] as number | bigint,
      idleMs: row['idle_ms'] as number | bigint,
      refusal: row['refusal'] as string,
    };
  });
  return { rows, ...pageOf(read) };
}

/** Reads the reply to seeding_retry or seeding_forget: the database and slot it acted on. */
export function decodeSeedingActionReply(payload: Uint8Array): { database: string; slot: number } {
  const read = readCanonical('adminSeedingActionReplyDoc', payload, 'reply');
  const command = read['cmd'];
  if (command !== COMMAND.AdminSeedingRetry && command !== COMMAND.AdminSeedingForget) {
    throw refuseBytes(`asked a seeding action and the server answered ${String(command)}. Check that the server is a hoarddb server of this version`);
  }
  return { database: read['database'] as string, slot: read['slot'] as number };
}

/** Reads the reply to one of the five membership commands. */
export function decodeMembershipReply(payload: Uint8Array): RingMembershipResult {
  const members = memberNames(payload);
  const expected = ['cmd', 'epoch', 'state_seq', 'result'];
  if (members.length !== expected.length || members.some((name, at) => name !== expected[at])) {
    throw refuseBytes(`a membership reply is ${expected.join(', ')}, and nothing else${members.length === expected.length ? '' : `. It held ${members.join(', ')}`}`);
  }
  const read = readCanonical('adminMemberReplyDoc', payload, 'reply');
  const command = read['cmd'];
  if (!['join', 'promote', 'leave', 'remove_node', 'replace_node', 'finalize'].includes(command as string)) {
    throw refuseBytes(`asked a membership command and the server answered ${String(command)}. Check that the server is a hoarddb server of this version`);
  }
  const epoch = BigInt(read['epoch'] as number | bigint);
  const stateSeq = BigInt(read['state_seq'] as number | bigint);
  if (epoch < 0n || stateSeq < 0n) throw refuseBytes('a membership reply has epoch and state_seq of 0 or more');
  return { epoch, stateSeq, result: read['result'] as string };
}

/** The top-level member names of a reply, in the order the bytes carry them. */
function memberNames(payload: Uint8Array): string[] {
  const names: string[] = [];
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let at = 4;
  while (at < payload.length - 1) {
    const type = payload[at] as number;
    at += 1;
    let end = at;
    while (end < payload.length && payload[end] !== 0) end += 1;
    if (end >= payload.length) throw refuseBytes('a reply has a member name with no end');
    names.push(new TextDecoder().decode(payload.subarray(at, end)));
    at = end + 1;
    at += elementWidth(type, view, at);
  }
  return names;
}

function elementWidth(type: number, view: DataView, at: number): number {
  switch (type) {
    case 0x01:
    case 0x09:
    case 0x11:
    case 0x12:
      return 8;
    case 0x02:
    case 0x0d:
    case 0x0e:
      return 4 + Math.max(0, view.getInt32(at, true));
    case 0x03:
    case 0x04:
      return Math.max(5, view.getInt32(at, true));
    case 0x05:
      return 5 + Math.max(0, view.getInt32(at, true));
    case 0x06:
    case 0x0a:
    case 0x7f:
    case 0xff:
      return 0;
    case 0x07:
      return 12;
    case 0x08:
      return 1;
    case 0x10:
      return 4;
    case 0x13:
      return 16;
    default:
      throw refuseBytes(`a reply has BSON type 0x${type.toString(16).padStart(2, '0')}, which this reader cannot step over`);
  }
}

/** Reads the reply to upgrade_status. */
export function decodeUpgradeReply(payload: Uint8Array): RingUpgradeReport {
  const read = readCanonical('adminUpgradeReplyDoc', payload, 'reply');
  expectCommand(read, COMMAND.AdminUpgradeStatus);
  const clusterVersion = read['cluster_version'] as number;
  const nextVersion = (read['next_version'] as number | undefined) ?? 0;
  const commonVersion = (read['common_version'] as number | undefined) ?? 0;
  if (nextVersion !== 0 && nextVersion <= clusterVersion) {
    throw refuseBytes(`an upgrade_status reply leaves next_version out unless it is above cluster_version: this one is ${nextVersion} against ${clusterVersion}`);
  }
  const rows = ((read['members'] ?? []) as Record<string, unknown>[]).map((row) => ({
    node: row['node_id'] as string,
    build: row['build'] as string,
    min: row['min'] as number,
    max: row['max'] as number,
    ready: row['ready'] as boolean,
    reason: row['reason'] as string,
  }));
  return { clusterVersion, nextVersion, commonVersion, omitted: read['omitted'] as number, ready: read['ready'] as number, total: read['total'] as number, rows };
}

/** The reply to create_bucket, alter_bucket and describe_bucket, read with the command the caller sent. */
export function decodeBucketInfo(payload: Uint8Array, database: string, name: string, command: string): RingBucketInfo {
  return decodeDescribeBucket(payload, database, name, command);
}
