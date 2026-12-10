// SPDX-License-Identifier: Apache-2.0
//
// The lease verbs of a fifoStore or lifoStore field: the types a caller gets back, the keyed requests
// of claim, ack, release, extend and lease_get, and the reading of their answers. An expired or unknown
// lease is an answer of the owner (found false), not an error; only the refusals of the owner are errors.

import { READ_CLASS, WRITE_CLASS } from './constants.js';
import type { RingBucketInfo } from './describe.js';
import { targetOf, writeResultOf } from './document-requests.js';
import type { RingWriteResult } from './docs.js';
import { storeField } from './fields.js';
import type { RingKeyedRequest, RingWrite } from './keyed.js';
import { refuseRequest } from './refusal.js';
import type { RingReply } from './reply.js';

const NO_PROLOGUE = { epoch: 0, stateSeq: 0, deadlineMs: 0 };
const LEASE_LEN = 16;
/** The most messages one claim leases, and the bounds of an extend in milliseconds. */
const MAX_CLAIM = 65535;
const MIN_EXTEND_MS = 1000;
const MAX_EXTEND_MS = 3_600_000;
const QUEUES: readonly string[] = ['fifoStore', 'lifoStore'];

/** What a claim returned: the lease id and the messages it holds. */
export interface RingLease {
  /** The 16-byte lease id; all zeros when the store had nothing to lease. */
  id: Uint8Array;
  /** The leased messages, as BSON bytes, in claim order. */
  elements: Uint8Array[];
  /** The owner's answer to the claim. */
  result: RingWriteResult;
}

/** The answer to an ack, a release or an extend. */
export interface RingLeaseChange {
  /** The owner's answer. */
  result: RingWriteResult;
  /** For a release or an extend, whether the lease was live; false for an expired or unknown lease, which is an answer and not an error. An ack leaves it false. */
  live: boolean;
}

/** What a lease_get found. */
export interface RingLeaseRead {
  /** False when the lease is unknown, acked, released or past its deadline. */
  found: boolean;
  /** The messages the live lease holds, as BSON bytes, in claim order. */
  elements: Uint8Array[];
}

/** A copy of `lease`, which must be the 16 bytes a claim returned; the copy is what the request keeps, so the caller may reuse its array. */
export function leaseCopy(lease: unknown): Uint8Array {
  if (!(lease instanceof Uint8Array) || lease.length !== LEASE_LEN) {
    throw refuseRequest(`the lease id is 16 bytes, the one a claim returns in its id, and this one is ${lease instanceof Uint8Array ? `${lease.length} bytes` : 'not bytes'}`);
  }
  return Uint8Array.from(lease);
}

/** A claim's count: a whole number from 1 to 65535. */
export function checkClaimCount(count: number): void {
  if (!Number.isInteger(count) || count < 1 || count > MAX_CLAIM) {
    throw refuseRequest(`claim asks for ${String(count)} messages; ask for 1 to ${MAX_CLAIM} (the server's own ceiling applies)`);
  }
}

/** An extend's length of time: a whole number of milliseconds from 1000 to 3600000. */
export function checkExtendMs(leaseMs: number): void {
  if (!Number.isInteger(leaseMs) || leaseMs < MIN_EXTEND_MS || leaseMs > MAX_EXTEND_MS) {
    throw refuseRequest(`extend asks for ${String(leaseMs)} ms; ask for ${MIN_EXTEND_MS} to ${MAX_EXTEND_MS}`);
  }
}

/** The declared field a lease verb works on: a fifoStore or lifoStore. */
function queueField(info: RingBucketInfo, where: string, field: string): number {
  const declared = storeField(info, where, field);
  if (!QUEUES.includes(declared.type)) {
    throw refuseRequest(`${field} is a ${declared.type}, not a fifoStore or lifoStore (bucket ${where}). Leases belong to a queue: claim leases its messages, and ack, release, extend and leaseGet answer a claim`);
  }
  return declared.id;
}

/** A lease write (claim, ack, release or extend) on a queue field of document `id`; `members` is what the class carries. */
export function leaseWriteRequest(info: RingBucketInfo, where: string, id: string, field: string, klass: number, members: Pick<RingWrite, 'count' | 'lease' | 'until'>): RingKeyedRequest {
  const fieldId = queueField(info, where, field);
  return { prologue: NO_PROLOGUE, write: { class: klass, ...targetOf(info, id), fields: [{ fieldId }], ...members } };
}

/** A lease_get on a queue field of document `id`. */
export function leaseGetRequest(info: RingBucketInfo, where: string, id: string, field: string, lease: Uint8Array): RingKeyedRequest {
  const fieldId = queueField(info, where, field);
  return { prologue: NO_PROLOGUE, read: { class: READ_CLASS.RingClassLeaseGet, ...targetOf(info, id), fieldId, lease } };
}

export const CLAIM = WRITE_CLASS.OpClaim;
export const ACK = WRITE_CLASS.OpAck;
export const RELEASE = WRITE_CLASS.OpRelease;
export const EXTEND = WRITE_CLASS.OpExtend;

/** The lease and the messages of a claim's answer. A field with nothing to lease answers neither: the zero lease and no messages. */
export function leaseOf(reply: RingReply): RingLease {
  const id = new Uint8Array(LEASE_LEN);
  if (reply.lease !== undefined && reply.lease.length === LEASE_LEN) id.set(reply.lease);
  return { id, elements: reply.elements ?? [], result: writeResultOf(reply) };
}

/** The answer of an ack, a release or an extend. */
export function leaseChangeOf(reply: RingReply): RingLeaseChange {
  return { live: reply.found === true, result: writeResultOf(reply) };
}

/** The answer of a lease_get. */
export function leaseReadOf(reply: RingReply): RingLeaseRead {
  return { found: reply.found === true, elements: reply.elements ?? [] };
}
