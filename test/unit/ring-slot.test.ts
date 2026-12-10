// SPDX-License-Identifier: Apache-2.0
//
// The placement key and the slot of a document. A wrong slot reads and writes the wrong owner with no
// error, so the hand-written xxHash64 is held to the published answers and the placement to the 64
// rows the server generated with its own placement code; the copies and the owner of each row are held
// through a slot table that ranks the row's members as the row says.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { encodeStringId } from '../../src/ring/primitives.js';
import { ringPlacementKey, ringSlot, ringXxh64 } from '../../src/ring/slot.js';
import { decodeRingMembers } from '../../src/ring/members.js';
import { decodeRingSlotTable } from '../../src/ring/slot-table.js';
import { hexToBytes } from '../helpers/vectors.js';
import { loadRoutingVectors } from '../helpers/ring-vectors.js';
import { blobOf, memberRow, tableOf } from '../helpers/ring-topology.js';

const counting = (length: number): Uint8Array => Uint8Array.from({ length }, (_, index) => index);

test('xxHash64 (seed 0) gives the published answers on every path of the algorithm', () => {
  const answers: [string, Uint8Array, bigint][] = [
    ['empty', new Uint8Array(0), 0xef46db3751d8e999n],
    ['the letter a', new TextEncoder().encode('a'), 0xd24ec4f1a98c6e5bn],
    ['1 counting byte', counting(1), 0xe934a84adb052768n],
    ['3 counting bytes', counting(3), 0xe5c7bb4533bc65ddn],
    ['4 counting bytes', counting(4), 0xffced8604453cc1en],
    ['8 counting bytes', counting(8), 0x884a173614b81b8dn],
    ['31 counting bytes', counting(31), 0xc346d2b59b4d8ee1n],
    ['32 counting bytes', counting(32), 0xcbf59c5116ff32b4n],
    ['33 counting bytes', counting(33), 0x0c535d1acafb8eadn],
    ['64 counting bytes', counting(64), 0xf7c67301db6713f0n],
    ['100 counting bytes', counting(100), 0x6ac1e58032166597n],
  ];
  for (const [name, input, want] of answers) assert.equal(ringXxh64(input), want, name);
});

test('the placement key puts a length in front of the database and the bucket, so ("ab", "c") and ("a", "bc") differ', () => {
  const key = ringPlacementKey('app', 'Person', encodeStringId('p1'));
  assert.equal(Buffer.from(key).toString('hex'), '0361707006506572736f6e5070310000');
  assert.notDeepEqual(ringPlacementKey('ab', 'c', Uint8Array.of(0x10)), ringPlacementKey('a', 'bc', Uint8Array.of(0x10)));
});

test('the slot is the top 13 bits of the hash, for the six rows the server freezes', () => {
  const rows: [string, string, string, Uint8Array, number][] = [
    ['app.Person p1', 'app', 'Person', encodeStringId('p1'), 4962],
    ['app.Users ada', 'app', 'Users', encodeStringId('ada'), 5737],
    ['app.Users with a null id', 'app', 'Users', Uint8Array.of(0x10), 4259],
    ['empty database and bucket', '', '', encodeStringId('x'), 1089],
    ['a and bc with a null id', 'a', 'bc', Uint8Array.of(0x10), 16],
    ['ab and c with a null id', 'ab', 'c', Uint8Array.of(0x10), 7264],
  ];
  for (const [name, database, bucket, encodedId, slot] of rows) assert.equal(ringSlot(database, bucket, encodedId), slot, name);
  for (let index = 0; index < 2000; index += 1) assert.ok(ringSlot('app', 'Users', encodeStringId(`key-${index}`)) < 8192);
});

test('a database name over 127 bytes has a two-byte length in the key, and the multi-byte text is hashed as UTF-8', () => {
  const long = 'd'.repeat(200);
  const key = ringPlacementKey(long, 'b', Uint8Array.of(0x10));
  assert.deepEqual(Array.from(key.subarray(0, 2)), [0xc8, 0x01]);
  assert.equal(ringPlacementKey('é', 'b', Uint8Array.of(0x10))[0], 2, 'two bytes of UTF-8, not one character');
});

test('every placement of ring-routing.json lands in the server\'s slot, and encodes its id as the server does', () => {
  const vectors = loadRoutingVectors();
  assert.equal(vectors.placements.length, 64);
  for (const [row, placement] of vectors.placements.entries()) {
    const encoded = encodeStringId(placement.id);
    assert.equal(Buffer.from(encoded).toString('hex'), placement.encoded_id_hex, `placement ${row}: the id ${placement.id}`);
    assert.equal(ringSlot(placement.database, placement.bucket, hexToBytes(placement.encoded_id_hex)), placement.slot, `placement ${row}: ${placement.id} of ${placement.database}.${placement.bucket}`);
  }
});

test('the copies and the owner of every placement follow from a table that ranks the row\'s copies first', () => {
  const vectors = loadRoutingVectors();
  const states = new Map(vectors.members.map((member) => [member.id, member.state]));
  const ids = vectors.members.map((member) => member.id);
  assert.deepEqual(ids, [...ids].sort(), 'the members are listed by id, as a members blob is');
  const stateByte = (id: string): number => (states.get(id) === 'down' ? 3 : 2);
  const members = decodeRingMembers(blobOf(...ids.map((id) => memberRow(stateByte(id), 1, id, `${id}:4433`, ''))));
  const rf = new Map(vectors.databases.map((database) => [database.name, database.rf]));
  for (const [row, placement] of vectors.placements.entries()) {
    const ranked = [...placement.copies.map((id) => ids.indexOf(id)), ...ids.map((_, index) => index).filter((index) => !placement.copies.map((id) => ids.indexOf(id)).includes(index))];
    const table = decodeRingSlotTable(tableOf((slot) => (slot === placement.slot ? ranked : ids.map((_, index) => index))), members);
    const replicas = rf.get(placement.database) as number;
    assert.deepEqual(table.copies(placement.slot, replicas).map((member) => member.id), placement.copies, `placement ${row}: copies`);
    assert.equal(table.owner(placement.slot, replicas)?.id ?? '', placement.owner, `placement ${row}: owner (none is empty)`);
  }
});
