// SPDX-License-Identifier: Apache-2.0
//
// The types of the document and store methods of a RingBucket: what a write answers with, the changes an
// update names, and the options a guarded write takes. The requests themselves are built in
// document-requests.ts and store-requests.ts.

import type { CallOptions } from './client.js';

/** The scalar fields of one document, by declared field name. A store field is not a member of one. */
export type RingDoc = Record<string, unknown>;

/**
 * The changes of one update statement. Each member is an object of field name to operand, except `unset`
 * (field names) and `rename` (field name to the declared field it moves to). A field is named by at most
 * one operation, and all of it applies in one write or none of it does.
 */
export interface RingUpdate {
  /** Replaces the value of each field. */
  set?: Record<string, unknown>;
  /** Removes each field. */
  unset?: string[];
  /** Adds a number to each field; a missing field takes the amount. */
  inc?: Record<string, unknown>;
  /** Multiplies each field; a missing field takes zero of the factor's type. */
  mul?: Record<string, unknown>;
  /** Keeps the smaller of the stored value and the operand. */
  min?: Record<string, unknown>;
  /** Keeps the larger of the stored value and the operand. */
  max?: Record<string, unknown>;
  /** Appends one value to each array field. */
  push?: Record<string, unknown>;
  /** Appends one value to each array field unless an equal one is there. */
  addToSet?: Record<string, unknown>;
  /** Moves the value of each field into the declared field named by its string. */
  rename?: Record<string, string>;
}

/** What an update or a delete takes besides the call's own options. */
export interface RingWriteOptions extends CallOptions {
  /** Applies the write only while each named scalar field holds this value (1 to 16 fields). */
  if?: Record<string, unknown>;
  /** Sends the document back: `after` the write (an update only) or `before` it. */
  return?: 'after' | 'before';
}

/** What an insert or an upsert takes: the call's options, and no guard and no return, which they refuse. */
export type RingWholeWriteOptions = CallOptions & { if?: never; return?: never };

/** What one write answered. */
export interface RingWriteResult {
  /** `applied`, `applied_degraded`, `not_applied` or `unknown`, as the owner said it. */
  outcome?: string;
  /** How many copies confirmed the write. */
  copies?: number;
  /** The log position of the write, `epoch:seq`. */
  position?: string;
  /** The owner answered from its record of an earlier send of the same request id. */
  deduped: boolean;
  /** A guard held the write back. `reason` and `guardField` say why. */
  notApplied: boolean;
  reason?: string;
  guardField?: string;
  /** The document a `return` asked for, as BSON bytes. */
  document?: Uint8Array;
  documentTruncated: boolean;
}

/** An element an `incAfter` answers with, and the write's result. */
export interface RingIncAfter {
  /** The element as it stands after the add, as BSON bytes. */
  element?: Uint8Array;
  result: RingWriteResult;
}
