// SPDX-License-Identifier: Apache-2.0
//
// Argon2id through node:crypto, the only derivation the driver has (Node 24.7 and later). Two oracles: the
// RFC 9106 vector, and the rows of scram-argon2id.json (the salted password the server's code derives at the
// production cost).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { argon2id } from '../../src/ring/argon2.js';
import { bytesToHex } from '../helpers/vectors.js';
import { loadScramVectors, type ScramExchangeRow } from '../helpers/scram-vectors.js';

const filled = (length: number, byte: number): Uint8Array => new Uint8Array(length).fill(byte);

test('Argon2id gives the tag RFC 9106 section 5.3 gives', async () => {
  const tag = await argon2id({
    password: filled(32, 1), salt: filled(16, 2), secret: filled(8, 3), associatedData: filled(12, 4),
    iterations: 3, memoryKiB: 32, parallelism: 4, tagLength: 32,
  });
  assert.equal(bytesToHex(tag), '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659');
});

test('Argon2id at the production cost derives the salted password of every exchange row', async () => {
  const exchanges = loadScramVectors().exchanges;
  assert.equal(exchanges.length, 3);
  for (const row of exchanges as ScramExchangeRow[]) {
    const tag = await argon2id({
      password: new TextEncoder().encode(row.password), salt: Buffer.from(row.salt, 'base64'),
      iterations: row.iterations, memoryKiB: row.memory_kib, parallelism: row.parallelism, tagLength: 32,
    });
    assert.equal(bytesToHex(tag), row.salted_password, row.name);
  }
});

test('an input Argon2 cannot take is refused before any work', async () => {
  const base = { password: filled(4, 1), salt: filled(16, 2), iterations: 3, memoryKiB: 64, parallelism: 1, tagLength: 32 };
  await assert.rejects(argon2id({ ...base, parallelism: 0 }), /parallelism/);
  await assert.rejects(argon2id({ ...base, iterations: 0 }), /iterations/);
  await assert.rejects(argon2id({ ...base, memoryKiB: 7 }), /memory/);
  await assert.rejects(argon2id({ ...base, tagLength: 3 }), /tag length/);
});
