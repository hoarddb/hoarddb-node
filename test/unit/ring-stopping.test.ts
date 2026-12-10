// SPDX-License-Identifier: Apache-2.0
//
// STOPPING (0x2C): a node in a clean stop refuses before it orders a write. The Go driver passes it by itself
// for any request (repeat.go:passingRefusal) and records not_applied on the trail of the request id
// (outcome.go:noteAnswered); the corpus gained the code after the first Node units merged.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ringErrorOf, StoppingError } from '../../src/ring/errors.js';
import { OutcomeTrail } from '../../src/ring/outcome.js';
import { passingRefusal } from '../../src/ring/repeat.js';

const stopping = ringErrorOf({ message: 'stopping', ringCode: 0x2c, operation: 'insert' });

test('STOPPING is its own class and a refusal a later send may not get, for every kind of request', () => {
  assert.ok(stopping instanceof StoppingError);
  assert.equal(stopping.code, 'STOPPING');
  for (const kind of ['untilDeadline', 'once'] as const) assert.equal(passingRefusal(stopping, kind), stopping, kind);
});

test('STOPPING adds not_applied to the trail and never lowers a worse word', () => {
  const fresh = new OutcomeTrail();
  fresh.noteAnswered(stopping);
  assert.equal(fresh.word, 'not_applied');
  const unknown = new OutcomeTrail();
  unknown.note('unknown');
  unknown.noteAnswered(stopping);
  assert.equal(unknown.word, 'unknown');
});
