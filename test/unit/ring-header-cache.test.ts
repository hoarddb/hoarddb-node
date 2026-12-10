// SPDX-License-Identifier: Apache-2.0
//
// The header cache holds the declaration of every bucket the client has described. Its cost per bucket is
// the one number the small-bucket principle asks of the driver (bytes per declaration under 2.5 KiB), and
// "describes stay linear" is the measurement that the client does no work that grows with the number of
// buckets: 10^5 stores, then 4x10^5 more, each store costs about the same.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { decodeDescribeBucket } from '../../src/ring/describe.js';
import type { RingBucketInfo } from '../../src/ring/describe.js';
import { HeaderCache } from '../../src/ring/header-cache.js';
import { writeCanonical } from '../../src/ring/canonical.js';

const infoOf = (database: string, name: string, id: bigint): RingBucketInfo => ({
  database, name, id, state: 'active', declVersion: 1, schemaVersionSeen: 1, fields: [{ id: 1, name: '_id_', type: 'any' }], expireStores: [], aggregates: [],
});

test('a stored header is read back by database and name, and forgotten', () => {
  const cache = new HeaderCache();
  assert.equal(cache.load('app', 'User'), undefined);
  cache.store(infoOf('app', 'User', 7n));
  cache.store(infoOf('other', 'User', 8n));
  assert.equal(cache.load('app', 'User')?.id, 7n);
  assert.equal(cache.load('other', 'User')?.id, 8n);
  cache.forget('app', 'User');
  assert.equal(cache.load('app', 'User'), undefined);
  assert.equal(cache.load('other', 'User')?.id, 8n);
  assert.equal(cache.size, 1);
});

test('a name with a dot or a separator in it does not collide with another database', () => {
  const cache = new HeaderCache();
  cache.store(infoOf('a.b', 'c', 1n));
  cache.store(infoOf('a', 'b.c', 2n));
  assert.equal(cache.load('a.b', 'c')?.id, 1n);
  assert.equal(cache.load('a', 'b.c')?.id, 2n);
  assert.equal(cache.size, 2);
});

test('storing again replaces the header and never changes the count', () => {
  const cache = new HeaderCache();
  cache.store(infoOf('app', 'User', 1n));
  cache.store({ ...infoOf('app', 'User', 1n), declVersion: 2 });
  assert.equal(cache.size, 1);
  assert.equal(cache.load('app', 'User')?.declVersion, 2);
});

const fields = [{ id: 1, name: '_id_', type: 'any' }, { id: 2, name: 'Name', type: 'string' }, { id: 3, name: 'Purchases', type: 'fifoStore' }];
const fill = (cache: HeaderCache, from: number, until: number): number => {
  const started = process.hrtime.bigint();
  for (let number = from; number < until; number += 1) cache.store({ ...infoOf('app', `bucket-${number}`, BigInt(number)), fields });
  return Number(process.hrtime.bigint() - started) / (until - from);
};

test('describes stay linear: the cost of a store at 4x10^5 headers is within 1.5 times the cost at 10^5', () => {
  for (let attempt = 1; ; attempt += 1) {
    const cache = new HeaderCache();
    const first = fill(cache, 0, 100_000);
    const second = fill(cache, 100_000, 500_000);
    assert.equal(cache.size, 500_000);
    assert.equal(cache.load('app', 'bucket-499999')?.id, 499_999n);
    if (second / first <= 1.5) return;
    // The test VMs are shared: one slow stretch must not fail a linear cache, a quadratic one fails every attempt.
    if (attempt === 3) assert.fail(`a store at 4x10^5 headers cost ${(second / first).toFixed(2)} times a store at 10^5 in three attempts`);
  }
});

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;

test('a cached declaration of nine fields costs under 2.5 KiB, and one more field adds bytes, not a copy of the cache', () => {
  const reply = (count: number): Uint8Array => {
    const declared = [['_id_', 'any'], ['Name', 'string'], ['Purchases', 'fifoStore'], ['Photos', 'lifoStore'], ['Friends', 'hashStore'], ['Recipes', 'btreeStore'], ['Books', 'heapStore'], ['Data', 'blobStore'], ['Email', 'string']];
    return writeCanonical('adminBucketReplyDoc', {
      cmd: 'describe_bucket', bucket_id: '000000000000004d', state: 'active', decl_version: 1, schema_version_seen: 1,
      fields: declared.slice(0, count).map(([name, type], index) => ({ id: index + 1, name, type })),
    });
  };
  const buckets = 50_000;
  const measure = (count: number): number => {
    const payload = reply(count);
    const cache = new HeaderCache();
    collect();
    const before = process.memoryUsage().heapUsed;
    for (let number = 0; number < buckets; number += 1) cache.store(decodeDescribeBucket(payload, 'app', `bucket-${number}`));
    collect();
    const per = (process.memoryUsage().heapUsed - before) / buckets;
    assert.equal(cache.size, buckets);
    return per;
  };
  const one = measure(1);
  const nine = measure(9);
  assert.ok(one > 0 && one < 1000, `one field costs ${one.toFixed(0)} B`);
  assert.ok(nine > one && nine < 2.5 * 1024, `nine fields cost ${nine.toFixed(0)} B, more than ${one.toFixed(0)} B and under 2560 B`);
});
