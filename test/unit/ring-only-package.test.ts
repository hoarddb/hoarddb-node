// SPDX-License-Identifier: Apache-2.0
//
// The package is the ring driver and nothing else (docs/specs/node-python-ring-drivers-split.md,
// question 4 and owner ruling 4 of 2026-12-08: the ring entry point is the main export and the
// earlier client is removed, rule 10). Three surfaces decide it: the exports of the package root,
// the exports map of package.json, and the README. A name that the earlier single-store client
// added and the ring client does not have would fail here, which is the point: the deletion is not
// a deprecation, so the package must not keep a way in.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const INDEX = readFileSync(join(ROOT, 'src', 'index.ts'), 'utf8');
const README = readFileSync(join(ROOT, 'README.md'), 'utf8');

/** The values the package root exports: the ring client, its handles and the shared error and version vocabulary. */
const VALUES = [
  'AbortedError',
  'AlreadyExistsError',
  'AuthenticationError',
  'BatchTooLargeError',
  'ClaimEntryTooLargeError',
  'ClientClosedError',
  'ConfigError',
  'ConflictError',
  'ConnectionError',
  'DRIVER_VERSION',
  'DeadMoveRefusedError',
  'DocumentExistsError',
  'DuplicateKeyError',
  'FieldTypeError',
  'FrameTooLargeError',
  'HoardDBError',
  'InternalError',
  'InvalidArgumentError',
  'LeaseExpiredError',
  'LeaseUnknownError',
  'NotAuthenticatedError',
  'NotFoundError',
  'OverloadedError',
  'PermissionDeniedError',
  'PoolTimeoutError',
  'ProtocolError',
  'QuotaExceededError',
  'RequestTimeoutError',
  'ResultTooLargeError',
  'RingBatch',
  'RingBucket',
  'RingClient',
  'RingEntity',
  'RingStore',
  'TlsTrustError',
  'UnavailableError',
  'UnknownOutcomeError',
  'UnreadableValueError',
  'UnsupportedFeatureError',
  'UnsupportedVersionError',
  'WriteConcernTimeoutError',
  'acceptFirstSight',
  'caughtUp',
  'isHoardDBError',
  'readDocument',
];

/** The types the package root exports: the ring client's request and reply shapes and the shared error vocabulary. */
const TYPES = [
  'AuthFailReason',
  'CallOptions',
  'CreateDatabaseOptions',
  'ErrorCode',
  'GetManyKey',
  'GetManyResult',
  'RingAggregateDecl',
  'RingAggregatePage',
  'RingAlterChange',
  'RingBatchAnswer',
  'RingBatchBucket',
  'RingBatchResult',
  'RingBucketInfo',
  'RingBucketPage',
  'RingBucketSummary',
  'RingCatchUp',
  'RingClientOptions',
  'RingDatabaseAlter',
  'RingDatabaseChange',
  'RingDatabaseDescription',
  'RingDatabaseInfo',
  'RingDatabasePage',
  'RingDatabaseSummary',
  'RingDatabaseSync',
  'RingDialOptions',
  'RingDoc',
  'RingElementPage',
  'RingExpandSpec',
  'RingExpandedRead',
  'RingFieldDecl',
  'RingHeapEntry',
  'RingHostDescription',
  'RingIncAfter',
  'RingKeyedEntry',
  'RingLease',
  'RingLeaseChange',
  'RingLeaseRead',
  'RingLoad',
  'RingMembershipRequest',
  'RingMembershipResult',
  'RingNodeDescription',
  'RingPageOptions',
  'RingPageRequest',
  'RingProcessMemory',
  'RingReadOptions',
  'RingSeedingPage',
  'RingSeedingQuery',
  'RingSeedingRow',
  'RingStoreListExpandedOptions',
  'RingUpdate',
  'RingUpgradeReport',
  'RingUpgradeRow',
  'RingUserChange',
  'RingUserDescription',
  'RingUserGrant',
  'RingUserInfo',
  'RingUserList',
  'RingUserResult',
  'RingWholeWriteOptions',
  'RingWriteOptions',
  'RingWriteResult',
  'UnreadableKind',
  'WriteOutcome',
];

/** Every identifier an `export { ... } from` or `export type { ... } from` block of the file names. */
function namedExports(source: string): { values: string[]; types: string[] } {
  const values: string[] = [];
  const types: string[] = [];
  for (const block of source.matchAll(/^export (type )?\{([\s\S]*?)\} from /gm)) {
    const blockIsType = block[1] !== undefined;
    for (const part of (block[2] as string).split(',')) {
      const name = part.trim().replace(/^type /, '');
      if (name === '') continue;
      if (blockIsType || part.trim().startsWith('type ')) types.push(name);
      else values.push(name);
    }
  }
  return { values, types };
}

test('the package root exports the ring client and the shared vocabulary, and no name of the earlier client', async () => {
  const loaded = (await import(pathToFileURL(join(ROOT, 'build', 'src', 'index.js')).href)) as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(loaded).sort(),
    VALUES,
    'the runtime exports of the package root are the ring client, its handles, its one helper and the shared error and version vocabulary',
  );
});

test('the source of the package root names every export and re-exports nothing with a wildcard', () => {
  assert.doesNotMatch(
    INDEX,
    /^export (\*|type \*) from /m,
    'a wildcard re-export would publish whatever the module holds, including names this package no longer documents',
  );
  const named = namedExports(INDEX);
  assert.deepEqual([...named.values].sort(), VALUES);
  assert.deepEqual([...named.types].sort(), TYPES);
});

test('the exports map has one subpath, the package root: there is no second way in', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { exports: Record<string, unknown> };
  assert.deepEqual(Object.keys(manifest.exports).sort(), ['.', './package.json']);
});

test('the README documents the ring client only: no import of connect, no cursor, no earlier client section', () => {
  assert.doesNotMatch(
    README,
    /import \{[^}]*\bconnect\b[^}]*\} from ['"]hoarddb['"]/,
    'the README imports from the package root without `connect`: the ring client is `RingClient`',
  );
  assert.doesNotMatch(README, /\bCursor\b/, 'the queue cursor of the earlier client is gone');
  assert.doesNotMatch(README, /earlier single-store client/i, 'the section that documents the earlier client is gone');
  assert.doesNotMatch(README, /\bclient\.database\(|\bdb\.(hash|btree|fifo|lifo|heap|blob)\(/, 'the README shows no call of the earlier API');
  assert.match(
    README,
    /import \{ RingClient, readDocument \} from ['"]hoarddb['"]/,
    'the quickstart of the README stays the ring one',
  );
});
