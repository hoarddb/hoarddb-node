// SPDX-License-Identifier: Apache-2.0
//
// A one-node fake ring for the README quickstart: it runs the real login (Argon2id on both halves, so the
// client's default derivation is the one under test), creates a database and a bucket, and keeps what the
// quickstart writes, so that a read returns what was written and a pop returns what was pushed. It is not a
// server: it answers the handful of frames the quickstart sends and refuses the rest. The packed-install
// check (scripts/pack-quickstart.mjs) and the quickstart unit test both start it.

import { decodeDocument } from '../../src/codec/index.js';
import { readCanonical, writeCanonical } from '../../src/ring/canonical.js';
import { OPCODE, VERB, WRITE_CLASS } from '../../src/ring/constants.js';
import { argon2id } from '../../src/ring/argon2.js';
import { decodeRingKeyed } from '../../src/ring/keyed.js';
import { Op } from '../../src/wire/opcodes.js';
import { FakeScramNode, saltOf } from './fake-scram-node.js';
import type { FakeServer } from './fake-server.js';
import { RING_REPLY, startRingServer } from './ring-server.js';
import { document, element, int32, stringElement } from './raw-bson.js';
import { makeTlsIdentity, removeTlsIdentity } from './tls-identity.js';

const TEXT_DECODER = new TextDecoder();

export interface QuickstartRig {
  /** `127.0.0.1:port`, the address the quickstart dials. */
  address: string;
  /** The `SHA256:...` fingerprint the server logs. */
  fingerprint: string;
  password: string;
  /** What each request the quickstart sent was, in order, for example `create_database app`. */
  seen: string[];
  stop(): Promise<void>;
}

/** Starts the rig. */
export async function startQuickstartRig(password = 'choose-a-long-password'): Promise<QuickstartRig> {
  const identity = makeTlsIdentity();
  const servers: FakeServer[] = [];
  const seen: string[] = [];
  const declared: { id: number; name: string; type: string }[] = [];
  const document_: Record<string, string> = {};
  const queues = new Map<number, Uint8Array[]>();
  let lastId = '';
  const node = new FakeScramNode('admin', password, saltOf(7), (secret, salt) => argon2id({ password: secret, salt, iterations: 3, memoryKiB: 65_536, parallelism: 4, tagLength: 32 }));
  const ring = await startRingServer(identity, {
    node,
    onRing: (frame, on) => {
      const reply = (members: Record<string, unknown>): void => on.reply(RING_REPLY, frame.requestId, writeCanonical('RingReplyDoc', members));
      const refuse = (message: string): void => on.reply(Op.ERROR, frame.requestId, document(element(0x10, 'code', int32(1)), stringElement('message', message)));
      if (frame.opcode === OPCODE.OpRingTopology) return refuse('this rig serves no topology');
      if (frame.opcode === OPCODE.OpRingAdmin) {
        const command = decodeDocument(frame.payload, 'safe')['cmd'];
        if (command === 'create_database') {
          const request = readCanonical('adminCreateDatabaseDoc', frame.payload, 'request');
          seen.push(`create_database ${String(request['name'])}`);
          return on.reply(RING_REPLY, frame.requestId, writeCanonical('adminDatabaseReplyDoc', { cmd: 'create_database', database_id: 1, rf: 1, storage: 'disk' }));
        }
        if (command === 'create_bucket' || command === 'describe_bucket') {
          if (command === 'create_bucket') {
            const request = readCanonical('adminCreateBucketDoc', frame.payload, 'request');
            seen.push(`create_bucket ${String(request['name'])}`);
            declared.length = 0;
            declared.push({ id: 1, name: '_id_', type: 'any' });
            for (const field of request['fields'] as { name: string; type: string }[]) declared.push({ id: declared.length + 1, name: field.name, type: field.type });
          }
          return on.reply(RING_REPLY, frame.requestId, writeCanonical('adminBucketReplyDoc', { cmd: command, bucket_id: '1f4a2c9b7de30015', state: 'active', decl_version: 1, schema_version_seen: 1, fields: declared }));
        }
        return refuse(`this rig does not run ${String(command)}`);
      }
      if (frame.opcode !== OPCODE.OpRingKeyed) return refuse('this rig answers the quickstart only');
      const request = decodeRingKeyed(frame.payload);
      const name = (fieldId: number): string => declared.find((field) => field.id === fieldId)?.name ?? `#${fieldId}`;
      if (request.write?.class === WRITE_CLASS.OpUpsert) {
        seen.push('upsert');
        lastId = Buffer.from(request.write.encodedId).toString('utf8').replace(/[^\x20-\x7e]/g, '');
        for (const entry of request.write.fields ?? []) {
          const value = entry.value as Uint8Array;
          document_[name(entry.fieldId)] = TEXT_DECODER.decode(value.subarray(5, 5 + new DataView(value.buffer, value.byteOffset).getInt32(1, true) - 1));
        }
        return reply({ write_outcome: 'applied' });
      }
      if (request.write?.class === WRITE_CLASS.OpStoreVerb) {
        const entry = (request.write.fields ?? [])[0];
        if (entry?.verb === VERB.VerbPush) {
          seen.push(`push ${name(entry.fieldId)}`);
          const queue = queues.get(entry.fieldId) ?? [];
          queue.push(readCanonical('ElementArgDoc', entry.value as Uint8Array, 'request')['v'] as Uint8Array);
          queues.set(entry.fieldId, queue);
          return reply({ write_outcome: 'applied' });
        }
        if (entry?.verb === VERB.VerbPop) {
          seen.push(`pop ${name(entry.fieldId)}`);
          const popped = queues.get(entry.fieldId)?.shift();
          return reply(popped === undefined ? { write_outcome: 'applied', found: false } : { write_outcome: 'applied', found: true, elements: [popped] });
        }
        return refuse(`this rig does not run verb ${String(entry?.verb)}`);
      }
      if (request.read !== undefined) {
        seen.push('get');
        const members = Object.entries(document_).map(([field, text]) => stringElement(field, text));
        return reply({ found: true, elements: [document(stringElement('_id_', lastId), ...members)] });
      }
      return refuse('this rig answers the quickstart only');
    },
  }, servers);
  return {
    address: `127.0.0.1:${ring.server.port}`,
    fingerprint: identity.fingerprint,
    password,
    seen,
    stop: async () => {
      for (const server of servers) await server.close();
      removeTlsIdentity(identity);
    },
  };
}
