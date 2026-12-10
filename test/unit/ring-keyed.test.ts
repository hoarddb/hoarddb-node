// SPDX-License-Identifier: Apache-2.0
//
// The keyed codec: the nine bytes of a RING_KEYED request that a developer's call turns into. Every
// request row of ring-inputs.json whose class this driver writes must write its payload_hex, read
// back, and write again to the same bytes; every refused row must be refused (the writer from its
// intent where a typed call can form it, the reader from the bytes otherwise). The frozen rows are the
// reference: nothing here is derived from the Go codec at run time.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError, ProtocolError } from '../../src/errors.js';
import { decodeRingKeyed, encodeRingKeyed, type RingKeyedRequest } from '../../src/ring/keyed.js';
import { decodeRingReadOptions, encodeRingReadOptions } from '../../src/ring/options.js';
import { bytesToHex, hexToBytes, loadDriverVectors } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { KEYED_CLASSES_OF_UNIT_3, keyedRequestOf, readOf, writeOf } from '../helpers/ring-keyed-rows.js';

const inputs = loadRingInputs();
const keyedRows = inputs.rows.filter((row) => row.opcode === 220);
const classOf = (row: { input: Record<string, any> }): number => (row.input['write'] ?? row.input['read'])['class'];
const replayed = keyedRows.filter((row) => KEYED_CLASSES_OF_UNIT_3.includes(classOf(row)));

test('the keyed rows of this unit are there to be replayed', () => {
  assert.equal(keyedRows.length, 70, 'every RING_KEYED row of ring-inputs.json');
  assert.equal(replayed.length, 67, 'the rows of the classes 01 to 09, 81 to 84, 87 to 89 and 8B');
  for (const klass of KEYED_CLASSES_OF_UNIT_3) assert.ok(replayed.some((row) => classOf(row) === klass), `a row for class 0x${klass.toString(16)}`);
});

test('every class 01 to 09 and 81 to 84 input row (and 87, 88, 89, 8B) writes its payload_hex', () => {
  for (const row of replayed) {
    assert.equal(bytesToHex(encodeRingKeyed(keyedRequestOf(row.input))), row.payload_hex, row.row);
  }
});

test('every one of those rows reads back, and writes again to the same bytes', () => {
  for (const row of replayed) {
    const read = decodeRingKeyed(hexToBytes(row.payload_hex));
    assert.equal(bytesToHex(encodeRingKeyed(read)), row.payload_hex, row.row);
  }
});

test('a class this driver does not write yet is refused by name, and nothing is sent', () => {
  for (const row of keyedRows.filter((candidate) => !KEYED_CLASSES_OF_UNIT_3.includes(classOf(candidate)))) {
    assert.throws(() => encodeRingKeyed(keyedRequestOf(row.input)), (error: unknown) => error instanceof InvalidArgumentError && /does not write/.test(error.message), row.row);
  }
});

const vectors = loadDriverVectors().vectors as unknown as { name: string; group: string; kind: string; request?: { opcode: number; payload_hex: string }; refuse?: { direction: string } }[];
const refusedKeyed = vectors.filter((row) => row.group === 'ring' && row.kind === 'refuse' && row.refuse?.direction === 'request' && row.request?.opcode === 220);

test('the refused RING_KEYED rows are the eight of the corpus', () => {
  assert.equal(refusedKeyed.length, 8);
});

test('every refused keyed row is refused: the writer from its intent, the reader from its bytes', () => {
  const intents = new Map(inputs.intents.map((intent) => [intent.row, intent]));
  let fromIntent = 0;
  for (const row of refusedKeyed) {
    const request = row.request as { payload_hex: string };
    assert.throws(() => decodeRingKeyed(hexToBytes(request.payload_hex)), (error: unknown) => error instanceof ProtocolError, `${row.name}: the reader refuses the bytes`);
    const intent = intents.get(row.name);
    if (intent === undefined) continue;
    fromIntent += 1;
    assert.equal(intent.payload_hex, request.payload_hex, `${row.name}: the intent is for this row`);
    const form = intent.intent as Record<string, any>;
    const first = (intent.refused.message.split('. ')[0] as string).replace(/\.$/, '');
    assert.throws(
      () => encodeRingKeyed(keyedRequestOf(form)),
      (error: unknown) => error instanceof InvalidArgumentError && error.message.includes(first),
      `${row.name}: the writer refuses the intent, saying ${first}`,
    );
  }
  assert.equal(fromIntent, 3, 'three of the eight are requests a typed call can form');
});

// ---- the write classes ------------------------------------------------------------------------------

const header = { bucketId: 2254663609795936277n, declVersion: 1, schemaSeen: 1, encodedId: hexToBytes('506164610000') };
const prologue = { epoch: 4, stateSeq: 9, deadlineMs: 5000 };
const text = (value: string): Uint8Array => hexToBytes('02' + (value.length + 1).toString(16).padStart(2, '0') + '000000' + Buffer.from(value).toString('hex') + '00');

test('an update carries its trailer byte, and a guard and a return mode set its bits', () => {
  const plain = encodeRingKeyed({ prologue, write: { class: 2, ...header, fields: [{ fieldId: 2, updateOp: 1, value: text('x') }] } });
  assert.equal(plain[plain.length - 1], 0x00, 'the trailer of a plain update');
  const guarded = encodeRingKeyed({ prologue, write: { class: 2, ...header, fields: [{ fieldId: 2, updateOp: 1, value: text('x') }], guard: [{ fieldId: 3, value: text('y') }], returnMode: 2 } });
  const trailerAt = plain.length - 1;
  assert.equal(guarded[trailerAt], 0x05, 'guard bit and return before at bit 1');
  assert.equal(guarded[trailerAt + 1], 1, 'one guard term');
  const deleted = encodeRingKeyed({ prologue, write: { class: 4, ...header, returnMode: 2 } });
  assert.equal(deleted[deleted.length - 1], 0x04);
});

test('the guard and return rules of the wire are refused before any byte is sent', () => {
  const update = (extra: Record<string, unknown>): RingKeyedRequest => ({ prologue, write: { class: 2, ...header, fields: [{ fieldId: 2, updateOp: 1, value: text('x') }], ...extra } });
  const refuse = (request: RingKeyedRequest, pattern: RegExp, label: string): void =>
    assert.throws(() => encodeRingKeyed(request), (error: unknown) => error instanceof InvalidArgumentError && pattern.test(error.message), label);
  refuse(update({ guard: [{ fieldId: 1, value: text('y') }] }), /ids 0 and 1 are reserved/, 'field id 1');
  refuse(update({ guard: [{ fieldId: 3, value: text('y') }, { fieldId: 3, value: text('z') }] }), /ascend/, 'a repeat');
  refuse(update({ guard: [{ fieldId: 3, value: new Uint8Array(0) }] }), /no value/, 'an empty term');
  refuse(update({ guard: Array.from({ length: 17 }, (_, index) => ({ fieldId: index + 2, value: text('y') })) }), /17 terms/, 'seventeen terms');
  refuse(update({ returnMode: 3 }), /return mode 3/, 'a return mode of 3');
  refuse({ prologue, write: { class: 4, ...header, returnMode: 1 } }, /cannot return the document after/, 'return after on a delete');
  refuse({ prologue, write: { class: 1, ...header, idValue: text('ada'), fields: [], returnMode: 1 } }, /takes no guard and no return/, 'a return on an insert');
  assert.doesNotThrow(() => encodeRingKeyed(update({ guard: Array.from({ length: 16 }, (_, index) => ({ fieldId: index + 2, value: text('y') })) })), 'sixteen terms');
});

test('the field rules of a write are refused naming the class and the field', () => {
  const refuse = (write: Record<string, unknown>, pattern: RegExp, label: string): void =>
    assert.throws(() => encodeRingKeyed({ prologue, write: { ...header, ...write } as RingKeyedRequest['write'] & object }), (error: unknown) => error instanceof InvalidArgumentError && pattern.test(error.message), label);
  refuse({ class: 1, fields: [{ fieldId: 2, value: text('x') }] }, /id value/, 'an insert with no id value');
  refuse({ class: 4, idValue: text('x') }, /does not carry an id value/, 'a delete with an id value');
  refuse({ class: 1, idValue: text('ada'), fields: [{ fieldId: 0, value: text('x') }] }, /field id 0 is never allocated/, 'field id 0');
  refuse({ class: 1, idValue: text('ada'), fields: [{ fieldId: 2, value: text('x') }, { fieldId: 2, value: text('y') }] }, /field id 2 appears twice/, 'a repeated field');
  refuse({ class: 1, idValue: text('ada'), fields: [{ fieldId: 2 }] }, /field 2 has no value/, 'an insert field with no value');
  refuse({ class: 2, fields: [{ fieldId: 2, updateOp: 10, value: text('x') }] }, /update code 0x0a/, 'an update code of 10');
  refuse({ class: 2, fields: [{ fieldId: 2, updateOp: 9, value: new Uint8Array(3) }] }, /2-byte field id/, 'a rename of the wrong width');
  refuse({ class: 4, fields: [{ fieldId: 2 }] }, /DELETE carries no fields/, 'a delete with a field');
  refuse({ class: 5, fields: [] }, /exactly one store field/, 'a store verb with no field');
  refuse({ class: 5, fields: [{ fieldId: 2, verb: 8, value: new Uint8Array(0) }] }, /store verb 8/, 'a verb of 8');
  refuse({ class: 1, idValue: text('ada'), fields: [{ fieldId: 2, updateOp: 1, value: text('x') }] }, /does not use an update code/, 'an update code on an insert');
  refuse({ class: 6, fields: [{ fieldId: 5 }], count: 0 }, /count 0.*1 to 65535/, 'a claim of none');
  refuse({ class: 6, fields: [{ fieldId: 5 }], count: 65536 }, /count 65536.*1 to 65535/, 'a claim over 65535');
  refuse({ class: 6, fields: [] }, /exactly one store field/, 'a claim with no field');
  refuse({ class: 7, fields: [{ fieldId: 5 }] }, /16-byte lease id/, 'an ack with no lease');
  refuse({ class: 8, fields: [{ fieldId: 5 }], lease: new Uint8Array(15) }, /16-byte lease id/, 'a release with a short lease');
  refuse({ class: 9, fields: [{ fieldId: 5 }], lease: new Uint8Array(16) }, /until/, 'an extend with no deadline');
  refuse({ class: 7, fields: [{ fieldId: 5 }], lease: new Uint8Array(16), count: 1 }, /does not use a count/, 'a count on an ack');
  refuse({ class: 6, fields: [{ fieldId: 5 }], count: 1, lease: new Uint8Array(16) }, /does not name a lease/, 'a lease on a claim');
  refuse({ class: 8, fields: [{ fieldId: 5 }], lease: new Uint8Array(16), until: 5000 }, /does not use until/, 'a deadline on a release');
  refuse({ class: 6, fields: [{ fieldId: 5, verb: 1 }], count: 1 }, /does not use a store verb/, 'a verb on a claim');
  refuse({ class: 0x7f }, /neither a write/, 'an unknown class');
  refuse({ class: 4, encodedId: new Uint8Array(0) }, /document id encoding/, 'an empty id');
  refuse({ class: 4, encodedId: hexToBytes('5061646100') }, /document id encoding/, 'an id that does not end');
});

test('a store verb argument is one BSON document, and a pop may send none', () => {
  const verb = (verbCode: number, arg: Uint8Array): RingKeyedRequest => ({ prologue, write: { class: 5, ...header, fields: [{ fieldId: 4, verb: verbCode, value: arg }] } });
  assert.doesNotThrow(() => encodeRingKeyed(verb(2, new Uint8Array(0))), 'a pop with no argument');
  assert.throws(() => encodeRingKeyed(verb(1, new Uint8Array(0))), (error: unknown) => error instanceof InvalidArgumentError && /needs a BSON arg/.test(error.message));
  assert.throws(() => encodeRingKeyed(verb(1, Uint8Array.from([1, 2, 3]))), (error: unknown) => error instanceof InvalidArgumentError && /not a valid BSON document/.test(error.message));
  assert.throws(() => encodeRingKeyed(verb(1, new Uint8Array(1024 * 1024 + 1))), (error: unknown) => error instanceof InvalidArgumentError && /at most 1048576 bytes/.test(error.message));
});

// ---- the read classes -------------------------------------------------------------------------------

test('the read rules of the wire are refused naming the class and the member', () => {
  const refuse = (read: Record<string, unknown>, pattern: RegExp, label: string): void =>
    assert.throws(() => encodeRingKeyed({ prologue, read: { ...header, ...read } as RingKeyedRequest['read'] & object }), (error: unknown) => error instanceof InvalidArgumentError && pattern.test(error.message), label);
  refuse({ class: 0x82, fieldId: 4, limit: 0 }, /asks for count 0 and it must be 1 to 100/, 'a peek of 0');
  refuse({ class: 0x83, fieldId: 4, limit: 1001 }, /asks for limit 1001 and it must be 1 to 1000/, 'a page of 1001');
  refuse({ class: 0x83, fieldId: 4 }, /asks for limit/, 'a page with no limit');
  refuse({ class: 0x84, fieldId: 4, limit: 3 }, /takes no count or limit/, 'a count with a limit');
  refuse({ class: 0x81, fieldId: 4 }, /names no store field/, 'a get with a field id');
  refuse({ class: 0x84 }, /field id 0 is never allocated/, 'a count with no field');
  refuse({ class: 0x88, fieldId: 4 }, /names the element key/, 'a store_get with no key');
  refuse({ class: 0x88, fieldId: 4, key: 'k'.repeat(1025) }, /1025 bytes/, 'a key of 1025');
  refuse({ class: 0x88, fieldId: 4, key: '\ud800' }, /not valid UTF-8/, 'a key that is not text');
  refuse({ class: 0x84, fieldId: 4, key: 'k' }, /names no element key/, 'a key on a count');
  refuse({ class: 0x82, fieldId: 4, limit: 1, after: new Uint8Array(1) }, /takes no cursor/, 'a cursor on a peek');
  refuse({ class: 0x83, fieldId: 4, limit: 1, after: new Uint8Array(2060) }, /at most 2059/, 'a cursor of 2060');
  refuse({ class: 0x89, fieldNames: [] }, /fields is empty/, 'get_fields with no names');
  refuse({ class: 0x89, fieldNames: ['A', 'A'] }, /"A" twice/, 'get_fields with a name twice');
  refuse({ class: 0x89, fieldNames: ['A'], fieldId: 4 }, /names scalar fields/, 'get_fields with a field id');
  refuse({ class: 0x81, fieldNames: ['A'] }, /names no scalar fields/, 'names on a get');
  refuse({ class: 0x84, fieldId: 4, options: { local: true } }, /takes no options/, 'options on a count');
  refuse({ class: 0x87, fieldId: 4 }, /16-byte lease id/, 'a lease_get with no lease');
  refuse({ class: 0x87, fieldId: 4, lease: new Uint8Array(16) }, /all zeros.*claim first/, 'a lease_get of the zero lease a claim of nothing returns');
  refuse({ class: 0x81, lease: hexToBytes('5c'.repeat(16)) }, /names no lease/, 'a lease on a get');
  refuse({ class: 0x87, fieldId: 4, lease: hexToBytes('5c'.repeat(16)), limit: 1 }, /takes no count or limit/, 'a limit on a lease_get');
  refuse({ class: 0x81, bucketId: -1 }, /counter|outside/, 'a negative bucket id');
});

test('a store list sends its cursor, and a page and a key are written as the wire writes them', () => {
  const page = encodeRingKeyed({ prologue, read: { class: 0x83, ...header, fieldId: 4, limit: 2, after: hexToBytes('50616461 0000'.replace(' ', '')) } });
  assert.equal(bytesToHex(page).slice(-24), '0004' + '0002' + '0006' + '506164610000', 'field, limit, cursor length, cursor');
  const keyed = encodeRingKeyed({ prologue, read: { class: 0x88, ...header, fieldId: 4, key: 'grace' } });
  assert.equal(bytesToHex(keyed).slice(-18), '0004' + '0005' + Buffer.from('grace').toString('hex'));
});

// ---- the options trailer ----------------------------------------------------------------------------

test('options that name nothing are no trailer at all, and an empty trailer has no encoding', () => {
  assert.equal(encodeRingReadOptions(undefined).length, 0);
  assert.equal(encodeRingReadOptions({}).length, 0);
  assert.equal(encodeRingReadOptions({ expand: [] }).length, 0);
  assert.throws(() => decodeRingReadOptions(hexToBytes('0500000000'.replace(/^/, '0005'))), ProtocolError, 'a trailer of the empty document');
});

test('the trailer is its length and one canonical document, and it reads back', () => {
  const written = encodeRingReadOptions({ local: true, expand: [{ field: 'Author', fields: ['Name'] }, { bucket: 'User', database: 'app' }] });
  const length = (written[0] as number) * 256 + (written[1] as number);
  assert.equal(length, written.length - 2);
  const read = decodeRingReadOptions(written);
  assert.deepEqual(read.options, { local: true, expand: [{ field: 'Author', fields: ['Name'] }, { database: 'app', bucket: 'User' }] });
  assert.equal(read.used, written.length);
});

test('the trailer refuses nine expansions, a database with no bucket, an empty fields list and a field written twice', () => {
  const refuse = (options: Parameters<typeof encodeRingReadOptions>[0], pattern: RegExp, label: string): void =>
    assert.throws(() => encodeRingReadOptions(options), (error: unknown) => error instanceof InvalidArgumentError && pattern.test(error.message), label);
  refuse({ expand: Array.from({ length: 9 }, () => ({ field: 'A' })) }, /expand names 9 fields and a call takes at most 8/, 'nine expansions');
  refuse({ expand: [{ database: 'app' }] }, /names database "app" and no bucket/, 'a database with no bucket');
  refuse({ expand: [{ field: 'A', fields: [] }] }, /expand\[0\]\.fields is empty/, 'empty fields');
  refuse({ expand: [{ field: 'A', fields: ['x', 'x'] }] }, /twice/, 'a repeated name');
  refuse({ expand: [{ field: 'A', where: Uint8Array.from([1, 2]) }] }, /filter is not a valid BSON document/, 'a where that is not a document');
  refuse({ local: true, expand: [{ field: 'A', fields: ['x'.repeat(256)] }] }, /1 to 255/, 'a long name');
  refuse({ expand: [{ field: 'A', where: new Uint8Array(0) }] }, /filter|"where"/, 'an empty where');
});

test('the trailer reader refuses a length that lies, one over the cap, a trailer cut short and one that is not canonical', () => {
  const good = encodeRingReadOptions({ local: true });
  assert.throws(() => decodeRingReadOptions(good.subarray(0, 1)), ProtocolError, 'one byte');
  assert.throws(() => decodeRingReadOptions(good.subarray(0, good.length - 1)), ProtocolError, 'a document cut short');
  assert.throws(() => decodeRingReadOptions(Uint8Array.from([0x10, 0x01, 0, 0, 0])), ProtocolError, 'a length over the cap');
  const wide = Uint8Array.from(good);
  wide[wide.length - 2] = 0; // local: false written
  assert.throws(() => decodeRingReadOptions(wide), ProtocolError, 'local written as false');
  assert.deepEqual(decodeRingReadOptions(new Uint8Array(0)), { options: {}, used: 0 });
});

test('a trailer on a get, a page and get_fields reads back, and it rides after the names of get_fields', () => {
  for (const read of [
    { class: 0x81, ...header, options: { local: true } },
    { class: 0x83, ...header, fieldId: 4, limit: 2, options: { expand: [{ bucket: 'User', database: 'app', fields: ['Name'] }] } },
    { class: 0x89, ...header, fieldNames: ['Name'], options: { local: true, expand: [{ field: 'Author' }] } },
  ]) {
    const bytes = encodeRingKeyed({ prologue, read });
    const back = decodeRingKeyed(bytes);
    assert.deepEqual(back.read?.options, read.options);
    assert.equal(bytesToHex(encodeRingKeyed(back)), bytesToHex(bytes));
  }
});

test('the reader refuses a request that is not one whole canonical request', () => {
  const good = encodeRingKeyed({ prologue, read: { class: 0x81, ...header } });
  assert.throws(() => decodeRingKeyed(good.subarray(0, 19)), ProtocolError, 'shorter than the prologue');
  assert.throws(() => decodeRingKeyed(good.subarray(0, 20)), ProtocolError, 'no class byte');
  assert.throws(() => decodeRingKeyed(good.subarray(0, good.length - 2)), ProtocolError, 'an id cut short');
  const prevEnd = Uint8Array.from(good);
  prevEnd[20 + 1 + 24 + 15] = 1;
  assert.throws(() => decodeRingKeyed(prevEnd), (error: unknown) => error instanceof ProtocolError && /prevEnd/.test(error.message), 'a client prevEnd');
  const versions = Uint8Array.from(good);
  versions[20 + 1 + 8] = 0x80;
  assert.throws(() => decodeRingKeyed(versions), (error: unknown) => error instanceof ProtocolError && /int64/.test(error.message), 'a version over int64');
});

test('the helpers read the same rows the codec replays', () => {
  const [row] = keyedRows;
  assert.ok(row !== undefined);
  assert.equal(typeof (row.input['write'] ? writeOf(row.input['write']).bucketId : readOf(row.input['read']).bucketId), 'bigint');
});
