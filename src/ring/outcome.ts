// SPDX-License-Identifier: Apache-2.0
//
// What is known about whether a write was applied, across every attempt of one request id. The
// write_outcome word of an error frame describes the frame it came on, one attempt, not the request:
// a retry whose first attempt applied can meet a hold and answer not_applied, so no single frame's
// word is the request's. A call keeps the least certain word of all its attempts (unknown over
// applied over not_applied; a frame with no member counts as unknown, because an older node says
// nothing), and resends only under that one id.

import { HoardDBError, RequestTimeoutError, AbortedError, type ErrorCode, type ErrorInit, type WriteOutcome } from '../errors.js';
import { refusalOf, withWriteOutcome, type RingError } from './errors.js';
import type { RingWriteOutcome } from './error-frame.js';

/** How little a word claims: not_applied 0, applied 1, and unknown, no word or a word this driver does not know 2. */
export function outcomeRank(word: string | undefined): number {
  if (word === 'not_applied') return 0;
  if (word === 'applied') return 1;
  return 2;
}

const hexOf = (id: Uint8Array): string => Array.from(id, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** The sentence the connection adds to a request that was written and not answered, which an admin call cannot follow. */
const SAME_ID_ADVICE = 'To repeat a write safely, send it again with the same request id.';

/**
 * The failure of a write that may have been applied, with the way to retry it safely. It wraps the
 * failure that left the outcome unknown (`cause`), a refusal of the resend included, and its type is
 * what tells a caller that no further send follows.
 */
export class UnknownOutcomeError extends HoardDBError {
  constructor(cause: unknown, id: Uint8Array, advice?: string) {
    const hex = hexOf(id);
    const text = cause instanceof Error ? cause.message : String(cause);
    const code: ErrorCode = cause instanceof HoardDBError ? cause.code : 'UNAVAILABLE';
    super(code, {
      message: advice ?? `${text}. The write was sent, so the server may or may not have applied it (request id ${hex}). To retry it safely, pass requestId: '${hex}'`,
      wireCode: cause instanceof HoardDBError ? cause.wireCode : null,
      operation: cause instanceof HoardDBError ? cause.operation : 'write',
      requestId: hex,
      writeOutcome: 'unknown',
      cause,
    });
  }
}

/** Whether `error`, or a failure in its chain of causes, is a write already declared unknown. A request that was merely sent and not answered is a wider question, which the connection unit answers. */
export function declaredUnknownOutcome(error: unknown): boolean {
  let at: unknown = error;
  for (let depth = 0; depth < 16 && at !== undefined && at !== null; depth += 1) {
    if (at instanceof UnknownOutcomeError) return true;
    at = at instanceof Error ? at.cause : undefined;
  }
  return false;
}

/**
 * What is known about whether a failed write was applied: the word of the refusal, or `unknown` for a
 * write this driver declared unknown, or the word the driver put on a failure of its own (a connection
 * that ended or an answer that did not come after the request was written is `unknown`, a request that
 * was never written is `not_applied`, and so is the failure of a batch one of whose frames was lost).
 * Undefined when the outcome is not stated (an older server, a read, a refusal whose code is its own
 * contract), and undefined is never "not applied". It finds the answer through wrapping.
 */
export function writeOutcomeOf(error: unknown): WriteOutcome | undefined {
  if (declaredUnknownOutcome(error)) return 'unknown';
  const refusal = refusalOf(error);
  if (refusal !== undefined) return refusal.writeOutcome;
  const word = typeof error === 'object' && error !== null ? (error as { writeOutcome?: unknown }).writeOutcome : undefined;
  return word === 'applied' || word === 'not_applied' || word === 'unknown' ? word : undefined;
}

/** The least certain word seen across the attempts of one request id. A new trail has seen none. */
export class OutcomeTrail {
  word: RingWriteOutcome | undefined;

  /** Adds one attempt's word. */
  note(word: RingWriteOutcome): void {
    if (this.word === undefined || outcomeRank(word) > outcomeRank(this.word)) this.word = word;
  }

  /** Adds the word of `error` when it is the server's answered UNAVAILABLE of a write: an absent member is unknown. */
  noteAnswered(error: unknown): void {
    const refusal = unavailableRefusal(error);
    if (refusal !== undefined) {
      this.note(refusal.writeOutcome ?? 'unknown');
      return;
    }
    // STOPPING is refused before the write is ordered: this attempt wrote nothing, by meaning. It says nothing of an attempt before it, so it can only add not_applied to the trail.
    if (refusalOf(error)?.code === 'STOPPING') this.note('not_applied');
  }
}

function unavailableRefusal(error: unknown): RingError | undefined {
  const refusal = refusalOf(error);
  return refusal?.code === 'UNAVAILABLE' ? refusal : undefined;
}

/**
 * The failure a write hands back when its sends ended on the server's answered UNAVAILABLE, for a
 * request sent under `id`; `trail` holds the words of all its attempts, `error`'s included.
 *
 * - not_applied on every attempt: nothing was written, so the refusal is returned as it came.
 * - applied, or applied and not_applied: the write took its position, so the refusal is returned with
 *   the word applied and is not declared unknown.
 * - unknown on any attempt, or no word (an older node): declared unknown.
 */
export function settleWriteUnavailable(error: unknown, id: Uint8Array, trail: OutcomeTrail): unknown {
  if (declaredUnknownOutcome(error)) return error;
  const refusal = unavailableRefusal(error);
  if (refusal === undefined) return error;
  trail.noteAnswered(error);
  const word = trail.word as RingWriteOutcome;
  if (word === 'not_applied' || word === 'applied') {
    // A refusal that stated no word carries none: it is declared unknown above, never settled to a word it did not say.
    return refusal.writeOutcome === undefined ? new UnknownOutcomeError(error, id) : withWriteOutcome(refusal, word);
  }
  return new UnknownOutcomeError(error, id);
}

/**
 * The failure of an admin command that was written and whose answer did not come before the caller's
 * deadline. The connection's own advice is to send the request again under the same id, which only a
 * keyed write and a user command can do: every other admin command takes no request id of its own, so
 * the way back is to read the cluster's state before running it again. `error` is returned unchanged
 * when it is not that lost answer.
 */
export function withoutRequestIdAdvice(error: unknown, command: string): unknown {
  if (!(error instanceof RequestTimeoutError) && !(error instanceof AbortedError)) return error;
  if (error.writeOutcome !== 'unknown' || !error.message.includes(SAME_ID_ADVICE)) return error;
  const same = error.constructor as new (init: ErrorInit) => HoardDBError;
  // The connection names the opcode, which for RING_ADMIN says nothing of the command: the caller gets the command.
  const at = error.message.indexOf(' (request id ');
  const named = at < 0 ? error.message : `no answer to ${command}${error.message.slice(at)}`;
  return new same({
    message: named.replace(
      SAME_ID_ADVICE,
      `Read the cluster's state back before running it again: ${command} takes no requestId of its own, so a later send cannot be answered from the server's memory of it.`,
    ),
    operation: error.operation,
    ...(error.target === undefined ? {} : { target: error.target }),
    ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    writeOutcome: 'unknown',
  });
}

/**
 * The failure of an admin change that ended on the server's answered UNAVAILABLE: the command was sent,
 * and on the ring that answer does not say whether it was applied. Most admin commands take no request
 * id of their own, so the advice is to read the cluster's state back, as the Go driver's
 * unknownAdminOnUnavailable says.
 */
export function unknownAdminOutcome(cause: unknown, command: string, id: Uint8Array): UnknownOutcomeError {
  const text = cause instanceof Error ? cause.message : String(cause);
  return new UnknownOutcomeError(
    cause,
    id,
    `${text}. The whole command was sent, and UNAVAILABLE on the ring does not say that nothing was written: ${command} may or may not have been applied (request id ${hexOf(id)}). Read the cluster's state back before running it again`,
  );
}

/**
 * The final failure of a write whose attempts under one request id ended on something other than an
 * answered UNAVAILABLE (NO_QUORUM, LEASE_LAPSED, NOT_OWNER, a failed dial): an earlier attempt that
 * left the outcome unknown, or applied, must not be dropped because the last attempt was refused or
 * never sent. A write that said unknown, or an error that is not a refusal after an applied attempt,
 * is declared unknown; a refusal after an applied attempt carries the word applied; with nothing or
 * only not_applied seen, `error` is returned unchanged.
 */
export function foldTrail(error: unknown, id: Uint8Array, trail: OutcomeTrail): unknown {
  if (trail.word === undefined || trail.word === 'not_applied' || declaredUnknownOutcome(error)) return error;
  const refusal = refusalOf(error);
  if (trail.word === 'applied' && refusal !== undefined) return withWriteOutcome(refusal, 'applied');
  return new UnknownOutcomeError(error, id);
}
