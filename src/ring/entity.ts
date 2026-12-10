// SPDX-License-Identifier: Apache-2.0
//
// Handles on one document and on one of its stores. A handle holds a bucket and an id (and a field) and sends
// nothing until a method is called; each method sends the frame the RingBucket method of the same name
// sends, and returns its answer and its errors unchanged. `ada.store('Purchases').push(x)` is
// `users.push('ada', 'Purchases', x)`. The Go driver's Entity and Store (clients/go/ring/entity.go) are the
// reference. No per-bucket cost: a handle is two or three references, made per use and never kept.

import type { CallOptions } from './client.js';
import type { RingBucket } from './bucket.js';
import type { RingLease, RingLeaseChange, RingLeaseRead } from './lease.js';
import type { RingAggregatePage, RingElementPage, RingExpandedRead, RingPageOptions, RingStoreListExpandedOptions } from './read-requests.js';
import type { RingHeapEntry, RingKeyedEntry } from './store-requests.js';
import type { RingDoc, RingIncAfter, RingUpdate, RingWholeWriteOptions, RingWriteOptions, RingWriteResult } from './docs.js';

/** One document of a bucket: the thing the data is about (a user, an order, a device). */
export class RingEntity {
  readonly bucket: RingBucket;
  readonly id: string;

  constructor(bucket: RingBucket, id: string) {
    this.bucket = bucket;
    this.id = id;
  }

  /** The handle for this document's store field `field`. It sends nothing. */
  store(field: string): RingStore {
    return new RingStore(this.bucket, this.id, field);
  }

  /** Reads the document as stored (its scalar fields, not its stores). A missing document is a NotFoundError. See RingBucket.get. */
  get(call?: CallOptions): Promise<Uint8Array> {
    return this.bucket.get(this.id, call);
  }

  /** Reads only `_id_` and the named scalar fields. See RingBucket.getFields. */
  getFields(fields: readonly string[], call?: CallOptions): Promise<Uint8Array> {
    return this.bucket.getFields(this.id, fields, call);
  }

  /** Reads the document with the documents its fields point at, in one call. See RingBucket.getExpanded. */
  getExpanded(options?: RingExpandedRead, call?: CallOptions): Promise<{ document: Uint8Array; expanded?: Uint8Array }> {
    return this.bucket.getExpanded(this.id, options, call);
  }

  /** Creates the document with the given scalar fields. A document that exists is an error. See RingBucket.insert. */
  insert(doc: RingDoc, call?: RingWholeWriteOptions): Promise<RingWriteResult> {
    return this.bucket.insert(this.id, doc, call);
  }

  /** Creates the document or replaces its scalar fields; its stores are kept. See RingBucket.upsert. */
  upsert(doc: RingDoc, call?: RingWholeWriteOptions): Promise<RingWriteResult> {
    return this.bucket.upsert(this.id, doc, call);
  }

  /** Changes scalar fields of the document, which must exist. See RingBucket.update. */
  update(change: RingUpdate, options?: RingWriteOptions): Promise<RingWriteResult> {
    return this.bucket.update(this.id, change, options);
  }

  /** Removes the document and the stores it carries. See RingBucket.delete. */
  delete(options?: RingWriteOptions): Promise<RingWriteResult> {
    return this.bucket.delete(this.id, options);
  }
}

/** One store field of one document: that document's own queue, stack, map, ordered map or heap, of the type the bucket declares for the field. */
export class RingStore {
  readonly bucket: RingBucket;
  readonly id: string;
  readonly field: string;

  constructor(bucket: RingBucket, id: string, field: string) {
    this.bucket = bucket;
    this.id = id;
    this.field = field;
  }

  /** Appends an element to a fifoStore or lifoStore. See RingBucket.push. */
  push(element: unknown, call?: CallOptions): Promise<RingWriteResult> {
    return this.bucket.push(this.id, this.field, element, call);
  }

  /** Adds an element to a heapStore under `entryId` and `priority`. See RingBucket.pushHeap. */
  pushHeap(entryId: string, priority: number | bigint, element: unknown, call?: CallOptions): Promise<RingWriteResult> {
    return this.bucket.pushHeap(this.id, this.field, entryId, priority, element, call);
  }

  /** Appends elements, in order, to a fifoStore or lifoStore, all or none. See RingBucket.pushMany. */
  pushMany(elements: readonly unknown[], call?: CallOptions): Promise<RingWriteResult> {
    return this.bucket.pushMany(this.id, this.field, elements, call);
  }

  /** Adds entries to a heapStore, all or none. See RingBucket.pushHeapMany. */
  pushHeapMany(entries: readonly RingHeapEntry[], call?: CallOptions): Promise<RingWriteResult> {
    return this.bucket.pushHeapMany(this.id, this.field, entries, call);
  }

  /** Stores each element under its key in a hashStore or btreeStore, all or none. See RingBucket.putMany. */
  putMany(entries: readonly RingKeyedEntry[], call?: CallOptions): Promise<RingWriteResult> {
    return this.bucket.putMany(this.id, this.field, entries, call);
  }

  /** Stores an element under `key` in a hashStore or btreeStore. See RingBucket.put. */
  put(key: string, element: unknown, call?: CallOptions): Promise<RingWriteResult> {
    return this.bucket.put(this.id, this.field, key, element, call);
  }

  /** Adds to the numbers of the element under `key` in a hashStore or btreeStore. See RingBucket.inc. */
  inc(key: string, increments: Record<string, unknown>, call?: CallOptions): Promise<RingWriteResult> {
    return this.bucket.inc(this.id, this.field, key, increments, call);
  }

  /** `inc` that also returns the element as it stands after the add. See RingBucket.incAfter. */
  incAfter(key: string, increments: Record<string, unknown>, call?: CallOptions): Promise<RingIncAfter> {
    return this.bucket.incAfter(this.id, this.field, key, increments, call);
  }

  /** Removes and returns the next element of a fifoStore or lifoStore. An empty store is a NotFoundError. See RingBucket.pop. */
  pop(call?: CallOptions): Promise<Uint8Array> {
    return this.bucket.pop(this.id, this.field, call);
  }

  /** Removes and returns up to `n` elements (1 to 100). An empty store gives an empty list. See RingBucket.popN. */
  popN(n: number, call?: CallOptions): Promise<Uint8Array[]> {
    return this.bucket.popN(this.id, this.field, n, call);
  }

  /** Removes and returns the element under `key` in a hashStore or btreeStore. An absent key is a NotFoundError. See RingBucket.take. */
  take(key: string, call?: CallOptions): Promise<Uint8Array> {
    return this.bucket.take(this.id, this.field, key, call);
  }

  /** Reads up to `count` elements without removing them, with the entry ids and priorities of a heap. See RingBucket.peekKeyed. */
  peekKeyed(count: number, call?: CallOptions): Promise<RingElementPage> {
    return this.bucket.peekKeyed(this.id, this.field, count, call);
  }

  /** Reads the element under `key` without removing it; an absent key is a NotFoundError. See RingBucket.storeGet. */
  get(key: string, call?: CallOptions): Promise<Uint8Array> {
    return this.bucket.storeGet(this.id, this.field, key, call);
  }

  /** Reads one page of the store. See RingBucket.storeList. */
  list(options?: RingPageOptions, call?: CallOptions): Promise<RingElementPage> {
    return this.bucket.storeList(this.id, this.field, options, call);
  }

  /** Reads one page of the store with the documents its element keys name. See RingBucket.storeListExpanded. */
  listExpanded(options?: RingStoreListExpandedOptions, call?: CallOptions): Promise<RingElementPage> {
    return this.bucket.storeListExpanded(this.id, this.field, options, call);
  }

  /** How many elements the store holds. See RingBucket.storeCount. */
  count(call?: CallOptions): Promise<number | bigint> {
    return this.bucket.storeCount(this.id, this.field, call);
  }

  /** The maintained sum of `elementField` over the store: 0 for an empty one. See RingBucket.sum. */
  sum(elementField: string, call?: CallOptions): Promise<number | bigint> {
    return this.bucket.sum(this.id, this.field, elementField, call);
  }

  /** One page of the sums per value of `by`. See RingBucket.sumBy. */
  sumBy(elementField: string, by: string, options?: RingPageOptions, call?: CallOptions): Promise<RingAggregatePage> {
    return this.bucket.sumBy(this.id, this.field, elementField, by, options, call);
  }

  /** One page of the element counts per value of `by`. See RingBucket.countBy. */
  countBy(by: string, options?: RingPageOptions, call?: CallOptions): Promise<RingAggregatePage> {
    return this.bucket.countBy(this.id, this.field, by, options, call);
  }

  /** Every aggregate the store keeps and its current value. See RingBucket.describeStore. */
  describe(call?: CallOptions): Promise<Uint8Array> {
    return this.bucket.describeStore(this.id, this.field, call);
  }

  /** Leases up to `count` messages (1 to 65535) without removing them. See RingBucket.claim. */
  claim(count: number, call?: CallOptions): Promise<RingLease> {
    return this.bucket.claim(this.id, this.field, count, call);
  }

  /** Confirms a lease: its messages are removed for good. See RingBucket.ack. */
  ack(lease: Uint8Array, call?: CallOptions): Promise<RingLeaseChange> {
    return this.bucket.ack(this.id, this.field, lease, call);
  }

  /** Gives a lease back: its messages return to the store. See RingBucket.release. */
  release(lease: Uint8Array, call?: CallOptions): Promise<RingLeaseChange> {
    return this.bucket.release(this.id, this.field, lease, call);
  }

  /** Moves a live lease's deadline to `leaseMs` milliseconds (1000 to 3600000) from now. See RingBucket.extend. */
  extend(lease: Uint8Array, leaseMs: number, call?: CallOptions): Promise<RingLeaseChange> {
    return this.bucket.extend(this.id, this.field, lease, leaseMs, call);
  }

  /** Reads the messages a lease still holds. See RingBucket.leaseGet. */
  leaseGet(lease: Uint8Array, call?: CallOptions): Promise<RingLeaseRead> {
    return this.bucket.leaseGet(this.id, this.field, lease, call);
  }
}
