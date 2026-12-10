// SPDX-License-Identifier: Apache-2.0
//
// What a call needs to choose a member: the copy set of a slot from the client's view, whether a failed
// send left no byte (so another member may be tried) or may have been read (so only a read goes again), and
// the last reason a member could not be dialled. Pure functions of the view and of an error; the client
// decides what to do with them. The Go driver's ring/view.go and ring/lone.go are the reference.

import { AbortedError, ClientClosedError, ConnectionError, FrameTooLargeError, ProtocolError, RequestTimeoutError } from '../errors.js';
import type { MemberPool } from './pool.js';
import type { RingView } from './view.js';

/** Whether `error` says the connection ended, or the answer never came, after the request may have left this process. */
export function endedAfterSend(error: unknown): boolean {
  return (error instanceof ConnectionError || error instanceof ClientClosedError || error instanceof ProtocolError) && error.writeOutcome !== 'not_applied';
}

/**
 * Whether `error` left no byte of the request on any connection and another member may still be tried: a
 * dial that failed, a member that left, a connection that closed before the frame was written. The caller's
 * own deadline or cancel, a closed client and a frame over the limit are no member's fault, so they are not.
 */
export function neverLeft(error: unknown): boolean {
  if (error instanceof RequestTimeoutError || error instanceof AbortedError || error instanceof ClientClosedError || error instanceof FrameTooLargeError) return false;
  return typeof error === 'object' && error !== null && (error as { writeOutcome?: unknown }).writeOutcome === 'not_applied';
}

/** The replication factor of each database of the view, by name. */
export function replicationFactors(view: RingView): Map<string, number> {
  return new Map(view.topology.databases.map((database) => [database.name, database.rf]));
}

/**
 * The member ids of the copy set of `slot` in a database of replication factor `rf`, best first, with the
 * members the cluster marks down left out: a down member keeps its rank and answers nothing. Empty when the
 * database is not in the view (`rf` undefined).
 */
export function copiesOf(view: RingView, rf: number | undefined, slot: number): string[] {
  if (rf === undefined) return [];
  return view.topology.table.copies(slot, rf).filter((member) => member.state !== 'down').map((member) => member.id);
}

/** The ids of every member of the view, sorted by id as the topology lists them. */
export function memberIds(view: RingView): string[] {
  return view.topology.members.map((member) => member.id);
}

/** The last reason a dial to the member failed, or undefined when none did since a connection was made. */
export function lastDialError(pool: MemberPool): Error | undefined {
  for (const link of pool.links) {
    const failure = link.snapshot().lastDialError;
    if (failure !== undefined) return failure;
  }
  return undefined;
}
