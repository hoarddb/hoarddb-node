// SPDX-License-Identifier: Apache-2.0
//
// The reply shapes the shared error vocabulary carries: what an ack, a release and a requeue or
// discard said, and whether the lease it names is still held. The classes in errors.ts that a refusal
// of those calls raises hold one of these, so the file stays while the calls it describes do not.
// This file imports nothing from node:* and nothing that does, so the declarations a consumer reads
// need nothing but the language.

/**
 * Where a lease stands after an ack, release or extend. A word a newer server adds arrives unchanged
 * instead of failing the call.
 */
export type LeaseState = 'acked' | 'released' | 'extended' | 'expired' | 'unknown' | (string & {});

/** What an ack did. Counts the server left out are 0. */
export interface AckResult {
  readonly state: LeaseState;
  /** Entries removed. */
  readonly acked: number;
  /** Ids that named nothing the lease holds. */
  readonly missing: number;
  /** Entries still under the lease. */
  readonly remaining: number;
  /** The server's sentence, set when the lease was unknown or expired. */
  readonly message: string;
}

/** What a release did. */
export interface ReleaseResult {
  readonly state: LeaseState;
  /** Entries that went back to the queue at once. */
  readonly released: number;
  readonly message: string;
}

/** One dead entry a requeue left where it was, and why. */
export interface DeadRefusal {
  readonly deadId: string;
  readonly message: string;
}

/** What a requeue or discard did. */
export interface DeadMoveResult {
  /** Entries that moved. */
  readonly done: number;
  /** Entries still on the dead list after an `all` request. */
  readonly left: number;
  /** The entries that stayed, for example a heap element whose key a live element holds. */
  readonly refused: DeadRefusal[];
  readonly message: string;
}
