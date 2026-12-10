// SPDX-License-Identifier: Apache-2.0
//
// The header of every bucket the client has described, by database and name. This is the one per-bucket
// cost the client holds (bytes per declaration, tested under 2.5 KiB; no per-bucket metric; storing,
// reading and forgetting one header are each one map operation however many are cached, and nothing here
// walks or copies the cache). A stored header is never changed, only replaced, so a reader may keep the one
// it got. The Go driver shards its map over 16 locks for its goroutines; one event loop needs no lock.

import type { RingBucketInfo } from './describe.js';

/** A zero byte cannot be in a name, so the two names never run into each other. */
const keyOf = (database: string, bucket: string): string => `${database}\0${bucket}`;

/** The declarations the client has learned. */
export class HeaderCache {
  readonly #headers = new Map<string, RingBucketInfo>();

  /** How many headers are held. */
  get size(): number {
    return this.#headers.size;
  }

  store(info: RingBucketInfo): void {
    this.#headers.set(keyOf(info.database, info.name), info);
  }

  load(database: string, bucket: string): RingBucketInfo | undefined {
    return this.#headers.get(keyOf(database, bucket));
  }

  forget(database: string, bucket: string): void {
    this.#headers.delete(keyOf(database, bucket));
  }
}
