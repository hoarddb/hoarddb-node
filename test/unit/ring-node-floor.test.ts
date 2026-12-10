// SPDX-License-Identifier: Apache-2.0
//
// The Node floor and the one Argon2id. Owner ruling of 2026-12-10: the driver requires Node 24.7 or later and
// derives the login key with node:crypto's own argon2 and nothing else. Each test here goes red if the floor is
// lowered or a hand-written Argon2id or BLAKE2b comes back.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as nodeCrypto from 'node:crypto';

const root = process.cwd();

const sourceFiles = (directory: string): string[] =>
  readdirSync(directory).flatMap((entry) => {
    const full = join(directory, entry);
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith('.ts') ? [full] : [];
  });

test('package.json engines floor is Node 24.7 or later', () => {
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { engines: { node: string } };
  const match = /^>=\s*(\d+)\.(\d+)(?:\.\d+)?$/.exec(manifest.engines.node);
  assert.notEqual(match, null, `engines.node must be a ">=" floor, found ${manifest.engines.node}`);
  const major = Number((match as RegExpExecArray)[1]);
  const minor = Number((match as RegExpExecArray)[2]);
  assert.ok(major > 24 || (major === 24 && minor >= 7), `engines.node floor ${manifest.engines.node} is below 24.7, where node:crypto gains argon2`);
});

test('@types/node is pinned to the 24 line', () => {
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
  assert.match(manifest.devDependencies['@types/node'] as string, /^24\./);
});

test('this Node has node:crypto argon2, so the test run itself is on the floor', () => {
  assert.equal(typeof (nodeCrypto as unknown as { argon2?: unknown }).argon2, 'function');
});

test('the source carries no hand-written Argon2id or BLAKE2b', () => {
  const banned = [/blake2b?\s*\(/i, /\bBLAKE2b\b/, /argon2idPure/, /hasNativeArgon2/, /class\s+Argon2State/, /0x6a09e667f3bcc908n/i, /fillSegment/];
  const found: string[] = [];
  for (const file of sourceFiles(resolve(root, 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const pattern of banned) if (pattern.test(text)) found.push(`${file}: ${pattern}`);
  }
  assert.deepEqual(found, []);
});

test('the derivation calls node:crypto argon2 and has no other path', () => {
  const text = readFileSync(resolve(root, 'src', 'ring', 'argon2.ts'), 'utf8');
  assert.match(text, /from 'node:crypto'/);
  assert.match(text, /\bargon2\(\s*'argon2id'/);
  assert.doesNotMatch(text, /setImmediate|yieldToLoop|for \(let pass/);
});
