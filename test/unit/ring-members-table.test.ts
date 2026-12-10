// SPDX-License-Identifier: Apache-2.0
//
// The members blob and the slot table of a topology reply. Every length is checked against the bytes
// left before anything is made from it, every number is the shortest form of its varint, and a refusal
// names the member of the reply that is wrong. The rows of the corpus are the reference for what a
// good reply holds; the bytes of a bad one are written here by hand.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ProtocolError } from '../../src/errors.js';
import { decodeRingMembers, dialAddress } from '../../src/ring/members.js';
import { decodeRingSlotTable } from '../../src/ring/slot-table.js';
import { join } from '../helpers/raw-bson.js';
import { blobOf, memberRow, rotation, tableOf, uvarint } from '../helpers/ring-topology.js';

const node = (id: string, state = 2, flags = 1): Uint8Array => memberRow(state, flags, id, '192.0.2.1:4433', '');
const refusedAs = (run: () => unknown, member: string, label: string): void =>
  assert.throws(run, (error: unknown) => error instanceof ProtocolError && error.message.startsWith(`${member}:`) && /Report this reply/.test(error.message), label);

test('a members blob decodes to its members: state, the vote bit, the id and the two addresses', () => {
  const members = decodeRingMembers(blobOf(memberRow(2, 1, 'node-a', '192.0.2.1:4433', 'a.example:7434'), memberRow(3, 0, 'node-b', '192.0.2.2:4433', ''), memberRow(4, 1, 'node-c', 'c:1', 'c.example:2')));
  assert.deepEqual(members, [
    { id: 'node-a', state: 'active', votes: true, dataAddr: '192.0.2.1:4433', clientAddr: 'a.example:7434' },
    { id: 'node-b', state: 'down', votes: false, dataAddr: '192.0.2.2:4433', clientAddr: '' },
    { id: 'node-c', state: 'leaving', votes: true, dataAddr: 'c:1', clientAddr: 'c.example:2' },
  ]);
});

test('a members blob is refused for each way the node refuses one, naming the members', () => {
  const valid = node('node-a');
  const cases: [string, Uint8Array][] = [
    ['the count is not the shortest varint', Uint8Array.of(0x81, 0x00, ...valid)],
    ['the count is above 65535', Uint8Array.of(...uvarint(65536), ...new Uint8Array(10))],
    ['the count is more than the bytes after it can hold', Uint8Array.of(5, ...valid)],
    ['the state byte is 0', blobOf(node('node-a', 0))],
    ['the state is joining', blobOf(node('node-a', 1))],
    ['the state is dead', blobOf(node('node-a', 5))],
    ['the state byte is above 5', blobOf(node('node-a', 6))],
    ['flags bit 1 is set', blobOf(node('node-a', 2, 0x02))],
    ['flags bit 7 is set', blobOf(node('node-a', 2, 0x80))],
    ['the id is empty', blobOf(memberRow(2, 1, '', '192.0.2.1:4433', ''))],
    ['the id is 257 bytes', blobOf(memberRow(2, 1, 'n'.repeat(257), '192.0.2.1:4433', ''))],
    ['the id is not UTF-8', blobOf(memberRow(2, 1, Uint8Array.of(0x6e, 0xff), '192.0.2.1:4433', ''))],
    ['the data address is empty', blobOf(memberRow(2, 1, 'node-a', '', ''))],
    ['the data address is 257 bytes', blobOf(memberRow(2, 1, 'node-a', 'd'.repeat(257), ''))],
    ['the data address holds a NUL', blobOf(memberRow(2, 1, 'node-a', '192.0.2.1\0:4433', ''))],
    ['the data address is not UTF-8', blobOf(memberRow(2, 1, 'node-a', Uint8Array.of(0x31, 0xff), ''))],
    ['the client address is 257 bytes', blobOf(memberRow(2, 1, 'node-a', 'd:1', 'c'.repeat(257)))],
    ['the client address holds a NUL', blobOf(memberRow(2, 1, 'node-a', 'd:1', 'a.example\0:7434'))],
    ['the client address is not UTF-8', blobOf(memberRow(2, 1, 'node-a', 'd:1', Uint8Array.of(0x61, 0xff)))],
    ['the ids are out of order', blobOf(node('node-b'), valid)],
    ['an id is listed twice', blobOf(valid, valid)],
    ['a byte follows the last member', Uint8Array.of(...blobOf(valid), 0)],
    ['a member is cut short', blobOf(valid).subarray(0, blobOf(valid).length - 3)],
    ['the count has no member', Uint8Array.of(1)],
    ['the blob is empty', new Uint8Array(0)],
  ];
  for (const [name, blob] of cases) refusedAs(() => decodeRingMembers(blob), 'members', name);
});

test('a member at its limits is taken, and a claim of 65535 members in a few bytes is refused before any is made', () => {
  const long = memberRow(2, 1, 'n'.repeat(256), 'd'.repeat(256), 'c'.repeat(256));
  assert.equal(decodeRingMembers(blobOf(long))[0]?.id.length, 256);
  refusedAs(() => decodeRingMembers(Uint8Array.of(...uvarint(65535), ...new Uint8Array(100))), 'members', 'a claim the bytes cannot hold');
});

test('a member is dialled at its client address, and at nothing when that is not a usable host and port', () => {
  const dial = (clientAddr: string): string => dialAddress({ id: 'n', state: 'active', votes: true, dataAddr: 'd:1', clientAddr });
  const usable = ['a.example:7434', '[2001:db8::1]:7434', 'a.example:65535', '127.0.0.1:1'];
  for (const address of usable) assert.equal(dial(address), address, address);
  const unusable = ['', 'a.example', 'a.example:0', 'a.example:65536', 'x@a.example:7434', ':7434', 'a.example:7434 ', 'a.example:7434/x', '0.0.0.0:7434', '[::]:7434', '[::ffff:0.0.0.0]:7434', 'a.example:7x', 'a%b:1', 'a.example:'];
  for (const address of unusable) assert.equal(dial(address), '', JSON.stringify(address));
});

// ---- the table --------------------------------------------------------------------------------------

const named = (count: number) => decodeRingMembers(blobOf(...Array.from({ length: count }, (_, index) => node(`node-${String(index).padStart(5, '0')}`))));

test('a table ranks every slot of every member best first, for 3 members and for 130 (two-byte indices)', () => {
  for (const count of [3, 130]) {
    const members = named(count);
    const table = decodeRingSlotTable(tableOf(rotation(count)), members);
    for (const slot of [0, 1, 4962, 8191]) {
      const ranking = table.ranking(slot);
      assert.equal(ranking.length, count);
      ranking.forEach((member, place) => assert.equal(member.id, (members[(slot + place) % count] as { id: string }).id, `slot ${slot} place ${place}`));
    }
    assert.deepEqual(table.ranking(8192), []);
    assert.deepEqual(table.ranking(65535), []);
  }
});

test('the copies of a slot are the first replicas names of its ranking, down members included, and the owner is the first that is not down', () => {
  const members = decodeRingMembers(blobOf(node('a', 3), node('b'), node('c')));
  const table = decodeRingSlotTable(tableOf(() => [0, 1, 2]), members);
  assert.deepEqual(table.copies(5, 2).map((member) => member.id), ['a', 'b']);
  assert.deepEqual(table.copies(5, 9).map((member) => member.id), ['a', 'b', 'c'], 'a factor past the ranking is the whole ranking');
  assert.deepEqual(table.copies(5, 0), [], 'a factor under 1 has no copies');
  assert.equal(table.owner(5, 2)?.id, 'b');
  assert.equal(table.owner(5, 1), undefined, 'a copy set that is all down has no owner, and the next ranked member is not a copy');
  assert.equal(table.owner(8192, 2), undefined);
  assert.equal(table.owner(5, 0), undefined);
});

test('a table of no members is 8192 zero counts, and nothing else', () => {
  const table = decodeRingSlotTable(new Uint8Array(8192), []);
  assert.deepEqual(table.ranking(0), []);
  assert.deepEqual(table.copies(0, 2), []);
  assert.equal(table.owner(0, 1), undefined);
  for (const length of [8191, 8193]) refusedAs(() => decodeRingSlotTable(new Uint8Array(length), []), 'table', `${length} bytes`);
});

test('a table is refused for each way the node refuses one, naming the table', () => {
  const members = named(3);
  const good = tableOf(rotation(3));
  const withRow = (slot: number, row: number[]): Uint8Array => tableOf((at) => (at === slot ? row : rotation(3)(at)));
  const wide = named(130);
  const goodWide = tableOf(rotation(130));
  const cases: [string, ReturnType<typeof named>, Uint8Array][] = [
    ['shorter than a count and a rank for each slot', members, good.subarray(0, 8192 * 4 - 1)],
    ['a byte follows slot 8191', members, join(good, Uint8Array.of(0))],
    ['a slot lists fewer names than the members', members, withRow(7, [0, 1])],
    ['a slot lists more names than the members', members, withRow(7, [0, 1, 2, 0])],
    ['a rank index is not below the member count', members, withRow(7, [0, 1, 3])],
    ['a rank index is twice in a slot', members, withRow(7, [0, 1, 1])],
    ['a count is not the shortest varint', members, join(Uint8Array.of(0x83, 0x00), good.subarray(1))],
    ['a rank index is not the shortest varint', members, join(Uint8Array.of(0x03, 0x80, 0x00, 0x01, 0x02), good.subarray(4))],
    ['the table is empty', members, new Uint8Array(0)],
    ['a wide table ends one byte early', wide, goodWide.subarray(0, goodWide.length - 1)],
    ['a wide table ends inside a two-byte rank index', wide, join(goodWide.subarray(0, goodWide.length - 1), Uint8Array.of(0x80))],
    ['a byte follows a wide table', wide, join(goodWide, Uint8Array.of(0))],
  ];
  for (const [name, list, table] of cases) refusedAs(() => decodeRingSlotTable(table, list), 'table', name);
});

test('a table that cannot fit its members is refused by its length before the ranks are made', () => {
  const members = Array.from({ length: 65535 }, (_, index) => ({ id: `m${index}`, state: 'active' as const, votes: false, dataAddr: 'd:1', clientAddr: '' }));
  const before = process.memoryUsage().arrayBuffers;
  refusedAs(() => decodeRingSlotTable(new Uint8Array(1024), members), 'table', '65535 members and 1 KiB');
  assert.ok(process.memoryUsage().arrayBuffers - before < 1 << 20, 'nothing the size of 8192 ranks for each member is made first');
  refusedAs(() => decodeRingSlotTable(new Uint8Array(1 << 20), [...members, members[0] as (typeof members)[0]]), 'table', '65536 members');
});
