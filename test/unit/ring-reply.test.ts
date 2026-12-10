// SPDX-License-Identifier: Apache-2.0
//
// The reply decoder: every RING_REPLY of the corpus that answers a list, a count or a keyed request
// must decode, and write back to the same bytes and to the payload_json the frozen row holds; the
// members that go together are held to each other.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { extendedJsonFromBytes } from '../../src/codec/ejson.js';
import { ProtocolError } from '../../src/errors.js';
import { writeCanonical } from '../../src/ring/canonical.js';
import { decodeRingEntries, decodeRingReply, RING_REPLY_MEMBERS, type RingReply } from '../../src/ring/reply.js';
import { normalise } from '../helpers/compare.js';
import { bytesToHex, hexToBytes, loadDriverVectors } from '../helpers/vectors.js';
import { document, element, int32, join, stringElement } from '../helpers/raw-bson.js';

interface ExchangeRow {
  name: string;
  group: string;
  kind: string;
  request: { opcode: number; payload_hex: string };
  response: { opcode: number; payload_hex: string; payload_json?: Record<string, unknown> };
}

const exchanges = (loadDriverVectors().vectors as unknown as ExchangeRow[]).filter((row) => row.group === 'ring' && row.kind === 'exchange');
/** The replies to a list, a count and a keyed request: the opcodes whose requests this driver writes. */
export const replyRows = exchanges.filter((row) => row.response.opcode === 223 && [218, 219, 220].includes(row.request.opcode));

/** A reply as the document the wire writes: the inverse of the decoder, so a decoded reply can be held to its bytes. */
function documentOf(reply: RingReply): Uint8Array {
  const elements: Uint8Array[] = [];
  for (const [wireName, name] of Object.entries(RING_REPLY_MEMBERS)) {
    const value = (reply as Record<string, unknown>)[name];
    if (value === undefined) continue;
    if (name === 'id') {
      const typed = value as { type: number; bytes: Uint8Array };
      elements.push(element(typed.type, 'id', typed.bytes));
      continue;
    }
    const text = name === 'position' ? `${(value as { epoch: bigint }).epoch}:${(value as { seq: bigint }).seq}` : value;
    const single = writeCanonical('RingReplyDoc', { [wireName]: text });
    elements.push(single.subarray(4, single.length - 1));
  }
  return document(...elements);
}

test('the reply rows of lists, counts and keyed requests are there to be replayed', () => {
  assert.equal(replyRows.length, 52, 'the RING_REPLY answers to RING_LIST, RING_COUNT and RING_KEYED');
});

test('every reply row decodes, writes back to its payload_hex, and reads as its payload_json', () => {
  for (const row of replyRows) {
    const bytes = hexToBytes(row.response.payload_hex);
    const reply = decodeRingReply(bytes);
    const written = documentOf(reply);
    assert.equal(bytesToHex(written), row.response.payload_hex, `${row.name}: the decoded reply writes back`);
    assert.deepEqual(normalise(extendedJsonFromBytes(written)), normalise(row.response.payload_json), `${row.name}: the decoded reply is the row's payload_json`);
  }
});

test('a get reply, a page, a heap peek and a guard that did not hold carry what a caller reads', () => {
  const named = (name: string): RingReply => decodeRingReply(hexToBytes((replyRows.find((row) => row.name === name) as ExchangeRow).response.payload_hex));
  const get = named('ring keyed: get one document');
  assert.equal(get.found, true);
  assert.equal(get.elements?.length, 1);
  assert.equal(get.epoch, 4);
  assert.equal(get.stateSeq, 9);
  const page = named('ring keyed: a hashStore page carries the keys');
  assert.deepEqual(page.keys, ['grace', 'linus']);
  assert.equal(page.more, true);
  assert.equal(Buffer.from(page.cursor as Uint8Array).toString(), 'linus');
  const peek = named('ring keyed: a heapStore peek carries entry ids and priorities');
  assert.deepEqual(peek.priorities, [9, 5]);
  const refused = named('ring update guard refused');
  assert.equal(refused.writeOutcome, 'not_applied');
  assert.equal(refused.reason, 'guard');
  assert.ok(refused.document !== undefined && refused.position === undefined);
  const applied = replyRows.map((row) => decodeRingReply(hexToBytes(row.response.payload_hex))).find((reply) => reply.position !== undefined);
  assert.equal(typeof applied?.position?.epoch, 'bigint');
});

const reply = (...elements: Uint8Array[]): Uint8Array => document(...elements);
const int64 = (name: string, value: bigint): Uint8Array => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigInt64(0, value, true);
  return element(0x12, name, bytes);
};
const boolean = (name: string, value: boolean): Uint8Array => element(0x08, name, Uint8Array.of(value ? 1 : 0));
const binary = (name: string, bytes: Uint8Array): Uint8Array => element(0x05, name, join(int32(bytes.length), Uint8Array.of(0), bytes));
const array = (name: string, type: number, values: Uint8Array[]): Uint8Array => element(0x04, name, document(...values.map((value, index) => element(type, String(index), value))));

test('a reply refuses what a reply does not say: another kind of body, a member twice, members that disagree', () => {
  const refuse = (bytes: Uint8Array, pattern: RegExp, label: string): void => assert.throws(() => decodeRingReply(bytes), (error: unknown) => error instanceof ProtocolError && pattern.test(error.message), label);
  refuse(reply(stringElement('cmd', 'show_buckets')), /"cmd".*another kind of body/, 'an admin reply');
  refuse(reply(element(0x10, 'code', int32(4)), stringElement('message', 'x')), /"code" and "message".*another kind of body/, 'an error payload');
  refuse(reply(stringElement('served_by', 'a'), stringElement('future', 'x'), stringElement('future', 'y')), /"future" twice/, 'an unknown member twice');
  refuse(reply(stringElement('write_outcome', 'not_applied')), /carries no reason/, 'not_applied with no reason');
  refuse(reply(stringElement('write_outcome', 'applied'), stringElement('reason', 'guard')), /goes only with write_outcome not_applied/, 'a reason on an applied write');
  refuse(reply(stringElement('write_outcome', 'maybe')), /write_outcome "maybe" is not one of/, 'a word outside the four');
  refuse(reply(stringElement('guard_field', 'Status')), /no reason/, 'a guard_field with no reason');
  refuse(reply(boolean('document_truncated', true)), /without deduped/, 'a truncated document that was not deduped');
  refuse(reply(array('keys', 0x02, [Uint8Array.of(2, 0, 0, 0, 0x61, 0)])), /keys has 1 entries and elements has 0/, 'keys with no elements');
  refuse(reply(binary('lease', new Uint8Array(15))), /lease is 15 bytes/, 'a short lease');
  refuse(reply(int64('count', -1n)), /count is -1/, 'a negative count');
  refuse(reply(stringElement('position', '4:09')), /not epoch:seq in plain decimal/, 'a position with a leading zero');
  refuse(reply(stringElement('position', '9223372036854775808:1')), /above the BSON int64 range/, 'an epoch past int64');
  refuse(reply(stringElement('served_from', 'both')), /served_from is "both"/, 'a copy that is neither');
  refuse(reply(element(0x10, 'scanned', int32(1))), /scanned and skipped go together/, 'scanned without skipped');
  refuse(reply(binary('document', hexToBytes('0500000000')), stringElement('served_by', 'a')), /out of order/, 'members out of order');
  refuse(reply(binary('document', hexToBytes('0500000000'))), /no write_outcome/, 'a document on a read');
});

test('a reply of no members is a reply, and an unknown member alongside known ones is skipped', () => {
  assert.deepEqual(decodeRingReply(reply()), {});
  assert.deepEqual(decodeRingReply(reply(stringElement('served_by', 'node-a'), stringElement('a_future_member', 'x'))), { servedBy: 'node-a' });
});

test('a list page reads as its records, and a damaged one is refused naming the record', () => {
  const page = decodeRingReply(hexToBytes((replyRows.find((row) => row.name === 'ring list: the first page of a bucket') as ExchangeRow).response.payload_hex));
  const entries = decodeRingEntries(page.entries as Uint8Array);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.slot, 5737);
  assert.equal(Buffer.from(entries[0]?.encodedId as Uint8Array).toString('hex'), '506164610000');
  const blob = page.entries as Uint8Array;
  assert.throws(() => decodeRingEntries(blob.subarray(0, blob.length - 1)), /left|cut/, 'a record cut short');
  assert.throws(() => decodeRingEntries(Uint8Array.of(0x20, 0x00, 1, 0x50)), /slot 8192/, 'a slot past the last');
  assert.throws(() => decodeRingEntries(Uint8Array.of(0x00, 0x01, 0)), /id of 0 bytes/, 'an id of no bytes');
  assert.throws(() => decodeRingEntries(Uint8Array.of(0x00, 0x01)), /cut off|uvarint/, 'a missing length');
  assert.throws(() => decodeRingReply(reply(binary('entries', Uint8Array.of(0x20, 0x00, 1, 0x50)))), /entries are not a list page/, 'a reply whose page is damaged');
});
