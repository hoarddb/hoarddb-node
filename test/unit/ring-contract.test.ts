// SPDX-License-Identifier: Apache-2.0
//
// The table of the live test, held to the source: every public method of the ring's classes has exactly
// one contract step, and no step names a method the source does not declare. It needs no ring, so it
// runs in every suite; the live test (test/live/ring-live.test.ts) runs the same table against a real
// three-node ring.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { publicMethodsOf } from '../helpers/public-methods.js';
import { ringContractSteps } from '../helpers/ring-contract.js';

const CLASSES = ['client.ts', 'bucket.ts', 'entity.ts'];

test('every public method is called once', () => {
  const declared = CLASSES.flatMap((file) => publicMethodsOf(file).map((method) => `${method.className}.${method.name}`));
  assert.ok(declared.length >= 40, `the source was read: ${declared.length} public methods`);

  const steps = ringContractSteps();
  const named = steps.map((step) => step.method);
  const twice = named.filter((method, at) => named.indexOf(method) !== at);
  assert.deepEqual(twice, [], 'a method has one step');

  const missing = declared.filter((method) => !named.includes(method));
  assert.deepEqual(missing, [], 'add a step for each of these to test/helpers/ring-contract.ts');
  const invented = named.filter((method) => !declared.includes(method));
  assert.deepEqual(invented, [], 'these steps name methods the source does not declare');
  assert.equal(named.length, declared.length, 'the table and the source hold the same methods');

  for (const step of steps) {
    assert.equal(typeof step.run, 'function', `${step.method} has a call`);
  }
});
