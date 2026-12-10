// SPDX-License-Identifier: Apache-2.0
//
// A pool over a fake in-process ring server: the pool dials the server through the real connection, so a
// login, a TLS handshake and a socket are all real, and a test counts what the server saw. A real server is
// unit 14's.

import { RingConnection } from '../../src/ring/connection.js';
import { RingLogin } from '../../src/ring/login.js';
import { MemberPool, PoolContext, type MemberPoolOptions, type PoolWarning } from '../../src/ring/pool.js';
import { makeTrustPolicy } from '../../src/trust.js';
import { standInDerive } from './fake-scram-node.js';
import { type FakeServer } from './fake-server.js';
import { PASSWORD, startRingServer, type Ring, type RingServerOptions } from './ring-server.js';
import type { TlsIdentity } from './tls-identity.js';

export interface Rig {
  ring: Ring;
  pool: MemberPool;
  context: PoolContext;
  warnings: PoolWarning[];
  /** How many times the pool asked for a connection. */
  dials: { count: number };
  /** The address of the member, host:port. */
  address: string;
}

export interface RigOptions extends RingServerOptions {
  size?: number;
  random?: () => number;
  requestTimeoutMs?: number;
  /** The most requests the connection of a link carries at once; 256 when absent. */
  maxInFlight?: number;
  /** Replaces the dial: it gets the real one to call. */
  dial?: (real: (signal: AbortSignal) => Promise<RingConnection>, signal: AbortSignal) => Promise<RingConnection>;
}

/** The dial of a member at `port`: a trusted, logged-in connection, as the client makes them. */
export function dialerFor(identity: TlsIdentity, ring: Ring, login?: RingLogin, maxInFlight?: number): (signal: AbortSignal) => Promise<RingConnection> {
  const shared = login ?? new RingLogin({ username: ring.node.username, password: PASSWORD, deriveSalted: standInDerive });
  return (signal) => RingConnection.dial({
    host: '127.0.0.1', port: ring.server.port, dialTimeoutMs: 5000, signal,
    trust: makeTrustPolicy({ fingerprints: [identity.fingerprint], knownServersPath: false }, [], 1),
    login: shared, ...(maxInFlight === undefined ? {} : { maxInFlight }),
  });
}

export async function startRig(identity: TlsIdentity, servers: FakeServer[], pools: MemberPool[], options: RigOptions = {}): Promise<Rig> {
  const ring = await startRingServer(identity, options, servers);
  const warnings: PoolWarning[] = [];
  const context = new PoolContext({ warn: (warning) => warnings.push(warning) });
  const dials = { count: 0 };
  const real = dialerFor(identity, ring, undefined, options.maxInFlight);
  const poolOptions: MemberPoolOptions = {
    address: `127.0.0.1:${ring.server.port}`, size: options.size ?? 4, context,
    dial: (signal) => {
      dials.count += 1;
      return options.dial === undefined ? real(signal) : options.dial(real, signal);
    },
    ...(options.random === undefined ? {} : { random: options.random }),
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
  };
  const pool = new MemberPool(poolOptions);
  pools.push(pool);
  return { ring, pool, context, warnings, dials, address: poolOptions.address };
}

/** Polls until `check` holds, so a test waits for the event loop and not for a fixed time. */
export async function until(check: () => boolean, what: string, limitMs = 5000): Promise<void> {
  const stopAt = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
