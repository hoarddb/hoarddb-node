// SPDX-License-Identifier: Apache-2.0
//
// A handle on one bucket. It holds no connection and does no I/O until a method is called; the bucket's
// header is learned on first use and cached on the client. `keyed` is the one path every keyed method of a
// later unit goes through: a port of the Go driver's Bucket.keyed (clients/go/ring/bucket.go), rule for rule.

import { CODES, WRITE_CLASS } from './constants.js';
import { NotFoundError } from '../errors.js';
import type { RingBatch } from './batch.js';
import type { CallOptions, CallBudget, RingClient } from './client.js';
import type { RingBucketInfo } from './describe.js';
import { ringErrorOf, refusalOf, type RingError } from './errors.js';
import { encodeRingKeyed, type RingKeyedRequest } from './keyed.js';
import { OutcomeTrail, declaredUnknownOutcome, foldTrail } from './outcome.js';
import { decodeRingReply, type RingReply } from './reply.js';
import type { RingDoc, RingIncAfter, RingUpdate, RingWholeWriteOptions, RingWriteOptions, RingWriteResult } from './docs.js';
import { deleteRequest, getRequest, updateRequest, wholeWriteRequest, writeResultOf } from './document-requests.js';
import { encodeStringId } from './primitives.js';
import {
  aggregatePageOf, countByRequest, describeStoreRequest, elementPageOf, getExpandedRequest, getFieldsRequest, peekKeyedRequest,
  storeCountOf, storeCountRequest, storeGetRequest, storeListExpandedRequest, storeListRequest, sumByRequest, sumOf, sumRequest,
  type RingAggregatePage, type RingElementPage, type RingExpandedRead, type RingPageOptions, type RingStoreListExpandedOptions,
} from './read-requests.js';
import {
  INC, POP, PUSH_HEAP, PUSH_QUEUE, PUSH_MANY_HEAP, PUSH_MANY_QUEUE, PUT, PUT_MANY, TAKE, heapPushArgument, incArgument, popArgument, pushArgument, pushHeapManyArgument,
  pushManyArgument, putArgument, putManyArgument, storeVerbRequest, takeArgument, type RingHeapEntry, type RingKeyedEntry, type VerbCall,
} from './store-requests.js';
import { RingEntity, RingStore } from './entity.js';
import { UndeclaredFieldError } from './undeclared.js';
import type { GetManyResult } from './get-many-call.js';
import {
  ACK, CLAIM, EXTEND, RELEASE, checkClaimCount, checkExtendMs, leaseChangeOf, leaseCopy, leaseGetRequest, leaseOf, leaseReadOf, leaseWriteRequest,
  type RingLease, type RingLeaseChange, type RingLeaseRead,
} from './lease.js';

const FIELD_TYPE = (CODES.find((code) => code.name === 'FIELD_TYPE') as { value: number }).value;

/** The phrase of the server's refusal for a bucket id it does not have. */
const UNKNOWN_BUCKET_ID = 'no bucket has the id';

/** The zero element a queued pop or take answers: Go answers nil here, and a batch-bound handle is typed void. */
const NO_ELEMENT = new Uint8Array(0);

/** The methods a batch-bound handle queues instead of sending them on their own. */
const QUEUED_WRITES = [
  'insert', 'upsert', 'update', 'delete', 'push', 'pushMany', 'pushHeapMany', 'putMany', 'pushHeap', 'put', 'inc', 'incAfter',
  'pop', 'popN', 'take', 'claim', 'ack', 'release', 'extend',
] as const;

type QueuedWrite = (typeof QUEUED_WRITES)[number];

/** What a queued method answers: nothing. The real answer is in the batch's. */
type QueuedMethod<M> = M extends (...args: infer A) => Promise<unknown> ? (...args: A) => Promise<void> : never;

export { UndeclaredFieldError };

/**
 * Whether `refusal` says the bucket id the request carried is unknown, which is what a cached header
 * answers after the bucket was dropped and created again.
 */
function staleBucketId(refusal: RingError): boolean {
  return (refusal.code === 'PERMISSION_DENIED' || refusal.code === 'NOT_FOUND') && refusal.message.includes(UNKNOWN_BUCKET_ID);
}

/** Whether `refusal` is one a freshly described header can fix: the schema moved, or the bucket id is unknown. */
export function staleHeader(refusal: RingError): boolean {
  return refusal.code === 'SCHEMA_NOT_CURRENT' || staleBucketId(refusal);
}

/** A handle on one bucket of one database. */
export class RingBucket {
  readonly database: string;
  readonly name: string;
  readonly #client: RingClient;
  /** The batch this handle queues its writes on, or undefined when it sends them. */
  readonly #batch: RingBatch | undefined;

  constructor(client: RingClient, database: string, name: string, batch?: RingBatch) {
    this.#client = client;
    this.database = database;
    this.name = name;
    this.#batch = batch;
  }

  /**
   * A handle on the same bucket whose write methods queue their operation on `batch` instead of sending it,
   * and answer nothing: the real answer is in the result of `batch.send()`. Its read methods are refused,
   * since a batch carries writes only. Pass `requestId` and `writeDeadlineMs` to `send`, not to a queued
   * method.
   */
  in(batch: RingBatch): RingBatchBucket {
    // The same handle, typed as the batch-bound one: only what a queued call answers differs, and TypeScript has
    // no way to narrow Promise<Uint8Array> to Promise<void>, so this one conversion is written out.
    const handle: RingBucket = new RingBucket(this.#client, this.database, this.name, batch);
    return handle as unknown as RingBatchBucket;
  }

  /** The client this handle belongs to. @internal */
  get client(): RingClient {
    return this.#client;
  }

  /** `database.bucket`, for messages. */
  get where(): string {
    return `${this.database}.${this.name}`;
  }

  /** Whether this handle queues its writes on a batch, which a read must refuse. @internal */
  get queued(): boolean {
    return this.#batch !== undefined;
  }

  /** The bucket's header, from the cache or, the first time, from describe_bucket. */
  async info(call?: CallOptions): Promise<RingBucketInfo> {
    return this.#info(this.#client.budgetOf(call));
  }

  async #info(budget: CallBudget): Promise<RingBucketInfo> {
    return this.#client.cachedHeader(this.database, this.name) ?? this.#client.describeWith(this.database, this.name, budget);
  }

  /**
   * Sends the request `build` makes and returns its reply. On SCHEMA_NOT_CURRENT it learns the bucket's
   * header again and sends the request once more under the same request id: the refusal wrote nothing, so
   * the id is still unused. A request that names a field the cached header does not declare also learns
   * the header again, once, because an alter by another client may have added the field since. An
   * unknown-bucket-id refusal does the same once, but only when the bucket's header really changed (a
   * dropped bucket created again under the same name); an unchanged header means the refusal is true and
   * is returned. With `noResend` neither refusal is followed by a second send, so the keyed frame goes
   * out at most once; a describe can still go before it.
   *
   * The write_outcome trail is one for the whole request id: every send of it, before and after a header
   * refresh, adds to it, so a write that may have applied in an earlier send is never reported as
   * untouched because the last send was refused.
   *
   * @internal The keyed methods of the document and store units call this; it is not a public method.
   */
  async keyed(call: CallOptions | undefined, build: (info: RingBucketInfo) => RingKeyedRequest): Promise<RingReply> {
    if (this.#batch !== undefined) return this.#batch.queue(this, call, build);
    const client = this.#client;
    const budget = client.budgetOf(call);
    const id = call?.requestId ?? client.nextRequestId();
    let info = await this.#info(budget);
    let refreshedSchema = false;
    let redescribed = false;
    let relearned = false;
    const trail = new OutcomeTrail(); // spans every send under this request id, a header refresh included
    for (;;) {
      let request: RingKeyedRequest;
      try {
        request = build(info);
      } catch (error) {
        if (!(error instanceof UndeclaredFieldError)) throw error;
        if (relearned) {
          // Still undeclared after the header was refreshed: the name is wrong, not stale.
          throw ringErrorOf({ message: error.message, ringCode: FIELD_TYPE, operation: 'keyed', target: this.where });
        }
        relearned = true;
        info = await client.describeWith(this.database, this.name, budget);
        continue;
      }
      request = { ...request, prologue: { ...request.prologue, deadlineMs: call?.writeDeadlineMs ?? 0 } };
      const body = encodeRingKeyed(request);
      let payload: Uint8Array | undefined;
      let failure: unknown;
      try {
        payload = await client.callKeyed(this, request, id, body, trail, budget);
      } catch (error) {
        failure = error;
      }
      if (payload !== undefined) return decodeRingReply(payload);
      if (declaredUnknownOutcome(failure)) throw failure; // the write may have applied: the refusal inside is not a reason to send it again
      const refusal = refusalOf(failure);
      if (refusal !== undefined && client.noResend && staleHeader(refusal)) {
        // One frame per call: the refusal goes back as it came. Forgetting the header makes the next call
        // describe the bucket, so the caller is not stuck on it.
        client.forgetHeader(this.database, this.name);
        throw foldTrail(failure, id, trail);
      }
      if (refusal?.code === 'SCHEMA_NOT_CURRENT' && !refreshedSchema) {
        refreshedSchema = true;
        info = await client.describeWith(this.database, this.name, budget);
        continue;
      }
      if (refusal !== undefined && staleBucketId(refusal) && !redescribed) {
        redescribed = true;
        const fresh = await client.describeWith(this.database, this.name, budget);
        const changed = fresh.id !== info.id || fresh.declVersion !== info.declVersion || fresh.schemaVersionSeen !== info.schemaVersionSeen;
        info = fresh;
        if (changed) continue;
      }
      throw foldTrail(failure, id, trail);
    }
  }

  /** The handle for document `id`: its methods are this bucket's with the id already given. It sends nothing, and the document need not exist. */
  entity(id: string): RingEntity {
    return new RingEntity(this, id);
  }

  /** The handle for store field `field` of document `id`; it is `entity(id).store(field)` in one call. */
  field(id: string, field: string): RingStore {
    return new RingStore(this, id, field);
  }

  // ---- documents ----------------------------------------------------------------------------------------

  /** Creates document `id` with the given scalar fields. An id that exists is an error; a field the doc leaves out is absent. */
  async insert(id: string, doc: RingDoc, call?: RingWholeWriteOptions): Promise<RingWriteResult> {
    encodeStringId(id);
    return writeResultOf(await this.keyed(call, (info) => wholeWriteRequest(info, this.where, WRITE_CLASS.OpInsert, id, doc, call)));
  }

  /** Creates document `id` or replaces its scalar fields; the document's stores are kept. */
  async upsert(id: string, doc: RingDoc, call?: RingWholeWriteOptions): Promise<RingWriteResult> {
    encodeStringId(id);
    return writeResultOf(await this.keyed(call, (info) => wholeWriteRequest(info, this.where, WRITE_CLASS.OpUpsert, id, doc, call)));
  }

  /** Removes document `id` and the stores it carries; with `if` only while the guard holds, with `return: 'before'` it sends the document back. */
  async delete(id: string, options?: RingWriteOptions): Promise<RingWriteResult> {
    encodeStringId(id);
    return writeResultOf(await this.keyed(options, (info) => deleteRequest(info, this.where, id, options)));
  }

  /**
   * Changes the scalar fields of document `id`. The document must exist. Retry an update whose outcome you do
   * not know under the same request id: an inc or a push is not idempotent by value, and the owner answers
   * the retry from its dedupe window.
   */
  async update(id: string, change: RingUpdate, options?: RingWriteOptions): Promise<RingWriteResult> {
    encodeStringId(id);
    return writeResultOf(await this.keyed(options, (info) => updateRequest(info, this.where, id, change, options)));
  }

  /**
   * Reads document `id` as stored (its scalar fields, not its stores) and returns its BSON bytes. A missing
   * document is a NotFoundError.
   */
  async get(id: string, call?: CallOptions): Promise<Uint8Array> {
    encodeStringId(id);
    return this.#document(await this.keyed(call, (info) => getRequest(info, id)), id);
  }

  /** Reads document `id` returning only `_id_` and the named scalar fields. A name the bucket does not declare, or a store field, is refused naming the fix. A scalar the document never set is absent from the answer. A missing document is a NotFoundError. */
  async getFields(id: string, fields: readonly string[], call?: CallOptions): Promise<Uint8Array> {
    encodeStringId(id);
    return this.#document(await this.keyed(call, (info) => getFieldsRequest(info, id, fields)), id);
  }

  /**
   * Reads document `id` with the documents its fields point at, in one call. `fields` names the scalars to
   * return (absent: every declared scalar); `expand` names the far documents to read; `local` lets a ready
   * copy on the node answer. It returns the document and the expansion document (one member per expanded
   * field, each `{expanded: true, doc}` or `{expanded: false, reason}`). A where the document does not meet
   * is a NotFoundError.
   */
  async getExpanded(id: string, options?: RingExpandedRead, call?: CallOptions): Promise<{ document: Uint8Array; expanded?: Uint8Array }> {
    encodeStringId(id);
    const reply = await this.keyed(call, (info) => getExpandedRequest(info, id, options));
    const document = this.#document(reply, id, 'or its expansion did not match the where');
    return reply.expanded !== undefined && reply.expanded.length === 1 ? { document, expanded: reply.expanded[0] as Uint8Array } : { document };
  }

  /** The one document a read answered; anything else is a NotFoundError. */
  #document(reply: RingReply, id: string, extra = ''): Uint8Array {
    if (reply.found !== true || reply.elements?.length !== 1) {
      throw new NotFoundError({ message: `no document "${id}" in bucket ${this.where}${extra === '' ? '' : `, ${extra}`}. Insert it first, or list the ids with a list`, operation: 'get', target: this.where });
    }
    return reply.elements[0] as Uint8Array;
  }

  /**
   * Reads documents `ids` of this bucket, each as get does (or as get_fields does when `fields` names the
   * scalar fields to return), and returns one result per id in the order of `ids`. More than 255 ids go as
   * several frames. See RingClient.getMany.
   */
  async getMany(ids: readonly string[], fields?: readonly string[], call?: CallOptions): Promise<GetManyResult[]> {
    return this.#client.getMany(ids.map((id) => (fields === undefined ? { bucket: this, id } : { bucket: this, id, fields })), call);
  }

  // ---- stores -------------------------------------------------------------------------------------------

  async #verb(id: string, field: string, verb: VerbCall, argument: () => Uint8Array | undefined, call: CallOptions | undefined): Promise<RingReply> {
    encodeStringId(id);
    const arg = argument();
    return this.keyed(call, (info) => storeVerbRequest(info, this.where, id, field, verb, arg));
  }

  /** Appends an element (an object, or the bytes of a BSON document) to the fifoStore or lifoStore field of document `id`. */
  async push(id: string, field: string, element: unknown, call?: CallOptions): Promise<RingWriteResult> {
    return writeResultOf(await this.#verb(id, field, PUSH_QUEUE, () => pushArgument(element), call));
  }

  /**
   * Appends elements, in list order, to the fifoStore or lifoStore field of document `id`, all of them or
   * none. One call takes 1 to 1000 elements in an argument of at most 1 MiB; more, or none, is refused
   * before anything is sent, and a longer list is sent as several calls. The owner checks every element
   * before it writes the first: a refused call names the failing element by its index and has written
   * nothing. A lifoStore pops the last element of the list first.
   */
  async pushMany(id: string, field: string, elements: readonly unknown[], call?: CallOptions): Promise<RingWriteResult> {
    return writeResultOf(await this.#verb(id, field, PUSH_MANY_QUEUE, () => pushManyArgument(elements), call));
  }

  /**
   * Adds entries to the heapStore field of document `id`, all of them or none. Each entry is what pushHeap
   * takes: an entry id of 1 to 1024 bytes, a priority and the element. A priority and entry id named twice
   * in one list is refused by the owner, naming both indexes.
   */
  async pushHeapMany(id: string, field: string, entries: readonly RingHeapEntry[], call?: CallOptions): Promise<RingWriteResult> {
    return writeResultOf(await this.#verb(id, field, PUSH_MANY_HEAP, () => pushHeapManyArgument(entries), call));
  }

  /**
   * Stores each element under its key in the hashStore or btreeStore field of document `id`, replacing an
   * element that has the key, all of them or none. A key named twice in one list is refused by the owner,
   * naming both indexes, rather than resolved by last-wins.
   */
  async putMany(id: string, field: string, entries: readonly RingKeyedEntry[], call?: CallOptions): Promise<RingWriteResult> {
    return writeResultOf(await this.#verb(id, field, PUT_MANY, () => putManyArgument(entries), call));
  }

  /**
   * Adds an element to the heapStore field of document `id` under `entryId` (1 to 1024 bytes) with `priority`,
   * any int64 except the lowest. The same priority and entry id overwrite; the heap hands out the highest priority first.
   */
  async pushHeap(id: string, field: string, entryId: string, priority: number | bigint, element: unknown, call?: CallOptions): Promise<RingWriteResult> {
    return writeResultOf(await this.#verb(id, field, PUSH_HEAP, () => heapPushArgument(field, entryId, priority, element), call));
  }

  /** Stores an element under `key` in the hashStore or btreeStore field of document `id`, replacing the one that has the key. */
  async put(id: string, field: string, key: string, element: unknown, call?: CallOptions): Promise<RingWriteResult> {
    return writeResultOf(await this.#verb(id, field, PUT, () => putArgument(field, key, element), call));
  }

  /**
   * Adds to the numbers of the element stored under `key` in a hashStore or btreeStore field, creating the element
   * when the key is absent. `increments` maps dotted paths of at most three levels to the amount to add (a number
   * or a bigint; a decimal is refused, so keep money in integer minor units). It is one write at the owner, so two
   * callers never lose an add.
   */
  async inc(id: string, field: string, key: string, increments: Record<string, unknown>, call?: CallOptions): Promise<RingWriteResult> {
    return writeResultOf(await this.#verb(id, field, INC, () => incArgument(field, key, increments, false), call));
  }

  /** `inc` that also returns the element as it stands after the add. */
  async incAfter(id: string, field: string, key: string, increments: Record<string, unknown>, call?: CallOptions): Promise<RingIncAfter> {
    const reply = await this.#verb(id, field, INC, () => incArgument(field, key, increments, true), call);
    const result = writeResultOf(reply);
    return reply.elements?.length === 1 ? { element: reply.elements[0] as Uint8Array, result } : { result };
  }

  #removed(reply: RingReply, id: string, field: string, what: string): Uint8Array {
    // Queued on a batch, nothing is removed here: the element comes back in its batch answer, and a
    // batch-bound handle answers nothing, so no caller reads this one.
    if (this.#batch !== undefined) return NO_ELEMENT;
    if (reply.found !== true || reply.elements?.length !== 1) {
      throw new NotFoundError({ message: `${what} of field "${field}" of "${id}" in bucket ${this.where} found nothing. Look without removing with a peek or a count`, operation: what, target: this.where });
    }
    return reply.elements[0] as Uint8Array;
  }

  /** Removes and returns the next element of a fifoStore (the oldest) or lifoStore (the newest) field. An empty store is a NotFoundError. On a batch-bound handle it queues and answers nothing; the element comes back in the batch answer. */
  async pop(id: string, field: string, call?: CallOptions): Promise<Uint8Array> {
    return this.#removed(await this.#verb(id, field, POP, () => undefined, call), id, field, 'pop');
  }

  /** Removes and returns up to `n` elements (1 to 100) in the order `n` pops would take them. An empty store gives an empty list. */
  async popN(id: string, field: string, n: number, call?: CallOptions): Promise<Uint8Array[]> {
    const reply = await this.#verb(id, field, POP, () => popArgument(n), call);
    return reply.elements ?? [];
  }

  /** Removes and returns the element stored under `key` in a hashStore or btreeStore field. An absent key is a NotFoundError. On a batch-bound handle it queues and answers nothing; the element comes back in the batch answer. */
  async take(id: string, field: string, key: string, call?: CallOptions): Promise<Uint8Array> {
    return this.#removed(await this.#verb(id, field, TAKE, () => takeArgument(field, key), call), id, field, 'take');
  }

  // ---- store reads and aggregates -----------------------------------------------------------------------

  /** A read of one store field, built from the header in force. */
  async #storeRead(id: string, field: string, build: (info: RingBucketInfo, id: string, field: string) => RingKeyedRequest, call?: CallOptions): Promise<RingReply> {
    encodeStringId(id);
    return this.keyed(call, (info) => build(info, id, field));
  }

  /** Reads up to `count` (1 to 100) elements a pop would take, next first, without removing them. A heapStore's page also carries the entry ids and priorities; a fifoStore or lifoStore has no keys. */
  async peekKeyed(id: string, field: string, count: number, call?: CallOptions): Promise<RingElementPage> {
    return elementPageOf(await this.#storeRead(id, field, (info, at, store) => peekKeyedRequest(info, this.where, at, store, count), call));
  }

  /** Reads the element a hashStore or btreeStore field holds under `key`, or a heapStore holds under entry id `key`, without removing it. An absent key is a NotFoundError. */
  async storeGet(id: string, field: string, key: string, call?: CallOptions): Promise<Uint8Array> {
    const reply = await this.#storeRead(id, field, (info, at, store) => storeGetRequest(info, this.where, at, store, key), call);
    if (reply.found !== true || reply.elements?.length !== 1) {
      throw new NotFoundError({ message: `field "${field}" of "${id}" in bucket ${this.where} has no key "${key}". List the keys with storeList`, operation: 'store_get', target: this.where });
    }
    return reply.elements[0] as Uint8Array;
  }

  /** Reads one page of a store field, `limit` (1 to 1000) elements at most; 100 when `limit` is absent. Pass the previous page's `cursor` as `after` to continue. */
  async storeList(id: string, field: string, options?: RingPageOptions, call?: CallOptions): Promise<RingElementPage> {
    return elementPageOf(await this.#storeRead(id, field, (info, at, store) => storeListRequest(info, this.where, at, store, options), call));
  }

  /**
   * One page of a hashStore or btreeStore field that also reads, by key, the document each element key names
   * in the far bucket: one call, one round trip, never a scan. `expand` names the far bucket (or leaves it
   * empty when the field is declared 'of' it); `local` lets a ready copy on the node answer, and the page
   * says which side did in `servedFrom`. A key whose document is gone comes back with `expanded: false`.
   */
  async storeListExpanded(id: string, field: string, options?: RingStoreListExpandedOptions, call?: CallOptions): Promise<RingElementPage> {
    return elementPageOf(await this.#storeRead(id, field, (info, at, store) => storeListExpandedRequest(info, this.where, at, store, options), call));
  }

  /** How many elements a store field holds. */
  async storeCount(id: string, field: string, call?: CallOptions): Promise<number | bigint> {
    return storeCountOf(await this.#storeRead(id, field, (info, at, store) => storeCountRequest(info, this.where, at, store), call), field);
  }

  /** The maintained sum of `elementField` over a store field: 0 for an empty store. The aggregate must be declared on the field when the bucket is created. */
  async sum(id: string, field: string, elementField: string, call?: CallOptions): Promise<number | bigint> {
    return sumOf(await this.#storeRead(id, field, (info, at, store) => sumRequest(info, this.where, at, store, elementField), call), field);
  }

  /** One page of the sums of `elementField` per value of `by`, in by order. The aggregate must be declared on the field when the bucket is created. */
  async sumBy(id: string, field: string, elementField: string, by: string, options?: RingPageOptions, call?: CallOptions): Promise<RingAggregatePage> {
    return aggregatePageOf(await this.#storeRead(id, field, (info, at, store) => sumByRequest(info, this.where, at, store, elementField, by, options), call), field);
  }

  /** One page of the element counts per value of `by`, in by order. The aggregate must be declared on the field when the bucket is created. */
  async countBy(id: string, field: string, by: string, options?: RingPageOptions, call?: CallOptions): Promise<RingAggregatePage> {
    return aggregatePageOf(await this.#storeRead(id, field, (info, at, store) => countByRequest(info, this.where, at, store, by, options), call), field);
  }

  /** Every maintained aggregate a store field keeps and its current value, as one BSON document. */
  async describeStore(id: string, field: string, call?: CallOptions): Promise<Uint8Array> {
    const reply = await this.#storeRead(id, field, (info, at, store) => describeStoreRequest(info, this.where, at, store), call);
    return aggregatePageOf(reply, field).document;
  }

  // ---- leases -------------------------------------------------------------------------------------------

  /**
   * Leases up to `count` messages (1 to 65535) from the fifoStore or lifoStore field of document `id`
   * without removing them. `ack` the lease when they are handled, `release` it to put them back, or let it
   * run out. A store with nothing to lease gives the zero lease id and no messages. A claim is not
   * idempotent: it is sent again by itself once after a refusal made before it took effect, and a claim
   * whose outcome is unknown is retried under the same `requestId` or recovered with `leaseGet`.
   */
  async claim(id: string, field: string, count: number, call?: CallOptions): Promise<RingLease> {
    encodeStringId(id);
    checkClaimCount(count);
    return leaseOf(await this.keyed(call, (info) => leaseWriteRequest(info, this.where, id, field, CLAIM, { count })));
  }

  /** Confirms a lease: its messages are removed for good. `live` of the answer stays false for an ack. */
  async ack(id: string, field: string, lease: Uint8Array, call?: CallOptions): Promise<RingLeaseChange> {
    encodeStringId(id);
    const held = leaseCopy(lease);
    return leaseChangeOf(await this.keyed(call, (info) => leaseWriteRequest(info, this.where, id, field, ACK, { lease: held })));
  }

  /** Gives a lease back: its messages return to the store. `live` says whether the lease was still live. */
  async release(id: string, field: string, lease: Uint8Array, call?: CallOptions): Promise<RingLeaseChange> {
    encodeStringId(id);
    const held = leaseCopy(lease);
    return leaseChangeOf(await this.keyed(call, (info) => leaseWriteRequest(info, this.where, id, field, RELEASE, { lease: held })));
  }

  /** Moves a live lease's deadline to `leaseMs` milliseconds (1000 to 3600000) from now. `live` says whether the lease was still live. */
  async extend(id: string, field: string, lease: Uint8Array, leaseMs: number, call?: CallOptions): Promise<RingLeaseChange> {
    encodeStringId(id);
    const held = leaseCopy(lease);
    checkExtendMs(leaseMs);
    return leaseChangeOf(await this.keyed(call, (info) => leaseWriteRequest(info, this.where, id, field, EXTEND, { lease: held, until: leaseMs })));
  }

  /** Reads the messages a lease still holds, so a client that lost the reply of a claim can recover them. `found` is false when the lease is gone; then claim again. */
  async leaseGet(id: string, field: string, lease: Uint8Array, call?: CallOptions): Promise<RingLeaseRead> {
    encodeStringId(id);
    const held = leaseCopy(lease);
    return leaseReadOf(await this.keyed(call, (info) => leaseGetRequest(info, this.where, id, field, held)));
  }
}

/**
 * A handle on one bucket whose writes queue on a batch: what `bucket.in(batch)` hands back. It is a
 * `RingBucket` whose queuing methods answer nothing — the answer to each is in the `RingBatchResult` that
 * `batch.send()` returns — and it hands out no entity or store handle, because every write on one of those
 * would queue a write it could not answer. Its other methods answer what a `RingBucket` answers; a read is
 * refused when it is called, because a batch carries writes only.
 */
export type RingBatchBucket = Omit<RingBucket, QueuedWrite | 'in' | 'entity' | 'field'> & {
  readonly in: (batch: RingBatch) => RingBatchBucket;
} & { [M in QueuedWrite]: QueuedMethod<RingBucket[M]> };
