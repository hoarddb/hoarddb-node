// SPDX-License-Identifier: Apache-2.0
//
// The one rule for a failed send. Nothing else in the package inspects a dial or a write error to decide a
// retry, a backoff or a member's status. This is the Go driver's table (clients/go/ring/failure.go) and the
// rows of it that are about a dial live here as code; the rows that are about a write are the behaviour of
// the connection (connection.ts) and the link (pool.ts), and test/unit/ring-failure.test.ts holds every row.
//
//   What happened                              Bytes    Connection   Backoff of the link          Member's status             The call
//   -----------------------------------------  -------  -----------  ---------------------------  --------------------------  ---------------------------
//   The caller's deadline or abort came        none     kept         none                         unchanged                   fails, "not sent"
//   before the write (waiting for its turn)
//   The frame is over the size limit           none     kept         none                         unchanged                   fails, "not sent"
//   The socket write failed, or took longer    unknown  ended        advances if the connection   see "ended" below           fails; outcome unknown
//   than the stall bound                                             was never answered
//   The connection ended while the call        all      ended        advances if never answered   see "ended" below           fails; outcome unknown
//   waited (read error, server closed it)
//   No answer before the caller's deadline     all      kept         none                         unchanged                   fails; outcome unknown
//   The server answered with a refusal         all      kept,        reset                        reachable                   the refusal is returned
//   (any ring error)                                    proven
//   A dial was cut off by the caller's own     none     none         none                         unchanged                   fails
//   deadline or abort
//   A dial failed: refused, timed out, reset   none     none         advances                     dead, if no link of the     fails, or uses another
//   during the login, a TLS failure that is                                                       member is up                open link
//   not a trust failure
//   A dial was refused for the server's cap    none     none         held 30 s                    capped, if no link of the   as above
//   (TooManyConnectionsError)                                                                     member is up
//   A dial failed the trust check              none     none         held 30 s                    untrusted, if no link of    as above
//   (TlsTrustError)                                                                               the member is up; cleared
//                                                                                                 only by a dial that succeeds
//   The login was rejected or the login ended  none     none         n/a                          n/a: final for the client   every later call returns it
//   (credentials, exchange, protocol mismatch,
//   a password that changed, a server that
//   could not prove itself)
//   The login waits (a node with another salt  none     none         advances                     unchanged                   fails, or uses another
//   within the grace, or the hold after                                                                                       open link
//   RATE_LIMITED)
//   The server revoked the connection's login  all      ended        none                         unchanged                   sent once more on a new
//   (NOT_AUTHENTICATED, code 0x0C)                                                                                            connection; a second
//                                                                                                                             refusal is returned
//
// "Ended" changes no status by itself: a member becomes dead only when a dial has failed and no link to it is
// up. So a connection that drops costs one redial before the member is given up.

import { TlsTrustError } from '../errors.js';
import { TooManyConnectionsError } from './connection.js';
import { LaggingNodeError, LoginEndedError, LoginHoldingOffError, LoginRefusedError, PasswordChangedError, ServerProofError } from './login.js';

/** What this client knows about reaching one member. It is the client's own view and says nothing of what the cluster thinks of the member. */
export type MemberStatus = 'reachable' | 'dead' | 'capped' | 'untrusted';

/** What a failed dial means for the link's backoff and the member's status. */
export type DialFailure =
  /** Every failure that says the member could not be reached. */
  | 'failed'
  /** A dial the caller's own deadline or abort ended: it says nothing about the member. */
  | 'callerGaveUp'
  /** A login the server refused, which is final for the whole client. */
  | 'rejected'
  /** The server's per-address connection limit. */
  | 'capped'
  /** A server whose key failed the trust check. */
  | 'untrusted'
  /** A login that failed for a reason that is not the member's: a node that has not applied the account's latest change, or the hold after RATE_LIMITED. */
  | 'loginWaits';

/** The AUTH_FAIL reasons that end the login: credentials, protocol mismatch, exchange. The same keys would be refused again. */
const LOGIN_ENDING_REASONS: ReadonlySet<number> = new Set([1, 5, 9]);

function endsTheLogin(error: unknown): boolean {
  return error instanceof PasswordChangedError || error instanceof ServerProofError || error instanceof LoginEndedError
    || (error instanceof LoginRefusedError && LOGIN_ENDING_REASONS.has(error.authFailCode));
}

/**
 * What the error of a failed dial means, by its class and never by its text, so the backoff, the member's
 * status and the call all read the same answer. `callerGaveUp` is true when the caller's own deadline or
 * abort has come by the time the dial returned. An answer the server or the trust check gave is believed even
 * when the caller gave up in the same instant; only a failure with no such answer is put down to the caller.
 */
export function classifyDial(error: unknown, callerGaveUp: boolean): DialFailure {
  if (endsTheLogin(error)) return 'rejected';
  if (error instanceof LoginHoldingOffError || error instanceof LaggingNodeError) return 'loginWaits';
  if (error instanceof TooManyConnectionsError) return 'capped';
  if (error instanceof TlsTrustError) return 'untrusted';
  return callerGaveUp ? 'callerGaveUp' : 'failed';
}

/** What a failed dial does. `ladder` is the link's next redial: it advances the ladder, is held for the cap hold, or is left alone. */
export interface DialRule {
  ladder: 'advances' | 'held' | 'none';
  /** The member's status after the dial, when no link of the member is up; 'unchanged' leaves it as it is. */
  status: MemberStatus | 'unchanged';
  /** The login was rejected: every later call of the client returns the rejection and nothing is dialled again. */
  final: boolean;
}

const RULES: Readonly<Record<DialFailure, DialRule>> = {
  failed: { ladder: 'advances', status: 'dead', final: false },
  callerGaveUp: { ladder: 'none', status: 'unchanged', final: false },
  rejected: { ladder: 'none', status: 'unchanged', final: true },
  // Neither says the connection is broken, so the ladder is left alone: the slot is held. A full server is asked again then; a key that is not pinned stays refused until the options change, and asking sooner is noise.
  capped: { ladder: 'held', status: 'capped', final: false },
  untrusted: { ladder: 'held', status: 'untrusted', final: false },
  loginWaits: { ladder: 'advances', status: 'unchanged', final: false },
};

export function dialRule(kind: DialFailure): DialRule {
  return RULES[kind];
}
