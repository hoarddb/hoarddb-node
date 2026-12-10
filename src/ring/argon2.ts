// SPDX-License-Identifier: Apache-2.0
//
// Argon2id (RFC 9106) for the login of the ring connection: node:crypto's own function and nothing else.
// Recorded decision (owner, 2026-12-10): the driver requires Node 24.7, where node:crypto gained argon2, and
// carries no Argon2id or blake2 code of its own. A hand-written copy took seconds per login on the event loop and
// was a second implementation to keep equal to the server's; the native one runs off the loop. The result is
// checked against RFC 9106 and the rows of scram-argon2id.json in test/unit/ring-argon2.test.ts, and
// test/unit/ring-node-floor.test.ts fails if the floor is lowered or a second path comes back.

import * as nodeCrypto from 'node:crypto';

/** The inputs of one Argon2id derivation. */
export interface Argon2Input {
  password: Uint8Array;
  salt: Uint8Array;
  secret?: Uint8Array;
  associatedData?: Uint8Array;
  /** Passes over the memory (t). */
  iterations: number;
  /** Memory in KiB (m). */
  memoryKiB: number;
  /** Lanes (p). */
  parallelism: number;
  /** Length of the output in bytes (T). */
  tagLength: number;
}

type NativeArgon2 = (name: string, parameters: object, done: (error: Error | null, tag: Buffer) => void) => void;

function check(input: Argon2Input): void {
  if (!Number.isInteger(input.parallelism) || input.parallelism < 1 || input.parallelism > 0xffffff) throw new RangeError(`Argon2 parallelism is ${input.parallelism}, and it is 1 to 16777215`);
  if (!Number.isInteger(input.iterations) || input.iterations < 1) throw new RangeError(`Argon2 iterations is ${input.iterations}, and it is at least 1`);
  if (!Number.isInteger(input.memoryKiB) || input.memoryKiB < 8 * input.parallelism || input.memoryKiB > 4194304) {
    throw new RangeError(`Argon2 memory is ${input.memoryKiB} KiB, and it is at least ${8 * input.parallelism} (8 per lane) and at most 4194304`);
  }
  if (!Number.isInteger(input.tagLength) || input.tagLength < 4) throw new RangeError(`Argon2 tag length is ${input.tagLength}, and it is at least 4`);
}

/** Argon2id through node:crypto, off the event loop. Needs Node 24.7 or later. */
export async function argon2id(input: Argon2Input): Promise<Uint8Array> {
  check(input);
  const nodeArgon2 = nodeCrypto as unknown as { argon2: NativeArgon2 };
  if (typeof nodeArgon2.argon2 !== 'function') {
    throw new Error(`the hoarddb driver needs Node 24.7 or later (node:crypto argon2), and this is Node ${process.versions.node}. Install Node 24 LTS from nodejs.org and run again`);
  }
  const parameters = {
    message: input.password, nonce: input.salt, parallelism: input.parallelism, tagLength: input.tagLength, memory: input.memoryKiB, passes: input.iterations,
    ...(input.secret === undefined ? {} : { secret: input.secret }),
    ...(input.associatedData === undefined ? {} : { associatedData: input.associatedData }),
  };
  return new Promise<Uint8Array>((resolve, reject) => {
    nodeArgon2.argon2('argon2id', parameters, (error, tag) => (error === null ? resolve(new Uint8Array(tag)) : reject(error)));
  });
}
