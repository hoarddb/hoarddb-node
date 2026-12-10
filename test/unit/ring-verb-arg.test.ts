// SPDX-License-Identifier: Apache-2.0
//
// The two rules of a store verb argument that unit 3 left out: the argument must be the canonical
// layout of the document it holds (it re-encodes to the same bytes), and a push many or put many
// carries 1 to 1000 elements. Both are decided by the writer before a byte is sent and by the reader on
// the bytes of a request, and the frozen corpus row of a push many with 1001 elements is the reference.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError, ProtocolError } from '../../src/errors.js';
import { decodeRingKeyed, encodeRingKeyed, type RingKeyedRequest } from '../../src/ring/keyed.js';
import { document, element, int32, join } from '../helpers/raw-bson.js';
import { hexToBytes, loadDriverVectors } from '../helpers/vectors.js';

const header = { bucketId: 2254663609795936277n, declVersion: 1, schemaSeen: 1, encodedId: hexToBytes('506164610000') };
const prologue = { epoch: 4, stateSeq: 9, deadlineMs: 5000 };

const verbRequest = (verb: number, arg: Uint8Array): RingKeyedRequest => ({ prologue, write: { class: 5, ...header, fields: [{ fieldId: 4, verb, value: arg }] } });

/** An array of `count` int32 elements, keyed by the names `keys` gives (the position by default). */
function arrayOf(count: number, keys: (position: number) => string = String): Uint8Array {
  return document(...Array.from({ length: count }, (_, position) => element(0x10, keys(position), int32(position))));
}

const argWith = (name: string, value: Uint8Array): Uint8Array => document(element(0x04, name, value));
const refusedByWriter = (request: RingKeyedRequest, pattern: RegExp, label: string): void =>
  assert.throws(() => encodeRingKeyed(request), (error: unknown) => error instanceof InvalidArgumentError && pattern.test(error.message), label);

// ---- the canonical re-encode ------------------------------------------------------------------------

test('an argument whose array keys are not 0, 1, 2 in order is not the canonical layout, and is refused', () => {
  const skipped = argWith('vs', arrayOf(2, (position) => String(position * 2)));
  refusedByWriter(verbRequest(6, skipped), /not one canonical BSON document/, 'an array that skips a key');
  const repeated = argWith('vs', arrayOf(2, () => '0'));
  refusedByWriter(verbRequest(6, repeated), /not one canonical BSON document/, 'an array that repeats a key');
  const nested = document(element(0x03, 'a', argWith('b', arrayOf(1, () => '7'))));
  refusedByWriter(verbRequest(1, nested), /not one canonical BSON document/, 'a bad array inside a document');
});

test('a boolean written as any byte but 0 or 1 is not a valid document', () => {
  refusedByWriter(verbRequest(1, document(element(0x08, 'r', Uint8Array.of(2)))), /not a valid BSON document: .*boolean/, 'boolean 2');
});

test('the reader refuses an argument that is not canonical, from the bytes of a request', () => {
  const good = encodeRingKeyed(verbRequest(6, argWith('vs', arrayOf(1))));
  const at = good.findIndex((byte, index) => byte === 0x10 && good[index + 1] === 0x30 && good[index + 2] === 0x00);
  assert.ok(at > 0, 'the key "0" of the one element is in the payload');
  const bad = Uint8Array.from(good);
  bad[at + 1] = 0x35;
  assert.throws(() => decodeRingKeyed(bad), (error: unknown) => error instanceof ProtocolError && /not one canonical BSON document/.test(error.message));
  assert.doesNotThrow(() => decodeRingKeyed(good), 'the same bytes with the right key');
});

test('canonical arguments of every shape a verb sends are taken', () => {
  for (const arg of [document(element(0x05, 'v', join(int32(1), Uint8Array.of(0, 7)))), argWith('vs', arrayOf(3)), document(element(0x08, 'r', Uint8Array.of(1)))]) {
    assert.doesNotThrow(() => encodeRingKeyed(verbRequest(1, arg)));
  }
});

// ---- the element count of a push many and a put many ------------------------------------------------

test('a push many or put many of 1001 elements is refused, saying how many it has and how to split it', () => {
  const arg = argWith('vs', arrayOf(1001));
  refusedByWriter(verbRequest(6, arg), /^push many takes 1 to 1000 elements and an arg of at most 1048576 bytes in one call, and this one has 1001 elements in \d+ bytes\./, 'push many');
  refusedByWriter(verbRequest(7, argWith('kvs', arrayOf(1001))), /^put many takes 1 to 1000 elements .* has 1001 elements/, 'put many');
  refusedByWriter(verbRequest(6, arg), /Split the elements into calls of at most 1000 elements and 1 MiB each/, 'it says how to split');
});

test('1000 elements are taken, and none is refused whether the list is empty or null', () => {
  assert.doesNotThrow(() => encodeRingKeyed(verbRequest(6, argWith('vs', arrayOf(1000)))));
  assert.doesNotThrow(() => encodeRingKeyed(verbRequest(7, argWith('kvs', arrayOf(1)))));
  refusedByWriter(verbRequest(6, argWith('vs', arrayOf(0))), /push many takes 1 to 1000 elements and this one has none/, 'an empty list');
  refusedByWriter(verbRequest(7, document(element(0x0a, 'kvs', new Uint8Array(0)))), /put many takes 1 to 1000 elements and this one has none/, 'a null list');
});

test('the count is the edge rule: a document of any other shape is the owner\'s to refuse, and a single push is not counted', () => {
  assert.doesNotThrow(() => encodeRingKeyed(verbRequest(6, document(element(0x10, 'vs', int32(5))))), 'a member that is no list');
  assert.doesNotThrow(() => encodeRingKeyed(verbRequest(6, document(element(0x04, 'vs', arrayOf(2000)), element(0x10, 'x', int32(1))))), 'two members');
  assert.doesNotThrow(() => encodeRingKeyed(verbRequest(1, argWith('vs', arrayOf(2000)))), 'a push of one element names a list of 2000 as its own business');
});

// ---- the frozen row ---------------------------------------------------------------------------------

interface Row { name: string; request: { payload_hex: string }; response: { payload_json: { message: string } } }

test('the corpus row of a push many with 1001 elements is refused by the reader in the words of the server\'s answer', () => {
  const row = (loadDriverVectors().vectors as unknown as Row[]).find((candidate) => candidate.name === 'ring store: push many refused, more than 1000 elements') as Row;
  const first = row.response.payload_json.message.split('. Nothing was written')[0] as string;
  assert.match(first, /^push many takes 1 to 1000 elements .* 1001 elements in 14920 bytes$/);
  assert.throws(() => decodeRingKeyed(hexToBytes(row.request.payload_hex)), (error: unknown) => error instanceof ProtocolError && error.message.includes(first));
});
