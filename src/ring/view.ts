// SPDX-License-Identifier: Apache-2.0
//
// The view a client holds of its cluster: the topology it last fetched and one pool per member that
// published an address. Unit 8 keeps it fresh (watch.ts); unit 11 routes with it. The Go driver's
// ring/view.go is the reference.

import type { MemberPool } from './pool.js';
import type { RingTopology } from './topology.js';

/** The topology held, and the pool of each member of it (by member id) that has an address a driver can dial. */
export interface RingView {
  readonly topology: RingTopology;
  readonly pools: ReadonlyMap<string, MemberPool>;
}

/**
 * Whether `got` may replace `held`: its (epoch, state sequence) pair is not lower. A node that lags behind
 * the cluster answers with an older pair, and must not roll the view back.
 */
export function notOlder(got: RingTopology, held: RingTopology): boolean {
  if (got.epoch !== held.epoch) return got.epoch > held.epoch;
  return got.stateSeq >= held.stateSeq;
}
