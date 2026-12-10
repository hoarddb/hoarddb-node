// SPDX-License-Identifier: Apache-2.0
//
// describe_bucket: the declaration in force of one bucket, which is also the header of every keyed request
// to it (the bucket id, the declaration version and the schema version seen, and the field table that turns
// a field name into the id the wire carries). The Go driver's BucketInfo and bucketInfoOf are the reference.

import { WORDS } from './constants.js';
import { readCanonical, writeCanonical } from './canonical.js';
import { refuseBytes } from './refusal.js';

/** One field of a bucket's field table. */
export interface RingFieldInfo {
  id: number;
  name: string;
  /** The declared type word: a scalar type, or a store type such as `fifoStore`. */
  type: string;
  /** The bucket the field is declared of, when it is a reference; absent for none. */
  of?: string;
}

/** One maintained aggregate of a store field. */
export interface RingAggregateInfo {
  store: string;
  id?: number;
  kind: string;
  field?: string;
  by?: string;
  state?: string;
}

/** One expiring queue field: its name and the element path of its datetime. */
export interface RingExpireStore {
  field: string;
  path: string;
}

/** The declaration in force of one bucket. A stored one is never changed, only replaced. */
export interface RingBucketInfo {
  database: string;
  name: string;
  /** The bucket id a keyed request carries. */
  id: bigint;
  /** `active` or `dropping`. */
  state: string;
  declVersion: number | bigint;
  schemaVersionSeen: number | bigint;
  /** The field table in id order, `_id_` first. */
  fields: readonly RingFieldInfo[];
  expireField?: string;
  expireStores: readonly RingExpireStore[];
  /** Documents and queue elements past their time and not yet removed; describe only. */
  expirePending?: number | bigint;
  expirePendingMore?: boolean;
  aggregates: readonly RingAggregateInfo[];
}

const COMMAND = WORDS.admin_command.AdminDescribeBucket;
const STATES: readonly string[] = ['active', 'dropping'];
const BUCKET_ID = /^[0-9a-f]{16}$/;

/** Whether a declared type word is one of the six store types. */
export function isStoreType(word: string): boolean {
  return word.endsWith('Store');
}

/** The RING_ADMIN body of a describe_bucket request. */
export function encodeDescribeBucket(database: string, bucket: string): Uint8Array {
  return writeCanonical('adminDescribeDoc', { cmd: COMMAND, database, bucket });
}

type Member = Record<string, unknown>;

/** Reads the reply to describe_bucket for `database.name`. A reply for another command, or one with an id or state the wire does not write, is refused. */
export function decodeDescribeBucket(payload: Uint8Array, database: string, name: string, command: string = COMMAND): RingBucketInfo {
  const read = readCanonical('adminBucketReplyDoc', payload, 'reply');
  if (read['cmd'] !== command) {
    throw refuseBytes(`asked ${command} and the server answered ${String(read['cmd'])}. Check that the server is a hoarddb server of this version`);
  }
  const idText = read['bucket_id'] as string;
  if (!BUCKET_ID.test(idText)) throw refuseBytes(`bucket_id ${JSON.stringify(idText)} is not 16 lowercase hex digits, for example 1f4a2c9b7de30015`);
  const state = read['state'] as string;
  if (!STATES.includes(state)) throw refuseBytes(`the state of a bucket is ${STATES.join(' or ')} and the server said ${JSON.stringify(state)}`);
  const info: RingBucketInfo = {
    database,
    name,
    id: BigInt(`0x${idText}`),
    state,
    declVersion: read['decl_version'] as number | bigint,
    schemaVersionSeen: read['schema_version_seen'] as number | bigint,
    fields: ((read['fields'] ?? []) as Member[]).map((field) => ({
      id: field['id'] as number,
      name: field['name'] as string,
      type: field['type'] as string,
      ...(field['of'] === undefined ? {} : { of: field['of'] as string }),
    })),
    expireStores: ((read['expire_stores'] ?? []) as Member[]).map((store) => ({ field: store['field'] as string, path: store['path'] as string })),
    aggregates: ((read['aggregates'] ?? []) as Member[]).map((aggregate) => ({
      store: aggregate['store'] as string,
      kind: aggregate['kind'] as string,
      ...(aggregate['id'] === undefined ? {} : { id: aggregate['id'] as number }),
      ...(aggregate['field'] === undefined ? {} : { field: aggregate['field'] as string }),
      ...(aggregate['by'] === undefined ? {} : { by: aggregate['by'] as string }),
      ...(aggregate['state'] === undefined ? {} : { state: aggregate['state'] as string }),
    })),
  };
  if (read['expire_field'] !== undefined) info.expireField = read['expire_field'] as string;
  if (read['expire_pending'] !== undefined) info.expirePending = read['expire_pending'] as number | bigint;
  if (read['expire_pending_more'] !== undefined) info.expirePendingMore = read['expire_pending_more'] as boolean;
  return info;
}
