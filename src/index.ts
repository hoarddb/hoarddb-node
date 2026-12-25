// SPDX-License-Identifier: Apache-2.0
//
// The package's public surface: the ring client and its handles, readDocument(), the first-sight
// trust helper, the error classes and the version. Nothing else is exported.

export { RingClient } from './ring/client.js';
export type { CallOptions, CreateDatabaseOptions, RingClientOptions, RingDialOptions } from './ring/client.js';
export { RingBucket } from './ring/bucket.js';
export type { RingBatchBucket } from './ring/bucket.js';
export { RingBatch } from './ring/batch.js';
export type { RingBatchAnswer, RingBatchResult } from './ring/batch.js';
export type { RingAggregatePage, RingElementPage, RingExpandedRead, RingPageOptions, RingStoreListExpandedOptions } from './ring/read-requests.js';
export type { RingExpandSpec, RingReadOptions } from './ring/options.js';
export type { RingHeapEntry, RingKeyedEntry } from './ring/store-requests.js';
export { RingEntity, RingStore } from './ring/entity.js';
export { caughtUp } from './ring/admin.js';
export type {
  RingAggregateDecl,
  RingAlterChange,
  RingBucketPage,
  RingBucketSummary,
  RingCatchUp,
  RingDatabaseAlter,
  RingDatabaseChange,
  RingDatabaseDescription,
  RingDatabaseInfo,
  RingDatabasePage,
  RingDatabaseSummary,
  RingDatabaseSync,
  RingFieldDecl,
  RingHostDescription,
  RingLoad,
  RingMembershipRequest,
  RingMembershipResult,
  RingNodeDescription,
  RingPageRequest,
  RingProcessMemory,
  RingSeedingPage,
  RingSeedingQuery,
  RingSeedingRow,
  RingUpgradeReport,
  RingUpgradeRow,
} from './ring/admin.js';
export type { RingUserChange, RingUserDescription, RingUserGrant, RingUserInfo, RingUserList, RingUserResult } from './ring/users.js';
export type { RingDoc, RingIncAfter, RingUpdate, RingWholeWriteOptions, RingWriteOptions, RingWriteResult } from './ring/docs.js';
export type { RingLease, RingLeaseChange, RingLeaseRead } from './ring/lease.js';
export type { RingBucketInfo } from './ring/describe.js';
export type { GetManyKey, GetManyResult } from './ring/get-many-call.js';
export { readDocument } from './ring/read-document.js';
export { UnknownOutcomeError } from './ring/outcome.js';
export { acceptFirstSight } from './first-sight.js';
export {
  AbortedError,
  AlreadyExistsError,
  AuthenticationError,
  BatchTooLargeError,
  ClaimEntryTooLargeError,
  ClientClosedError,
  ConfigError,
  ConflictError,
  ConnectionError,
  DeadMoveRefusedError,
  DocumentExistsError,
  DuplicateKeyError,
  FieldTypeError,
  FrameTooLargeError,
  HoardDBError,
  InternalError,
  InvalidArgumentError,
  LeaseExpiredError,
  LeaseUnknownError,
  NotAuthenticatedError,
  NotFoundError,
  OverloadedError,
  PermissionDeniedError,
  PoolTimeoutError,
  ProtocolError,
  QuotaExceededError,
  RequestTimeoutError,
  ResultTooLargeError,
  TlsTrustError,
  UnavailableError,
  UnreadableValueError,
  UnsupportedFeatureError,
  UnsupportedVersionError,
  WriteConcernTimeoutError,
  isHoardDBError,
  type AuthFailReason,
  type ErrorCode,
  type UnreadableKind,
  type WriteOutcome,
} from './errors.js';
export { DRIVER_VERSION } from './version.js';
