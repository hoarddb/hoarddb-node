// SPDX-License-Identifier: Apache-2.0
//
// Which requests may be sent again, after which refusals, and how long to wait: the parts of the
// retry rule that need no network. A request is sent again under the one request id it was first sent
// with, so the owner answers a repeat from its dedupe entry; the table below says which writes that
// holds for. The rule is the Go driver's, written out again, and the tests hold it to the wire's own
// lists of classes, verbs, update operators and admin commands.

import { UPDATE_OPERATOR, VERB, WORDS, WRITE_CLASS } from './constants.js';
import { refusalOf, type RingError } from './errors.js';
import type { RingKeyedRequest, RingWrite } from './keyed.js';
import { declaredUnknownOutcome } from './outcome.js';

/**
 * How a request may be sent again after a refusal that passes by itself. `untilDeadline`: a read, or a
 * write that applies to the same effect or answers that it already landed when sent twice, so it
 * repeats for as long as the caller waits. `once`: a write that applies again when sent twice outside
 * the owner's dedupe window (an increment, a push, a pop, a take, a claim), so it is sent again only
 * where the server has said nothing was written.
 */
export type RepeatKind = 'untilDeadline' | 'once';

/** The first wait after a refusal, and the most any wait reaches. */
export const RETRY_BACKOFF_BASE_MS = 100;
export const RETRY_BACKOFF_MAX_MS = 5000;

const SAME_EFFECT_CLASSES: readonly number[] = [WRITE_CLASS.OpInsert, WRITE_CLASS.OpUpsert, WRITE_CLASS.OpDelete, WRITE_CLASS.OpAck, WRITE_CLASS.OpRelease, WRITE_CLASS.OpExtend];
const SAME_EFFECT_UPDATES: readonly number[] = [UPDATE_OPERATOR.UpdateSet, UPDATE_OPERATOR.UpdateUnset, UPDATE_OPERATOR.UpdateRenameTo];

/** The repeat kind of one write. A class this driver does not know is never assumed safe to repeat. */
export function writeRepeatKind(write: RingWrite): RepeatKind {
  const fields = write.fields ?? [];
  if (SAME_EFFECT_CLASSES.includes(write.class)) return 'untilDeadline';
  if (write.class === WRITE_CLASS.OpStoreVerb) return fields.length === 1 && fields[0]?.verb === VERB.VerbPut ? 'untilDeadline' : 'once';
  if (write.class === WRITE_CLASS.OpUpdate) return fields.every((field) => SAME_EFFECT_UPDATES.includes(field.updateOp ?? 0)) ? 'untilDeadline' : 'once';
  return 'once';
}

/** The repeat kind of one keyed request: a read changes nothing. */
export function keyedRepeatKind(request: RingKeyedRequest): RepeatKind {
  if (request.read !== undefined) return 'untilDeadline';
  return request.write === undefined ? 'once' : writeRepeatKind(request.write);
}

/**
 * `error` as a refusal that a later send may not get, or undefined when it is not one. NO_QUORUM,
 * LEASE_LAPSED, DECL_UNAVAILABLE and STOPPING (a node in a clean stop) are decided at admission, before the request takes effect, so a
 * later send is safe for any request. UNAVAILABLE is not: the server also answers it for a write that
 * is already applied or whose apply failed, so a later send is safe only for a request the owner
 * dedupes (`untilDeadline`), or when the frame says not_applied. A write already declared unknown is
 * never sent again, and no other refusal passes by itself: OWNER_DOWN above all, which a driver must
 * never paper over.
 */
export function passingRefusal(error: unknown, kind: RepeatKind): RingError | undefined {
  if (declaredUnknownOutcome(error)) return undefined;
  const refusal = refusalOf(error);
  if (refusal === undefined) return undefined;
  switch (refusal.code) {
    case 'NO_QUORUM':
    case 'LEASE_LAPSED':
    case 'DECL_UNAVAILABLE':
    case 'STOPPING':
      return refusal;
    case 'UNAVAILABLE':
      return kind === 'untilDeadline' || refusal.writeOutcome === 'not_applied' ? refusal : undefined;
    default:
      return undefined;
  }
}

/** Whether `error` is a refusal that a later send of a request that is safe to repeat (a read, or a deduped write) may not get. */
export function passesByItself(error: unknown): boolean {
  return passingRefusal(error, 'untilDeadline') !== undefined;
}

/**
 * The wait in milliseconds before the next send after `failures` refusals in a row: a random duration
 * below a limit that starts at 100 ms, doubles per refusal and stops at 5 s. `random` is a source in
 * [0, 1), replaceable so a test needs no timer.
 */
export function backoffDelayMs(failures: number, random: () => number = Math.random): number {
  let limit = RETRY_BACKOFF_BASE_MS;
  for (let step = 1; step < failures && limit < RETRY_BACKOFF_MAX_MS; step += 1) limit *= 2;
  return random() * Math.min(limit, RETRY_BACKOFF_MAX_MS);
}

const ADMIN = WORDS.admin_command;

/**
 * Whether a RING_ADMIN command refused with a refusal that passes by itself is sent again under its one
 * request id until the caller's deadline. Reads repeat, and so do the two creates: the server documents
 * both as safe to repeat, and a create of a bucket that exists with the same declaration answers with
 * the existing one. Everything else is sent once and the refusal is the caller's: alter_database could
 * answer "already at N" after an unknown outcome and hide the first result, alter_bucket and drop_bucket
 * wait until their idempotence is stated, the membership verbs change who the cluster is, the seeding
 * verbs act on a node's pull state, finalize cannot be undone, and an account change carries a drop
 * sequence that needs its own decision. A command this driver does not know is never assumed safe.
 */
export function adminRepeats(command: string): boolean {
  return (
    [
      ADMIN.AdminCreateDatabase, ADMIN.AdminCreateBucket, ADMIN.AdminDescribeBucket, ADMIN.AdminShowBuckets, ADMIN.AdminShowDatabases,
      ADMIN.AdminDescribeDatabase, ADMIN.AdminDescribeNode, ADMIN.AdminSeedingStatus, ADMIN.AdminUpgradeStatus, ADMIN.AdminShowUsers,
      ADMIN.AdminDescribeUser, ADMIN.AdminSyncDatabase,
    ] as readonly string[]
  ).includes(command);
}

/**
 * Whether a RING_ADMIN command changes the cluster's state. An answered UNAVAILABLE that ends one of
 * them is declared unknown: the server's own code says that answer does not report whether the change
 * was applied. sync_database changes no state: it only waits for logs to reach disk.
 */
export function adminWrites(command: string): boolean {
  return (
    [
      ADMIN.AdminCreateDatabase, ADMIN.AdminCreateBucket, ADMIN.AdminAlterDatabase, ADMIN.AdminAlterBucket, ADMIN.AdminDropBucket,
      ADMIN.AdminJoin, ADMIN.AdminPromote, ADMIN.AdminLeave, ADMIN.AdminRemoveNode, ADMIN.AdminReplaceNode, ADMIN.AdminSeedingRetry,
      ADMIN.AdminSeedingForget, ADMIN.AdminFinalize, ADMIN.AdminCreateUser, ADMIN.AdminAlterUser, ADMIN.AdminDropUser,
      ADMIN.AdminGrantRole, ADMIN.AdminRevokeRole,
    ] as readonly string[]
  ).includes(command);
}
