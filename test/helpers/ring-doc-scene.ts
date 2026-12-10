// SPDX-License-Identifier: Apache-2.0
//
// A fake ring node and a client for the document and store tests: one bucket, `app.User`, whose header the
// node answers on describe, and keyed frames answered from a script. The frames the node saw are kept so a
// test can read the request a method sent, or the bytes of its body after the 20-byte prologue.

import { before, after } from 'node:test';
import assert from 'node:assert/strict';

import { writeCanonical } from '../../src/ring/canonical.js';
import { CODES, OPCODE } from '../../src/ring/constants.js';
import { RingClient, type RingClientOptions } from '../../src/ring/client.js';
import { RingBucket } from '../../src/ring/bucket.js';
import { decodeRingKeyed, type RingKeyedRequest } from '../../src/ring/keyed.js';
import { RingLogin } from '../../src/ring/login.js';
import { makeTrustPolicy } from '../../src/trust.js';
import type { Frame } from '../../src/wire/frame.js';
import { Op } from '../../src/wire/opcodes.js';
import { standInDerive } from './fake-scram-node.js';
import type { FakeConnection, FakeServer } from './fake-server.js';
import { PASSWORD, RING_REPLY, startRingServer } from './ring-server.js';
import { document, element, int32, stringElement } from './raw-bson.js';
import { makeTlsIdentity, removeTlsIdentity, type TlsIdentity } from './tls-identity.js';

const ADMIN = 221;
const KEYED = 220;
const BATCH = OPCODE.OpRingBatch;
const TOPOLOGY = OPCODE.OpRingTopology;
const PROLOGUE_BYTES = 20;

export type Answer = (frame: Frame, on: FakeConnection) => void;
export interface FieldSpec {
  id: number;
  name: string;
  type: string;
}

/** The fields most tests use: two scalars and the stores a bucket of an entity carries. */
export const USER_FIELDS: FieldSpec[] = [
  { id: 1, name: '_id_', type: 'any' },
  { id: 2, name: 'Name', type: 'string' },
  { id: 3, name: 'Age', type: 'int' },
  { id: 4, name: 'Friends', type: 'hashStore' },
  { id: 5, name: 'Purchases', type: 'fifoStore' },
  { id: 6, name: 'Jobs', type: 'heapStore' },
  { id: 7, name: 'Recipes', type: 'btreeStore' },
];

const codeOf = (name: string): number => (CODES.find((code) => code.name === name) as { value: number }).value;

/** The node answers a describe with this header. */
export const describing = (fields: FieldSpec[], id = '1f4a2c9b7de30015'): Answer => (frame, on) =>
  on.reply(RING_REPLY, frame.requestId, writeCanonical('adminBucketReplyDoc', { cmd: 'describe_bucket', bucket_id: id, state: 'active', decl_version: 1, schema_version_seen: 1, fields }));

/** The node answers a keyed frame with a RING_REPLY of these members. */
export const answering = (members: Record<string, unknown> = { write_outcome: 'applied' }): Answer => (frame, on) => on.reply(RING_REPLY, frame.requestId, writeCanonical('RingReplyDoc', members));

/** The node refuses a keyed frame with this code. */
export const refusing = (code: string, message: string): Answer => (frame, on) =>
  on.reply(Op.ERROR, frame.requestId, document(element(0x10, 'code', int32(codeOf(code))), stringElement('message', message)));

export interface DocScene {
  client: RingClient;
  bucket: RingBucket;
  /** Every ring frame the node saw. */
  frames: Frame[];
  /** The keyed requests among them, decoded. */
  keyed: () => RingKeyedRequest[];
  /** The body of each keyed frame after its 20-byte prologue, as the vectors write it. */
  bodies: () => Uint8Array[];
  /** The RING_BATCH frames the node saw. */
  batchFrames: () => Frame[];
  /** The body of each batch frame after its 20-byte prologue. */
  batchBodies: () => Uint8Array[];
  /** How many describe frames the node saw. */
  describes: () => number;
}

export interface DocSceneOptions {
  fields?: FieldSpec[];
  bucketId?: string;
  /** What the node says to each keyed frame, in order. */
  keyed?: Answer[];
  /** What the node says to each RING_BATCH frame, in order. */
  batch?: Answer[];
  /** What the node says to each describe after the first, in order. */
  admin?: Answer[];
  client?: Partial<RingClientOptions>;
}

/** Registers the server's setup and teardown for the test file that calls it, and returns the scene builder. */
export function useDocScenes(): (options?: DocSceneOptions) => Promise<DocScene> {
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
  return async (options = {}) => {
    const fields = options.fields ?? USER_FIELDS;
    const admin: Answer[] = [describing(fields, options.bucketId), ...(options.admin ?? [])];
    const keyed: Answer[] = [...(options.keyed ?? [])];
    const batch: Answer[] = [...(options.batch ?? [])];
    const frames: Frame[] = [];
    const ring = await startRingServer(identity, {
      onRing: (frame, on) => {
        // A node that cannot say who owns what: the client has no view and every call goes to this node.
        if (frame.opcode === TOPOLOGY) return void refusing('INVALID_ARGUMENT', 'this scene serves no topology')(frame, on);
        frames.push(frame);
        if (frame.opcode === BATCH) {
          const nextBatch = batch.shift();
          if (nextBatch === undefined) assert.fail(`the node was sent an unscripted batch frame (number ${frames.length})`);
          nextBatch(frame, on);
          return;
        }
        const next = (frame.opcode === ADMIN ? admin : keyed).shift();
        if (next === undefined) assert.fail(`the node was sent an unscripted frame (opcode ${frame.opcode}, number ${frames.length})`);
        next(frame, on);
      },
    }, servers);
    const client = await RingClient.connect({
      host: '127.0.0.1', port: ring.server.port, dialTimeoutMs: 5000, backoffRandom: () => 0.01,
      trust: makeTrustPolicy({ fingerprints: [identity.fingerprint], knownServersPath: false }, [], 1),
      login: new RingLogin({ username: ring.node.username, password: PASSWORD, deriveSalted: standInDerive }),
      ...options.client,
    });
    clients.push(client);
    const keyedFrames = (): Frame[] => frames.filter((frame) => frame.opcode === KEYED);
    const batchFrames = (): Frame[] => frames.filter((frame) => frame.opcode === BATCH);
    return {
      client,
      bucket: client.bucket('app', 'User'),
      frames,
      keyed: () => keyedFrames().map((frame) => decodeRingKeyed(frame.payload)),
      bodies: () => keyedFrames().map((frame) => frame.payload.subarray(PROLOGUE_BYTES)),
      batchFrames,
      batchBodies: () => batchFrames().map((frame) => frame.payload.subarray(PROLOGUE_BYTES)),
      describes: () => frames.filter((frame) => frame.opcode === ADMIN).length,
    };
  };
}
