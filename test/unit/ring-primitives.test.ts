// SPDX-License-Identifier: Apache-2.0
//
// The pieces every RING_KEYED payload starts with: the 20-byte prologue, the class byte, the 40-byte
// header and the encoded document id, plus the uvarint the member and slot tables use. The frozen
// ring-inputs rows are the reference: each keyed row's payload begins with exactly these bytes.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError, ProtocolError } from '../../src/errors.js';
import {
  decodePrologue,
  decodeStringId,
  encodeHeader,
  encodePrologue,
  encodeStringId,
  encodeUvarint,
  readUvarint,
} from '../../src/ring/primitives.js';
import { bytesToHex, hexToBytes } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';

const keyedRows = loadRingInputs().rows.filter((row) => row.opcode === 220 && (row.input['write'] !== undefined || row.input['read'] !== undefined));

test('the keyed rows are there to be replayed', () => {
  assert.ok(keyedRows.length >= 40, `expected the keyed rows of the corpus, found ${keyedRows.length}`);
});

test('prologue, header and id rows encode to their bytes', () => {
  let stringIds = 0;
  for (const row of keyedRows) {
    const form = (row.input['write'] ?? row.input['read']) as Record<string, any>;
    const prologue = row.input['prologue'] as Record<string, any> | undefined;
    const payload = hexToBytes(row.payload_hex);
    const where = `row "${row.row}"`;

    const writtenPrologue = encodePrologue({ epoch: prologue?.['epoch'] ?? 0, stateSeq: prologue?.['state_seq'] ?? 0, deadlineMs: prologue?.['deadline_ms'] ?? 0 });
    assert.equal(bytesToHex(writtenPrologue), bytesToHex(payload.subarray(0, 20)), `${where}: prologue`);

    assert.equal(payload[20], form['class'], `${where}: class byte follows the prologue`);

    const header = encodeHeader({ bucketId: form['bucket_id'], declVersion: form['decl_version'], schemaSeen: form['schema_seen'] });
    assert.equal(header.length, 40);
    assert.equal(bytesToHex(header), bytesToHex(payload.subarray(21, 61)), `${where}: header`);

    const id = hexToBytes(form['id_hex']);
    assert.equal(bytesToHex(payload.subarray(61, 61 + id.length)), form['id_hex'], `${where}: the id follows the header`);
    // The corpus also holds rows with ids of other tags; the driver writes and reads string ids only.
    if (id[0] === 0x50) {
      const decoded = decodeStringId(id);
      assert.equal(decoded.width, id.length, `${where}: the id is one component`);
      assert.equal(bytesToHex(encodeStringId(decoded.id)), form['id_hex'], `${where}: the id re-encodes`);
      stringIds += 1;
    }
  }
  assert.ok(stringIds >= 30, `only ${stringIds} string ids were replayed`);
});

test('the prologue reads back what it wrote, and a short one is refused', () => {
  const bytes = encodePrologue({ epoch: 4n, stateSeq: 9, deadlineMs: 5000 });
  assert.equal(bytesToHex(bytes), '000000000000000400000000000000090000' + '1388');
  assert.deepEqual(decodePrologue(bytes), { epoch: 4n, stateSeq: 9n, deadlineMs: 5000 });
  assert.throws(() => decodePrologue(bytes.subarray(0, 19)), ProtocolError);
});

test('the prologue and the header refuse what a counter cannot hold', () => {
  assert.throws(() => encodePrologue({ epoch: -1, stateSeq: 0, deadlineMs: 0 }), InvalidArgumentError);
  assert.throws(() => encodePrologue({ epoch: 0, stateSeq: 2n ** 64n, deadlineMs: 0 }), InvalidArgumentError);
  assert.throws(() => encodePrologue({ epoch: 0, stateSeq: 0, deadlineMs: 2 ** 32 }), InvalidArgumentError);
  assert.throws(() => encodePrologue({ epoch: 1.5, stateSeq: 0, deadlineMs: 0 }), /epoch/);
  assert.throws(() => encodeHeader({ bucketId: 1n, declVersion: -1, schemaSeen: 0 }), /declaration version/);
  assert.throws(() => encodeHeader({ bucketId: 1n, declVersion: 0, schemaSeen: 2n ** 63n }), InvalidArgumentError);
  assert.throws(() => encodeHeader({ bucketId: 2n ** 64n, declVersion: 0, schemaSeen: 0 }), /bucket id/);
});

test('a client header ends in a zero prevEnd: only the ordering node sets it', () => {
  const header = encodeHeader({ bucketId: 0xffffffffffffffffn, declVersion: 1, schemaSeen: 2 });
  assert.equal(bytesToHex(header), 'ffffffffffffffff' + '0000000000000001' + '0000000000000002' + '00'.repeat(16));
});

test('a string id is the tag 0x50, the bytes with each zero as 00 FF, then 00 00', () => {
  assert.equal(bytesToHex(encodeStringId('Ada')), '5041646100' + '00');
  assert.equal(bytesToHex(encodeStringId('a\u0000b')), '50' + '61' + '00ff' + '62' + '0000');
  assert.equal(bytesToHex(encodeStringId('')), '50' + '0000');
  assert.equal(bytesToHex(encodeStringId('é')), '50c3a9' + '0000');
});

test('an id may take 1024 bytes encoded and not one more, each zero counting two', () => {
  assert.equal(encodeStringId('a'.repeat(1021)).length, 1024);
  assert.throws(() => encodeStringId('a'.repeat(1022)), /1024/);
  assert.equal(encodeStringId('\u0000'.repeat(510)).length, 1 + 1020 + 2 + 0);
  assert.throws(() => encodeStringId('\u0000'.repeat(511)), InvalidArgumentError);
});

test('an id that is not text is refused before any byte is written', () => {
  assert.throws(() => encodeStringId('\ud800'), /UTF-8/);
  assert.throws(() => encodeStringId(5 as unknown as string), InvalidArgumentError);
});

test('an id is read back, and every malformed one is refused', () => {
  assert.deepEqual(decodeStringId(hexToBytes('5041646100' + '00' + 'ee')), { id: 'Ada', width: 6 });
  assert.deepEqual(decodeStringId(hexToBytes('50' + '61' + '00ff' + '62' + '0000')), { id: 'a\u0000b', width: 7 });
  for (const [what, hex] of [
    ['empty', ''],
    ['another tag', '20' + '0000'],
    ['no terminator', '5041'],
    ['a zero then nothing', '504100'],
    ['a zero then a stray byte', '50' + '0001' + '0000'],
    ['bytes that are not UTF-8', '50' + 'ff' + '0000'],
  ] as const) {
    assert.throws(() => decodeStringId(hexToBytes(hex)), ProtocolError, what);
  }
  assert.throws(() => decodeStringId(Uint8Array.from([0x50, ...new Array(1030).fill(0x41), 0, 0])), ProtocolError, 'past the cap');
});

test('a uvarint is the shortest form of its number', () => {
  for (const [value, hex] of [
    [0, '00'],
    [1, '01'],
    [127, '7f'],
    [128, '8001'],
    [300, 'ac02'],
    [16383, 'ff7f'],
    [16384, '808001'],
    [Number.MAX_SAFE_INTEGER, 'ffffffffffffff0f'],
  ] as const) {
    assert.equal(bytesToHex(encodeUvarint(value)), hex, `encode ${value}`);
    assert.deepEqual(readUvarint(hexToBytes(hex), 0), { value, width: hex.length / 2 }, `read ${hex}`);
  }
  assert.equal(bytesToHex(encodeUvarint(2n ** 64n - 1n)), 'ffffffffffffffffff01');
});

test('a uvarint is read from where it starts, and the next member is left alone', () => {
  assert.deepEqual(readUvarint(hexToBytes('ee' + 'ac02' + 'ff'), 1), { value: 300, width: 2 });
});

test('a uvarint that is not the shortest form, is cut off, or overflows is refused', () => {
  for (const [what, hex] of [
    ['a padded zero', '8000'],
    ['a padded one', '818000'],
    ['cut off', '80'],
    ['empty', ''],
    ['eleven bytes', 'ffffffffffffffffffff01'],
    ['past 64 bits', 'ffffffffffffffffff02'],
    ['past 2^53', 'ffffffffffffff1f'],
  ] as const) {
    assert.throws(() => readUvarint(hexToBytes(hex), 0), ProtocolError, what);
  }
  assert.throws(() => encodeUvarint(-1), InvalidArgumentError);
  assert.throws(() => encodeUvarint(1.5), InvalidArgumentError);
  assert.throws(() => encodeUvarint(2n ** 64n), InvalidArgumentError);
});
