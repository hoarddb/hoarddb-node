// SPDX-License-Identifier: Apache-2.0
//
// The error classes the README tells a program to catch are exported by the package entry point, so
// `err instanceof UnknownOutcomeError` can be written without reaching into the package's files.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as hoarddb from '../../src/index.js';
import { UnknownOutcomeError } from '../../src/ring/outcome.js';

test('UnknownOutcomeError, which a lost write throws, is exported by the package', () => {
  const exported = (hoarddb as Record<string, unknown>)['UnknownOutcomeError'];
  assert.equal(exported, UnknownOutcomeError);
  assert.ok(UnknownOutcomeError.prototype instanceof hoarddb.HoardDBError);
});
