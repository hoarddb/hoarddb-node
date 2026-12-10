// SPDX-License-Identifier: Apache-2.0
//
// The reads of one store field and of one document's named fields: the keyed requests they send and the
// pages they answer. The keyed codec writes the bytes; this module builds the request from the bucket's
// header and turns the reply into what a caller reads. The Go driver's docs.go (GetFields, GetExpanded),
// stores.go (PeekKeyed, StoreGet, StoreList, StoreListExpanded, StoreCount) and aggregate.go are the
// reference.

import { READ_CLASS } from './constants.js';
import { decodeDocument } from '../codec/index.js';
import { checkFieldNames } from './canonical.js';
import { isStoreType, type RingBucketInfo } from './describe.js';
import { targetOf } from './document-requests.js';
import { storeField } from './fields.js';
import type { RingAggregateRead, RingKeyedRequest, RingRead } from './keyed.js';
import { ProtocolError } from '../errors.js';
import type { RingReply } from './reply.js';
import type { RingReadOptions, RingExpandSpec } from './options.js';

const NO_PROLOGUE = { epoch: 0, stateSeq: 0, deadlineMs: 0 };
/** The page a store list asks for when the caller names no limit. */
export const DEFAULT_PAGE_LIMIT = 100;
/** The most elements one store list page holds. */
export const MAX_PAGE_LIMIT = 1000;
/** The aggregate kinds a count by, a sum, a sum by and a describe name. */
const AGGREGATE_DESCRIBE = 0;
const AGGREGATE_SUM = 1;
const AGGREGATE_SUM_BY = 2;
const AGGREGATE_COUNT_BY = 3;

/** A page of a store field: the elements, the keys a hash or btree store carries, the priorities a heap carries, and the cursor to the next page. */
export interface RingElementPage {
  elements: Uint8Array[];
  /** The element keys of a hashStore or btreeStore, or the entry ids of a heapStore, one per element; empty for a fifoStore or lifoStore. */
  keys: string[];
  /** The priorities of a heapStore's elements, in the order of `keys`. */
  priorities: (number | bigint)[];
  /** Whether another page follows; pass `cursor` back to read it. */
  more: boolean;
  cursor?: Uint8Array;
  /** The far documents an expanded page read, row for row; absent when the read asked for none. */
  expanded?: Uint8Array[];
  /** `local` or `owner` for an expanded page: which copy answered. */
  servedFrom?: string;
}

/** One page of a store aggregate: the document the owner answered and, for a by form, whether more values follow. */
export interface RingAggregatePage {
  /** The BSON document: `{sum}`, `{values: [...]}` or `{aggregates: [...]}`. */
  document: Uint8Array;
  more: boolean;
  cursor?: Uint8Array;
}

/** How much of a store field one page reads: 100 elements when `limit` is absent. */
export interface RingPageOptions {
  limit?: number;
  /** The previous page's cursor; absent starts at the first element. */
  after?: Uint8Array;
}

/** What an expanded read asks for: the far documents, and whether a ready copy on the node may answer. */
export interface RingExpandedRead {
  /** The scalar fields to return; absent returns every declared scalar. */
  fields?: string[];
  /** The far documents to read, one entry per reference field. */
  expand?: RingExpandSpec[];
  /** Lets a ready copy on the answering node serve the read. */
  local?: boolean;
}

/** What an expanded store page asks for: the page and the far documents its element keys name. */
export interface RingStoreListExpandedOptions extends RingPageOptions {
  /** The far bucket to read the keys of; absent reads the bucket the field is declared `of`. */
  expand?: RingExpandSpec[];
  local?: boolean;
}

/** The page a reply carries. Empty lists, not absent ones, for a page with nothing on it. */
export function elementPageOf(reply: RingReply): RingElementPage {
  const page: RingElementPage = {
    elements: reply.elements ?? [],
    keys: reply.keys ?? [],
    priorities: reply.priorities ?? [],
    more: reply.more === true,
  };
  if (reply.cursor !== undefined) page.cursor = reply.cursor;
  if (reply.expanded !== undefined && reply.expanded.length > 0) page.expanded = reply.expanded;
  if (reply.servedFrom !== undefined) page.servedFrom = reply.servedFrom;
  return page;
}

/** The page an aggregate reply carries: the document, and for a by form the cursor. */
export function aggregatePageOf(reply: RingReply, field: string): RingAggregatePage {
  if (reply.aggregate === undefined || reply.aggregate.length === 0) {
    throw new ProtocolError({
      message: `the server answered an aggregate read of ${field} without a document. Check that the aggregate is declared on the field when the bucket is created`,
      operation: 'aggregate', target: field,
    });
  }
  const page: RingAggregatePage = { document: reply.aggregate, more: reply.more === true };
  if (reply.cursor !== undefined) page.cursor = reply.cursor;
  return page;
}

/** The options a read's trailer carries, or undefined when it asks for neither local nor an expansion. */
function optionsOf(expand: readonly RingExpandSpec[] | undefined, local: boolean | undefined): RingReadOptions | undefined {
  const options: RingReadOptions = {};
  if (local === true) options.local = true;
  if (expand !== undefined && expand.length > 0) options.expand = [...expand];
  return options.local === true || options.expand !== undefined ? options : undefined;
}

/** A get_fields of the named scalars of document `id`. */
export function getFieldsRequest(info: RingBucketInfo, id: string, fields: readonly string[]): RingKeyedRequest {
  checkFieldNames('fields', fields);
  return { prologue: NO_PROLOGUE, read: { class: READ_CLASS.RingClassGetFields, ...targetOf(info, id), fieldNames: [...fields] } };
}

/** The id-directed read of one document, with the far documents `expand` names; `fields` absent returns every declared scalar. */
export function getExpandedRequest(info: RingBucketInfo, id: string, options: RingExpandedRead | undefined): RingKeyedRequest {
  const fields = options?.fields === undefined ? everyScalar(info) : [...options.fields];
  checkFieldNames('fields', fields);
  const read: RingRead = { class: READ_CLASS.RingClassGetFields, ...targetOf(info, id), fieldNames: fields };
  const trailer = optionsOf(options?.expand, options?.local);
  if (trailer !== undefined) read.options = trailer;
  return { prologue: NO_PROLOGUE, read };
}

/** Every declared scalar of a bucket, in field order: no `_id_`, no store. */
export function everyScalar(info: RingBucketInfo): string[] {
  return info.fields.filter((field) => field.name !== '_id_' && !isStoreType(field.type)).map((field) => field.name);
}

/** The page a store list asks for: the caller's limit, or the default of 100 when it names none or 0. */
function pageLimitOf(options: RingPageOptions | undefined): number {
  return options?.limit === undefined || options.limit === 0 ? DEFAULT_PAGE_LIMIT : options.limit;
}

/** A read of one store field, served with the header it was built from. */
function storeRead(info: RingBucketInfo, where: string, id: string, field: string, klass: number, fill: (read: RingRead) => void): RingKeyedRequest {
  const declared = storeField(info, where, field);
  const read: RingRead = { class: klass, ...targetOf(info, id), fieldId: declared.id };
  fill(read);
  return { prologue: NO_PROLOGUE, read };
}

/** A peek of up to `count` elements, next first, without removing them. */
export function peekKeyedRequest(info: RingBucketInfo, where: string, id: string, field: string, count: number): RingKeyedRequest {
  return storeRead(info, where, id, field, READ_CLASS.RingClassPeek, (read) => {
    read.limit = count;
  });
}

/** One element by key, or by entry id in a heap. */
export function storeGetRequest(info: RingBucketInfo, where: string, id: string, field: string, key: string): RingKeyedRequest {
  return storeRead(info, where, id, field, READ_CLASS.RingClassStoreGet, (read) => {
    read.key = key;
  });
}

/** One page of a store field: `limit` absent means 100. */
export function storeListRequest(info: RingBucketInfo, where: string, id: string, field: string, options: RingPageOptions | undefined): RingKeyedRequest {
  return storeRead(info, where, id, field, READ_CLASS.RingClassStoreList, (read) => {
    read.limit = pageLimitOf(options);
    if (options?.after !== undefined) read.after = options.after;
  });
}

/** One page of a store field with the far documents its element keys name. */
export function storeListExpandedRequest(info: RingBucketInfo, where: string, id: string, field: string, options: RingStoreListExpandedOptions | undefined): RingKeyedRequest {
  const trailer = optionsOf(options?.expand, options?.local);
  return storeRead(info, where, id, field, READ_CLASS.RingClassStoreList, (read) => {
    read.limit = pageLimitOf(options);
    if (options?.after !== undefined) read.after = options.after;
    if (trailer !== undefined) read.options = trailer;
  });
}

/** How many elements a store field holds. */
export function storeCountRequest(info: RingBucketInfo, where: string, id: string, field: string): RingKeyedRequest {
  return storeRead(info, where, id, field, READ_CLASS.RingClassStoreCount, () => undefined);
}

/** How many elements a store holds, or the count the reply carries; an answer with no count is refused. */
export function storeCountOf(reply: RingReply, field: string): number | bigint {
  if (reply.count === undefined) {
    throw new ProtocolError({ message: `the server answered a store count of ${field} without a count`, operation: 'store_count', target: field });
  }
  return reply.count;
}

/** One page of a maintained aggregate of a store field. */
export function aggregateRequest(
  info: RingBucketInfo, where: string, id: string, field: string, aggregate: RingAggregateRead, options: RingPageOptions | undefined,
): RingKeyedRequest {
  return storeRead(info, where, id, field, READ_CLASS.RingClassAggregate, (read) => {
    read.aggregate = aggregate;
    read.limit = options?.limit ?? 0;
    if (options?.after !== undefined) read.after = options.after;
  });
}

/** The sum of `elementField` over a store field, 0 for an empty one. */
export function sumRequest(info: RingBucketInfo, where: string, id: string, field: string, elementField: string): RingKeyedRequest {
  return aggregateRequest(info, where, id, field, { kind: AGGREGATE_SUM, field: elementField, by: '' }, undefined);
}

/** The number a sum answers: a whole number, a bigint when it is wider than one, or a double. An answer with no number is refused. */
export function sumOf(reply: RingReply, field: string): number | bigint {
  const sum = decodeDocument(aggregatePageOf(reply, field).document, 'safe')['sum'];
  if (typeof sum !== 'number' && typeof sum !== 'bigint') {
    throw new ProtocolError({
      message: `the sum answer of ${field} carries no number. Declare the aggregate as a sum of an int or a double element field when the bucket is created`,
      operation: 'sum', target: field,
    });
  }
  return sum;
}

/** The sums of `elementField` per value of `by`, in by order. */
export function sumByRequest(info: RingBucketInfo, where: string, id: string, field: string, elementField: string, by: string, options: RingPageOptions | undefined): RingKeyedRequest {
  return aggregateRequest(info, where, id, field, { kind: AGGREGATE_SUM_BY, field: elementField, by }, options);
}

/** The element counts per value of `by`, in by order. */
export function countByRequest(info: RingBucketInfo, where: string, id: string, field: string, by: string, options: RingPageOptions | undefined): RingKeyedRequest {
  return aggregateRequest(info, where, id, field, { kind: AGGREGATE_COUNT_BY, field: '', by }, options);
}

/** Every aggregate a store field keeps and its current value. */
export function describeStoreRequest(info: RingBucketInfo, where: string, id: string, field: string): RingKeyedRequest {
  return aggregateRequest(info, where, id, field, { kind: AGGREGATE_DESCRIBE, field: '', by: '' }, undefined);
}
