// SPDX-License-Identifier: Apache-2.0
//
// A fake cluster of three ring members for the routing tests, and a client dialled at node-a. Every member
// answers a describe with the bucket's header, a get-many frame with one found document per key (the
// document's _id_ is the hex of the encoded id, so a test can tell which key an answer belongs to), and a
// lone keyed frame with an applied write or a found document. A test hooks a member to answer otherwise.
// Nothing here knows how the client routes: it records what each member was sent.

import { before, after, afterEach } from 'node:test';

import { decodeDocument } from '../../src/codec/index.js';
import { writeCanonical } from '../../src/ring/canonical.js';
import { RingClient, type RingClientOptions } from '../../src/ring/client.js';
import { OPCODE, READ_CLASS } from '../../src/ring/constants.js';
import { decodeRingGetMany, type RingGetManyRequest } from '../../src/ring/get-many.js';
import { decodeRingKeyed, type RingKeyedRequest } from '../../src/ring/keyed.js';
import { RingLogin } from '../../src/ring/login.js';
import { ringSlot } from '../../src/ring/slot.js';
import { encodeStringId } from '../../src/ring/primitives.js';
import { decodeRingTopology, ringOwnerOf } from '../../src/ring/topology.js';
import { makeTrustPolicy } from '../../src/trust.js';
import type { Frame } from '../../src/wire/frame.js';
import { standInDerive } from './fake-scram-node.js';
import type { FakeConnection, FakeServer } from './fake-server.js';
import { startCluster, type Cluster, type ClusterMember } from './ring-cluster.js';
import { describing, USER_FIELDS } from './ring-doc-scene.js';
import { PASSWORD, RING_REPLY } from './ring-server.js';
import { document, stringElement } from './raw-bson.js';
import { makeTlsIdentity, removeTlsIdentity, type TlsIdentity } from './tls-identity.js';
import { bytesToHex } from './vectors.js';
import { decodeBatchRequest } from './batch-request.js';
import { appliedAnswer, batchCountOf, batchReply } from './ring-batch-answers.js';

export const MEMBER_IDS = ['node-a', 'node-b', 'node-c'];

/** A get-many frame as a member received it. */
export interface SeenGetMany {
  member: string;
  request: RingGetManyRequest;
  requestId: Uint8Array;
}

/** A RING_BATCH frame as a member received it: its document ids in frame order. */
export interface SeenBatch {
  member: string;
  ids: string[];
  requestId: Uint8Array;
}

export interface RouteSceneOptions {
  client?: Partial<RingClientOptions>;
  /** Called for each get-many frame before the default answer; returning true means the hook answered, or chose to answer nothing. */
  onGetMany?: (seen: SeenGetMany, frame: Frame, on: FakeConnection) => boolean;
  /** Called for each lone keyed frame before the default answer; returning true means the hook answered. */
  onKeyed?: (member: string, request: RingKeyedRequest, frame: Frame, on: FakeConnection) => boolean;
  /** Called for each RING_BATCH frame before the default answer; returning true means the hook answered. */
  onBatch?: (seen: SeenBatch, frame: Frame, on: FakeConnection) => boolean;
  /** Called for each topology request before the cluster answers; returning true means the hook answered. */
  onTopology?: (member: string, frame: Frame, on: FakeConnection) => boolean;
  /** Members served with a key of their own, which the client does not pin (it pins the one key of the other members). */
  strangers?: string[];
  /** The replication factor of database app; 2 when absent. */
  rf?: number;
}

export interface RouteScene {
  client: RingClient;
  cluster: Cluster;
  identity: TlsIdentity;
  /** The id (as the hex of its encoding) a found document of this scene carries. */
  hexOf(id: string): string;
  /** The get-many frames each member received, in arrival order. */
  getManyAt(member: string): SeenGetMany[];
  /** The lone keyed requests each member received, in arrival order. */
  keyedAt(member: string): { request: RingKeyedRequest; requestId: Uint8Array }[];
  /** The RING_BATCH frames each member received, in arrival order. */
  batchesAt(member: string): SeenBatch[];
  /** The topology requests the whole cluster received. */
  topologyRequests(): number;
  /** Every frame of a member of one opcode. */
  framesAt(member: string, opcode: number): Frame[];
  /** The first `count` ids `<prefix>0`, `<prefix>1`, ... that `database.bucket` places on `member` in this scene's cluster view. */
  keysOwnedBy(member: string, count: number, database?: string, bucket?: string, prefix?: string): string[];
  /** The ids of the members that hold a copy of `id` (the first rf names of its slot), best first. */
  copiesOf(id: string, database?: string, bucket?: string): string[];
  /** Stops a member's listener and drops its connections, as a node that is gone. */
  stop(member: string): Promise<void>;
}

/** The document a found key answers with. */
export function foundDocument(id: string): Uint8Array {
  return document(stringElement('_id_', bytesToHex(encodeStringId(id))));
}

/** The `_id_` a found document of this scene carries, as the hex of the encoded id. */
export function documentId(bytes: Uint8Array): string {
  return (decodeDocument(bytes, 'safe') as { _id_: string })._id_;
}

/** The scene's reply to a get-many: one found answer for each key. */
export function foundAnswers(request: RingGetManyRequest): Uint8Array {
  const answers = request.reads.map((read) => ({ reply: writeCanonical('RingReplyDoc', { found: true, elements: [document(stringElement('_id_', bytesToHex(read.encodedId)))] }) }));
  return writeCanonical('RingReplyDoc', { outcome: 'ok', answers });
}

/** Registers setup and teardown for the test file, and returns the scene builder. */
export function useRouteScenes(): (options?: RouteSceneOptions) => Promise<RouteScene> {
  let identity: TlsIdentity;
  const servers: FakeServer[] = [];
  const clients: RingClient[] = [];
  const extraIdentities: TlsIdentity[] = [];
  before(() => {
    identity = makeTlsIdentity();
  });
  afterEach(() => {
    for (const client of clients.splice(0)) client.close();
  });
  after(async () => {
    for (const server of servers) await server.close();
    removeTlsIdentity(identity);
    for (const extra of extraIdentities) removeTlsIdentity(extra);
  });
  return async (options = {}) => {
    const getMany: SeenGetMany[] = [];
    const keyed: { member: string; request: RingKeyedRequest; requestId: Uint8Array }[] = [];
    const batch: (SeenBatch & { member: string })[] = [];
    const identities: Record<string, TlsIdentity> = {};
    for (const id of options.strangers ?? []) {
      identities[id] = makeTlsIdentity();
      extraIdentities.push(identities[id] as TlsIdentity);
    }
    const describe = describing(USER_FIELDS);
    const cluster: Cluster = await startCluster(identity, servers, MEMBER_IDS, {
      identities,
      ...(options.onTopology === undefined ? {} : { onTopology: (member: ClusterMember, frame: Frame, on: FakeConnection) => (options.onTopology as NonNullable<RouteSceneOptions['onTopology']>)(member.id, frame, on) }),
      onRing: (member: ClusterMember, frame: Frame, on: FakeConnection) => {
        if (frame.opcode === OPCODE.OpRingAdmin) {
          describe(frame, on);
        } else if (frame.opcode === OPCODE.OpRingGetMany) {
          const seen: SeenGetMany = { member: member.id, request: decodeRingGetMany(frame.payload), requestId: frame.requestId };
          getMany.push(seen);
          if (options.onGetMany?.(seen, frame, on) !== true) on.reply(RING_REPLY, frame.requestId, foundAnswers(seen.request));
        } else if (frame.opcode === OPCODE.OpRingKeyed) {
          const request = decodeRingKeyed(frame.payload);
          keyed.push({ member: member.id, request, requestId: frame.requestId });
          if (options.onKeyed?.(member.id, request, frame, on) === true) return;
          const members = request.read === undefined ? { write_outcome: 'applied' } : { found: true, elements: [foundDocument('x')] };
          on.reply(RING_REPLY, frame.requestId, writeCanonical('RingReplyDoc', members));
        } else if (frame.opcode === OPCODE.OpRingBatch) {
          const seen: SeenBatch = { member: member.id, ids: decodeBatchRequest(frame.payload).ops.map((op) => op.id), requestId: frame.requestId };
          batch.push(seen);
          if (options.onBatch?.(seen, frame, on) === true) return;
          const answers = Array.from({ length: batchCountOf(frame.payload) }, appliedAnswer);
          on.reply(RING_REPLY, frame.requestId, batchReply(answers));
        }
      },
    });
    cluster.view.rf = options.rf ?? 2;
    const home = cluster.byId('node-a');
    const client = await RingClient.connect({
      host: '127.0.0.1', port: home.ring.server.port, dialTimeoutMs: 5000, poolSize: 1, backoffRandom: () => 0.01,
      trust: makeTrustPolicy({ fingerprints: [identity.fingerprint], knownServersPath: false }, [], 1),
      login: new RingLogin({ username: home.ring.node.username, password: PASSWORD, deriveSalted: standInDerive }),
      ...options.client,
    });
    clients.push(client);
    const view = decodeRingTopology(cluster.reply()); // the scene places keys from the reply it serves, without asking
    const ownerOf = (database: string, bucket: string, id: string): string => {
      const owner = ringOwnerOf(view, database, ringSlot(database, bucket, encodeStringId(id)));
      return owner?.id ?? '';
    };
    return {
      client, cluster, identity,
      hexOf: (id) => bytesToHex(encodeStringId(id)),
      getManyAt: (member) => getMany.filter((seen) => seen.member === member),
      keyedAt: (member) => keyed.filter((seen) => seen.member === member),
      batchesAt: (member) => batch.filter((seen) => seen.member === member),
      topologyRequests: () => cluster.askedTotal(),
      framesAt: (member, opcode) => cluster.byId(member).frames.filter((frame) => frame.opcode === opcode),
      keysOwnedBy: (member, count, database = 'app', bucket = 'User', prefix = 'k') => {
        const found: string[] = [];
        for (let at = 0; found.length < count && at < 100_000; at += 1) {
          if (ownerOf(database, bucket, `${prefix}${at}`) === member) found.push(`${prefix}${at}`);
        }
        return found;
      },
      copiesOf: (id, database = 'app', bucket = 'User') => view.table.copies(ringSlot(database, bucket, encodeStringId(id)), cluster.view.rf).map((member) => member.id),
      stop: async (member) => {
        const server = cluster.byId(member).ring.server;
        for (const connection of server.connections) connection.destroy();
        await server.close();
      },
    };
  };
}

/** Whether a read of a get-many names the whole document (a get), not a get_fields. */
export const isWholeDocument = (read: { class: number }): boolean => read.class === READ_CLASS.RingClassGet;
