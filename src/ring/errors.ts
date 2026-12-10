// SPDX-License-Identifier: Apache-2.0
//
// What a refusal from a ring node is to a caller: one RingError with the wire code, the server's text
// (which names the fix), the structured detail of the codes that define one, and for a keyed write
// what the server said about whether it was applied. Each code the wire registers from 0x12 to 0x2C
// has a class of its own (DocumentExistsRingError for 0x12 is distinct from the DocumentExistsError of the
// earlier opcodes, which carries no detail or ring code), so `instanceof` can tell a caller to refresh and resend (NotOwnerError)
// from one to stop (DocumentExistsError); the eight codes older than that (not found, permission
// denied, invalid argument, unavailable, too large, field type, conflict) are RingError with their
// name in `code`. A code this driver does not list is a RingError named UNKNOWN(n).

import { HoardDBError, type ErrorCode, type ErrorInit } from '../errors.js';
import { CODES } from './constants.js';
import { decodeRingErrorFrame, ringCodeName, type RingErrorDetail, type RingWriteOutcome } from './error-frame.js';

/**
 * How a caller should treat a code. This is the driver's grouping and is not on the wire: `moved` and
 * `unavailable` refusals pass by themselves, `schema` asks for the declaration again, and the rest
 * are final.
 */
export type RingErrorClass =
  | 'not_found'
  | 'exists'
  | 'permission'
  | 'invalid'
  | 'too_large'
  | 'unavailable'
  | 'moved'
  | 'schema'
  | 'conflict'
  | 'cluster'
  | 'corrupt';

/** The class of every code the wire registers. A code added to the wire without a line here fails the tests. */
export const RING_ERROR_CLASS: Readonly<Record<string, RingErrorClass>> = {
  NOT_FOUND: 'not_found',
  PERMISSION_DENIED: 'permission',
  INVALID_ARGUMENT: 'invalid',
  UNAVAILABLE: 'unavailable',
  RESULT_TOO_LARGE: 'too_large',
  FIELD_TYPE: 'invalid',
  DOCUMENT_EXISTS: 'exists',
  NOT_OWNER: 'moved',
  STALE_EPOCH: 'moved',
  OWNER_DOWN: 'unavailable',
  NO_QUORUM: 'unavailable',
  RF_UNSUPPORTED: 'invalid',
  LEASE_LAPSED: 'unavailable',
  EPOCH_FENCED: 'cluster',
  SEQ_GAP: 'cluster',
  LOG_BELOW_HORIZON: 'cluster',
  STATE_MOVED: 'conflict',
  CONFLICT: 'conflict',
  CLUSTER_MISMATCH: 'cluster',
  NOT_A_DATA_NODE: 'cluster',
  SCHEMA_NOT_CURRENT: 'schema',
  BUCKET_DROPPING: 'unavailable',
  DECL_UNAVAILABLE: 'unavailable',
  BUCKET_EXISTS: 'exists',
  RESERVED_NAME: 'invalid',
  BUCKET_ID_COLLISION: 'conflict',
  SEED_NOT_HELD: 'conflict',
  REPLACE_TARGET_HAS_DATA: 'conflict',
  MINT_FAILED: 'unavailable',
  CORRUPT_KEY: 'corrupt',
  SEED_HELD: 'conflict',
  USER_EXISTS: 'exists',
  STOPPING: 'unavailable',
};

/** What one refusal from a ring node carries beyond the base sentinels. */
export interface RingErrorInit extends Omit<ErrorInit, 'wireCode'> {
  /** The number the server sent. */
  ringCode: number;
  detail?: RingErrorDetail;
}

/** A refusal from a ring node. */
export class RingError extends HoardDBError {
  /** The code the wire sent, as a number. */
  readonly ringCode: number;
  readonly detail?: RingErrorDetail;

  constructor(code: ErrorCode, init: RingErrorInit) {
    super(code, { ...init, wireCode: init.ringCode });
    this.ringCode = init.ringCode;
    this.detail = init.detail;
  }

  /** How a caller should treat this refusal, or undefined for a code this driver does not list. */
  get errorClass(): RingErrorClass | undefined {
    return RING_ERROR_CLASS[this.code];
  }
}

type RingErrorConstructor = new (init: RingErrorInit) => RingError;

export class DocumentExistsRingError extends RingError { constructor(init: RingErrorInit) { super('DOCUMENT_EXISTS', init); } }
export class NotOwnerError extends RingError { constructor(init: RingErrorInit) { super('NOT_OWNER', init); } }
export class StaleEpochError extends RingError { constructor(init: RingErrorInit) { super('STALE_EPOCH', init); } }
export class OwnerDownError extends RingError { constructor(init: RingErrorInit) { super('OWNER_DOWN', init); } }
export class NoQuorumError extends RingError { constructor(init: RingErrorInit) { super('NO_QUORUM', init); } }
export class RfUnsupportedError extends RingError { constructor(init: RingErrorInit) { super('RF_UNSUPPORTED', init); } }
export class LeaseLapsedError extends RingError { constructor(init: RingErrorInit) { super('LEASE_LAPSED', init); } }
export class EpochFencedError extends RingError { constructor(init: RingErrorInit) { super('EPOCH_FENCED', init); } }
export class SeqGapError extends RingError { constructor(init: RingErrorInit) { super('SEQ_GAP', init); } }
export class LogBelowHorizonError extends RingError { constructor(init: RingErrorInit) { super('LOG_BELOW_HORIZON', init); } }
export class StateMovedError extends RingError { constructor(init: RingErrorInit) { super('STATE_MOVED', init); } }
export class ClusterMismatchError extends RingError { constructor(init: RingErrorInit) { super('CLUSTER_MISMATCH', init); } }
export class NotADataNodeError extends RingError { constructor(init: RingErrorInit) { super('NOT_A_DATA_NODE', init); } }
export class SchemaNotCurrentError extends RingError { constructor(init: RingErrorInit) { super('SCHEMA_NOT_CURRENT', init); } }
export class BucketDroppingError extends RingError { constructor(init: RingErrorInit) { super('BUCKET_DROPPING', init); } }
export class DeclUnavailableError extends RingError { constructor(init: RingErrorInit) { super('DECL_UNAVAILABLE', init); } }
export class BucketExistsError extends RingError { constructor(init: RingErrorInit) { super('BUCKET_EXISTS', init); } }
export class ReservedNameError extends RingError { constructor(init: RingErrorInit) { super('RESERVED_NAME', init); } }
export class BucketIdCollisionError extends RingError { constructor(init: RingErrorInit) { super('BUCKET_ID_COLLISION', init); } }
export class SeedNotHeldError extends RingError { constructor(init: RingErrorInit) { super('SEED_NOT_HELD', init); } }
export class ReplaceTargetHasDataError extends RingError { constructor(init: RingErrorInit) { super('REPLACE_TARGET_HAS_DATA', init); } }
export class MintFailedError extends RingError { constructor(init: RingErrorInit) { super('MINT_FAILED', init); } }
export class CorruptKeyError extends RingError { constructor(init: RingErrorInit) { super('CORRUPT_KEY', init); } }
export class SeedHeldError extends RingError { constructor(init: RingErrorInit) { super('SEED_HELD', init); } }
export class UserExistsError extends RingError { constructor(init: RingErrorInit) { super('USER_EXISTS', init); } }
export class StoppingError extends RingError { constructor(init: RingErrorInit) { super('STOPPING', init); } }

/** The registered code names that have a class of their own from 0x13 on; 0x12 is DocumentExistsRingError, picked in ringErrorOf. */
const CLASS_OF_CODE: Readonly<Record<string, RingErrorConstructor>> = {
  NOT_OWNER: NotOwnerError,
  STALE_EPOCH: StaleEpochError,
  OWNER_DOWN: OwnerDownError,
  NO_QUORUM: NoQuorumError,
  RF_UNSUPPORTED: RfUnsupportedError,
  LEASE_LAPSED: LeaseLapsedError,
  EPOCH_FENCED: EpochFencedError,
  SEQ_GAP: SeqGapError,
  LOG_BELOW_HORIZON: LogBelowHorizonError,
  STATE_MOVED: StateMovedError,
  CLUSTER_MISMATCH: ClusterMismatchError,
  NOT_A_DATA_NODE: NotADataNodeError,
  SCHEMA_NOT_CURRENT: SchemaNotCurrentError,
  BUCKET_DROPPING: BucketDroppingError,
  DECL_UNAVAILABLE: DeclUnavailableError,
  BUCKET_EXISTS: BucketExistsError,
  RESERVED_NAME: ReservedNameError,
  BUCKET_ID_COLLISION: BucketIdCollisionError,
  SEED_NOT_HELD: SeedNotHeldError,
  REPLACE_TARGET_HAS_DATA: ReplaceTargetHasDataError,
  MINT_FAILED: MintFailedError,
  CORRUPT_KEY: CorruptKeyError,
  SEED_HELD: SeedHeldError,
  USER_EXISTS: UserExistsError,
  STOPPING: StoppingError,
};

/** The wire code of every class above, so a test can hold each to its number. */
export const RING_CLASS_CODES: readonly string[] = Object.keys(CLASS_OF_CODE);

/** The refusal for a code number: its class, or a RingError named by the code (UNKNOWN(n) when this driver does not list it). */
export function ringErrorOf(init: RingErrorInit): RingError {
  const name = ringCodeName(init.ringCode);
  if (name === undefined) return new RingError(`UNKNOWN(${init.ringCode})`, init);
  const subclass = CLASS_OF_CODE[name];
  if (subclass !== undefined) return new subclass(init);
  if (name === 'DOCUMENT_EXISTS') return new DocumentExistsRingError(init);
  return new RingError(name as ErrorCode, init);
}

/** What the caller was doing: a keyed write, a batch operation or a create is the only call whose write_outcome is read. */
export interface RingErrorContext {
  operation: string;
  target?: string;
  requestId?: string;
  /** True for a keyed write, a batch operation or a create (create_database, create_bucket); the Go driver's adminCreateReadsOutcome. */
  write?: boolean;
}

/**
 * Decodes the payload of an ERROR frame into the refusal a caller sees. write_outcome is read only
 * for a keyed write, a batch operation or a create, and then only on UNAVAILABLE, the one code a
 * server writes it on; a word on any other code, or on a read, is not passed on. A payload that is
 * not a ring error is a ProtocolError naming why.
 */
export function ringErrorFromFrame(payload: Uint8Array, context: RingErrorContext): RingError {
  const frame = decodeRingErrorFrame(payload);
  const init: RingErrorInit = { message: frame.message, ringCode: frame.code, operation: context.operation };
  if (context.target !== undefined) init.target = context.target;
  if (context.requestId !== undefined) init.requestId = context.requestId;
  if (frame.detail !== undefined) init.detail = frame.detail;
  if (context.write === true && ringCodeName(frame.code) === 'UNAVAILABLE' && frame.writeOutcome !== undefined) init.writeOutcome = frame.writeOutcome;
  return ringErrorOf(init);
}

/** Whether `error` is the NOT_FOUND of a document that exists but is past its expire time. It reads the detail, never the message. */
export function isExpired(error: unknown): boolean {
  return error instanceof RingError && error.code === 'NOT_FOUND' && error.detail?.expired === true;
}

/** Whether `error` is a ring node's NOT_FOUND. */
export function isRingNotFound(error: unknown): boolean {
  return error instanceof RingError && error.code === 'NOT_FOUND';
}

/** The registered codes, so a test can hold the table above to the wire. */
export const REGISTERED_RING_CODES: readonly string[] = CODES.map((code) => code.name);

/** The refusal found at `error` or in its chain of causes, or undefined when none of them is one. */
export function refusalOf(error: unknown): RingError | undefined {
  let at: unknown = error;
  for (let depth = 0; depth < 16 && at !== undefined && at !== null; depth += 1) {
    if (at instanceof RingError) return at;
    at = at instanceof Error ? at.cause : undefined;
  }
  return undefined;
}

/** The same refusal with another write_outcome word: the word describes the frame it came on, and a call that sent more than once reports the least certain of all its sends. */
export function withWriteOutcome(error: RingError, word: RingWriteOutcome): RingError {
  const init: RingErrorInit = { message: error.message, ringCode: error.ringCode, operation: error.operation, writeOutcome: word };
  if (error.target !== undefined) init.target = error.target;
  if (error.requestId !== undefined) init.requestId = error.requestId;
  if (error.detail !== undefined) init.detail = error.detail;
  return ringErrorOf(init);
}
