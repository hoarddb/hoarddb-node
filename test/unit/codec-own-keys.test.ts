// SPDX-License-Identifier: Apache-2.0
//
// A decoded document holds every stored field as its own property, whatever the field is called,
// and is a plain object.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { decodeDocument, encodeDocument } from '../../src/codec/index.js';

const NAME = '__proto__';

function check(decoded: unknown, expected: unknown): void {
  assert.equal(Object.getPrototypeOf(decoded), Object.prototype);
  assert.ok(Object.hasOwn(decoded as object, NAME), 'the stored field is an own property');
  assert.deepEqual(Object.getOwnPropertyDescriptor(decoded, NAME)?.value, expected);
}

for (const [label, stored] of [['text', '"a"'], ['document', '{"flag":true}']] as const) {
  test(`a field holding a ${label} keeps its name when read`, () => {
    const top = decodeDocument(encodeDocument(JSON.parse(`{"${NAME}":${stored}}`)), 'safe');
    check(top, JSON.parse(stored));
    const nested = decodeDocument(encodeDocument(JSON.parse(`{"in":{"${NAME}":${stored}}}`)), 'safe') as { in: unknown };
    check(nested.in, JSON.parse(stored));
    const referenceShaped = decodeDocument(
      encodeDocument(JSON.parse(`{"r":{"$ref":"c","$id":1,"${NAME}":${stored}}}`)),
      'safe',
    ) as { r: unknown };
    check(referenceShaped.r, JSON.parse(stored));
  });
}
