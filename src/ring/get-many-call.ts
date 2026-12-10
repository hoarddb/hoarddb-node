// SPDX-License-Identifier: Apache-2.0
//
// The get-many call: keys of any buckets and databases are split by owner through planFrames, cut into
// frames of at most 255 keys, and sent in parallel, at most 16 frames at once; the results come back in the
// order of the keys. A key's refusal is that key's result; only a failure of a whole frame fails the call. A
// frame whose member could not be reached, or whose connection ended after it was sent, is planned again
// once with that member left out (a get-many is a read, so a second send is safe), and a frame sent a
// second time with the same keys carries the request id of the first. The Go driver's ring/getmany.go is
// the reference.

import { ConnectionError } from '../errors.js';
import { staleHeader, type RingBucket } from './bucket.js';
import { checkFieldNames } from './canonical.js';
import type { CallBudget, CallOptions, RingClient } from './client.js';
import { OPCODE, READ_CLASS } from './constants.js';
import type { RingBucketInfo } from './describe.js';
import { ringErrorOf, refusalOf } from './errors.js';
import { decodeRingGetManyReply, encodeRingGetMany, type GetManyAnswer } from './get-many.js';
import type { RingRead } from './keyed.js';
import { cutFrames, planFrames, type PlanKey } from './plan.js';
import type { MemberPool } from './pool.js';
import { encodeStringId } from './primitives.js';
import { refuseRequest } from './refusal.js';
import { copiesOf, endedAfterSend, lastDialError, memberIds, neverLeft, replicationFactors } from './route.js';
import { ringSlot } from './slot.js';
import { staleView } from './watch.js';

/** How many frames one call has on the wire at once, so a call of a million ids queues its frames and does not open a million waiters. */
const FRAMES_IN_FLIGHT = 16;

/** One document of a get-many: its bucket, its id, and what to read of it. */
export interface GetManyKey {
  bucket: RingBucket;
  id: string;
  /** The scalar fields to return besides _id_ (a get_fields); absent reads the whole document. */
  fields?: readonly string[];
  /** Lets a ready copy on the answering node serve this key; the result then says `servedFrom: 'local'`. Keys sent as local are grouped by copy holder, so fewer frames cover them. */
  local?: boolean;
}

/**
 * What one key of a get-many came to: a document, no document (an answer, not an error), or the refusal of
 * that key alone, or the reason the key could not be built or reached.
 */
export type GetManyResult =
  | { found: false }
  | { found: true; document: Uint8Array; /** `local` when a ready copy answered, `owner` when the owner did, when the server says which. */ servedFrom?: string }
  | { error: Error };

/** A key of the call with its encoded id; `index` is its place in the results. */
interface ManyRead {
  index: number;
  key: GetManyKey;
  encoded: Uint8Array;
}

/** What every step of one call shares. */
interface Call {
  client: RingClient;
  budget: CallBudget;
  deadlineMs: number;
  infos: Map<string, RingBucketInfo>;
  results: (GetManyResult | undefined)[];
  /** The request id of each set of keys already sent, so a frame sent again with the same keys keeps its id. */
  ids: Map<string, Uint8Array>;
}

/** One frame to send: the member it is for ("" is the dialled node), its pool, and its keys (1 to 255). */
interface ManyFrame {
  member: string;
  pool: MemberPool;
  reads: ManyRead[];
}

const bucketKey = (bucket: RingBucket): string => `${bucket.database}\0${bucket.name}`;

/** The result of a refused or unreachable key; `error` is always an Error. */
const failed = (error: unknown): GetManyResult => ({ error: error instanceof Error ? error : new Error(String(error)) });

/** Reads the documents of `keys` and returns one result per key in the order of `keys`. See RingClient.getMany. */
export async function getManyCall(client: RingClient, keys: readonly GetManyKey[], call: CallOptions | undefined): Promise<GetManyResult[]> {
  const budget = client.budgetOf(call);
  const results: (GetManyResult | undefined)[] = new Array<GetManyResult | undefined>(keys.length).fill(undefined);
  const work: ManyRead[] = [];
  let checkedFields: readonly string[] | undefined;
  keys.forEach((key, index) => {
    if (key.bucket.client !== client) {
      throw refuseRequest(`key ${index} of the get-many names a bucket of another client. Make the bucket with the client that calls getMany`);
    }
    if (key.bucket.queued) {
      throw refuseRequest(`key ${index} of the get-many names ${key.bucket.where} through in(batch), and a batch carries writes only. Use a bucket that was not made with in`);
    }
    let encoded: Uint8Array;
    try {
      encoded = encodeStringId(key.id);
    } catch (error) {
      results[index] = failed(error);
      return;
    }
    // A call's ids usually share one list, which is judged once.
    if (key.fields !== undefined && (checkedFields === undefined || !sameNames(key.fields, checkedFields))) {
      try {
        checkFieldNames('fields', [...key.fields]);
      } catch (error) {
        results[index] = failed(refuseRequest(`key ${index} of the get-many (${JSON.stringify(key.id)} in ${key.bucket.where}): ${error instanceof Error ? error.message.replace(/\. Nothing was sent$/, '') : String(error)}`));
        return;
      }
      checkedFields = key.fields;
    }
    work.push({ index, key, encoded });
  });
  const context: Call = { client, budget, deadlineMs: call?.writeDeadlineMs ?? 0, infos: new Map(), results, ids: new Map() };
  await learnHeaders(context, work);
  const live = work.filter((read) => results[read.index] === undefined);
  await sendMany(context, live);
  await resendMoved(context, live);
  return results.map((result): GetManyResult => result ?? failed(new Error('the get-many left a key with no result')));
}

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, at) => name === right[at]);
}

/** Learns the header of every distinct bucket of `work`, from the cache or by one describe each. A bucket that cannot be described fails its own keys and no others. */
async function learnHeaders(call: Call, work: readonly ManyRead[]): Promise<void> {
  const failures = new Map<string, unknown>();
  for (const read of work) {
    const name = bucketKey(read.key.bucket);
    if (call.infos.has(name)) continue;
    if (failures.has(name)) {
      call.results[read.index] = failed(failures.get(name));
      continue;
    }
    try {
      call.infos.set(name, await read.key.bucket.info({ ...(call.budget.signal === undefined ? {} : { signal: call.budget.signal }), timeoutMs: Math.max(1, call.budget.at - Date.now()) }));
    } catch (error) {
      failures.set(name, error);
      call.results[read.index] = failed(error);
    }
  }
}

/** Groups `reads` by the member that should answer them, cut into frames of at most 255 keys; the reads no node can carry come back apart. */
async function planMany(call: Call, reads: readonly ManyRead[], avoid: ReadonlySet<string>): Promise<{ frames: ManyFrame[]; unreachable: ManyRead[] }> {
  const client = call.client;
  // A call under the split threshold asks for no view: it is one frame to the dialled node, as before the driver routed.
  const view = client.view ?? (reads.length >= client.getManySplitMin ? await client.routingView() : undefined);
  if (view === undefined) {
    return { frames: cutFrames([{ member: '', keys: reads.map((_read, position) => position) }]).map((frame) => ({ member: '', pool: client.homePool, reads: frame.keys.map((position) => reads[position] as ManyRead) })), unreachable: [] };
  }
  const factors = replicationFactors(view);
  const keys: PlanKey[] = reads.map((read, position) => ({
    index: position,
    local: read.key.local === true,
    copies: copiesOf(view, factors.get(read.key.bucket.database), ringSlot(read.key.bucket.database, read.key.bucket.name, read.encoded)),
  }));
  const plan = planFrames(keys, client.getManySplitMin, (member) => !avoid.has(member) && client.usable(view, member), memberIds(view));
  const frames = cutFrames(plan.frames).map((frame): ManyFrame => ({
    member: frame.member,
    pool: frame.member === '' ? client.homePool : (view.pools.get(frame.member) as MemberPool),
    reads: frame.keys.map((position) => reads[position] as ManyRead),
  }));
  return { frames, unreachable: plan.unreachable.map((position) => reads[position] as ManyRead) };
}

/**
 * Sends `reads` as frames per member (planMany) and puts each answer in its place. A frame is planned again,
 * once, when it never left (its member turned out unreachable, or left the cluster, between the plan and the
 * send) or when its connection ended after it was sent: a get-many is a read and may be repeated, so its
 * keys are sent once more with that member left out (never with noResend, whose contract is that a frame
 * goes out at most once). The first failure of a whole frame that was not planned again fails the call.
 */
async function sendMany(call: Call, reads: readonly ManyRead[]): Promise<void> {
  const avoid = new Set<string>();
  const again = await sendPlanned(call, reads, avoid, true);
  if (again.length === 0) return;
  again.sort((left, right) => left.index - right.index); // request order, so the frames of 255 hold the earliest keys first
  await sendPlanned(call, again, avoid, false);
}

async function sendPlanned(call: Call, reads: readonly ManyRead[], avoid: Set<string>, replan: boolean): Promise<ManyRead[]> {
  const client = call.client;
  const { frames, unreachable } = await planMany(call, reads, avoid);
  for (const read of unreachable) {
    const reason = lastDialError(client.homePool);
    call.results[read.index] = failed(new ConnectionError({
      message: `no node of the cluster could be reached for ${JSON.stringify(read.key.id)} in ${read.key.bucket.where}${reason === undefined ? '' : `: ${reason.message}`}. Check that the servers are running and that this host can reach the addresses they publish`,
      operation: 'get-many', target: client.homePool.address,
    }));
  }
  const again: ManyRead[] = [];
  let failure: { error: unknown } | undefined;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (failure === undefined) {
      const frame = frames[next];
      next += 1;
      if (frame === undefined) return;
      let answers: GetManyAnswer[];
      try {
        answers = await sendFrame(call, frame);
      } catch (error) {
        const lost = endedAfterSend(error) && !client.noResend;
        const never = neverLeft(error);
        const callerAlive = call.budget.signal?.aborted !== true && Date.now() < call.budget.at;
        if (replan && callerAlive && (frame.pool.status !== 'reachable' || lost || never)) {
          again.push(...frame.reads);
          if (lost || never) avoid.add(frame.member);
          continue;
        }
        failure = { error };
        return;
      }
      let stale = false;
      answers.forEach((answer, position) => {
        const read = frame.reads[position] as ManyRead;
        const result = resultOf(answer, read);
        call.results[read.index] = result;
        stale ||= 'error' in result && staleView(result.error);
      });
      // The view this frame was routed with is old; the poll would notice only in minutes.
      if (stale) client.wakeRefresh();
    }
  };
  await Promise.all(Array.from({ length: Math.min(FRAMES_IN_FLIGHT, frames.length) }, worker));
  if (failure !== undefined) throw failure.error;
  return again;
}

/** The id a frame of these keys is sent under: the id of the first send of the same keys, else a new one. */
function idOf(call: Call, frame: ManyFrame): Uint8Array {
  const name = frame.reads.map((read) => read.index).join(',');
  let id = call.ids.get(name);
  if (id === undefined) {
    id = call.client.nextRequestId();
    call.ids.set(name, id);
  }
  return id;
}

/** Sends one frame of at most 255 keys on its member's pool and decodes its answers. */
async function sendFrame(call: Call, frame: ManyFrame): Promise<GetManyAnswer[]> {
  const reads = frame.reads.map((read): RingRead => {
    const info = call.infos.get(bucketKey(read.key.bucket)) as RingBucketInfo;
    const target = { bucketId: info.id, declVersion: info.declVersion, schemaSeen: info.schemaVersionSeen, encodedId: read.encoded };
    return {
      class: read.key.fields === undefined ? READ_CLASS.RingClassGet : READ_CLASS.RingClassGetFields,
      ...target,
      ...(read.key.fields === undefined ? {} : { fieldNames: [...read.key.fields] }),
      ...(read.key.local === true ? { options: { local: true } } : {}),
    };
  });
  const body = encodeRingGetMany({ prologue: { epoch: 0, stateSeq: 0, deadlineMs: call.deadlineMs }, reads });
  let payload: Uint8Array;
  try {
    payload = await call.client.callAt(frame.pool, OPCODE.OpRingGetMany, body, idOf(call, frame), 'get-many', call.budget);
  } catch (error) {
    if (staleView(error)) call.client.wakeRefresh();
    throw error;
  }
  return decodeRingGetManyReply(payload, reads.length);
}

/** The result of one key from its answer. */
function resultOf(answer: GetManyAnswer, read: ManyRead): GetManyResult {
  if ('error' in answer) {
    return failed(ringErrorOf({
      message: answer.error.message, ringCode: answer.error.code, operation: 'get-many', target: read.key.bucket.where,
      ...(answer.error.detail === undefined ? {} : { detail: answer.error.detail }),
    }));
  }
  return answer;
}

/**
 * Describes again, once, each bucket that answered a key with a refusal a fresh header can fix (the schema
 * moved, or the bucket id is unknown and the header really changed), as a lone get does, and sends only those
 * keys once more. A key still refused keeps its refusal. With noResend nothing is described or sent: the keys
 * keep their refusals and the headers of their buckets are forgotten.
 */
async function resendMoved(call: Call, reads: readonly ManyRead[]): Promise<void> {
  const moved = new Map<string, { read: ManyRead; code: string }[]>();
  for (const read of reads) {
    const result = call.results[read.index];
    const refusal = result !== undefined && 'error' in result ? refusalOf(result.error) : undefined;
    if (refusal === undefined || !staleHeader(refusal)) continue;
    if (call.client.noResend) {
      call.client.forgetHeader(read.key.bucket.database, read.key.bucket.name); // the next call describes the bucket again
      continue;
    }
    const name = bucketKey(read.key.bucket);
    moved.set(name, [...(moved.get(name) ?? []), { read, code: refusal.code }]);
  }
  const again: ManyRead[] = [];
  for (const [name, keys] of moved) {
    const bucket = (keys[0] as { read: ManyRead }).read.key.bucket;
    let fresh: RingBucketInfo;
    try {
      fresh = await call.client.describeWith(bucket.database, bucket.name, call.budget);
    } catch (error) {
      for (const key of keys) call.results[key.read.index] = failed(error);
      continue;
    }
    const old = call.infos.get(name) as RingBucketInfo;
    const changed = fresh.id !== old.id || fresh.declVersion !== old.declVersion || fresh.schemaVersionSeen !== old.schemaVersionSeen;
    call.infos.set(name, fresh);
    for (const key of keys) if (key.code === 'SCHEMA_NOT_CURRENT' || changed) again.push(key.read);
  }
  if (again.length === 0) return;
  again.sort((left, right) => left.index - right.index);
  await sendMany(call, again);
}

