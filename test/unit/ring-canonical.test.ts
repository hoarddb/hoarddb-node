// SPDX-License-Identifier: Apache-2.0
//
// Canonical documents: the table-driven writer and reader of the BSON bodies of RING_LIST, RING_COUNT
// and the reply, from the member tables of ring-constants.json. Requests are written strictly and a
// reply is read strictly except for one thing: a top-level member the table does not know is skipped,
// so a server one version ahead can add an optional member. The frozen rows are the reference.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { bytesFromExtendedJson } from '../../src/codec/ejson.js';
import { InvalidArgumentError, ProtocolError } from '../../src/errors.js';
import { encodeRingCount, encodeRingList, readCanonical, writeCanonical, type RingListRequest } from '../../src/ring/canonical.js';
import { bytesToHex, hexToBytes, loadDriverVectors } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { document, element, int32, join, stringElement } from '../helpers/raw-bson.js';

const inputs = loadRingInputs();
const vectors = loadDriverVectors().vectors as unknown as Row[];

interface Row {
  name: string;
  group: string;
  kind: string;
  request?: { opcode: number; payload_hex: string };
  response?: { opcode: number; payload_hex: string };
  refuse?: { direction: string; code: number };
}

/** The list form of a ring-inputs row as the request the encoder takes (EJSON members turned into BSON). */
function listRequestOf(form: Record<string, any>): RingListRequest {
  const request: Record<string, unknown> = { ...form };
  if (form['filter'] !== undefined) request['filter'] = bytesFromExtendedJson(form['filter']);
  if (form['cursor_hex'] !== undefined) {
    request['cursor'] = hexToBytes(form['cursor_hex']);
    delete request['cursor_hex'];
  }
  if (form['expand'] !== undefined) {
    request['expand'] = (form['expand'] as Record<string, any>[]).map((entry) => ({ ...entry, ...(entry['where'] !== undefined ? { where: bytesFromExtendedJson(entry['where']) } : {}) }));
  }
  return request as unknown as RingListRequest;
}

const listRows = inputs.rows.filter((row) => row.opcode === 218);
const countRows = inputs.rows.filter((row) => row.opcode === 219);

test('the list and count rows are there to be replayed', () => {
  assert.ok(listRows.length >= 7 && countRows.length >= 2, `found ${listRows.length} list rows and ${countRows.length} count rows`);
});

test('every RING_LIST and RING_COUNT request row writes its payload_hex', () => {
  for (const row of listRows) {
    assert.equal(bytesToHex(encodeRingList(listRequestOf(row.input['list']))), row.payload_hex, row.row);
  }
  for (const row of countRows) {
    const form = row.input['count'] as Record<string, any>;
    const request = form['filter'] === undefined ? form : { ...form, filter: bytesFromExtendedJson(form['filter']) };
    assert.equal(bytesToHex(encodeRingCount(request as { database: string; bucket: string })), row.payload_hex, row.row);
  }
});

test('every accepted request row reads back and writes again to the same bytes', () => {
  for (const row of [...listRows, ...countRows]) {
    const document = row.opcode === 218 ? 'ringListDoc' : 'ringCountDoc';
    const read = readCanonical(document, hexToBytes(row.payload_hex), 'request');
    assert.equal(bytesToHex(writeCanonical(document, read)), row.payload_hex, row.row);
  }
});

/** The refuse rows of direction request whose request is a list or a count. */
const refusedRequests = vectors.filter((row) => row.group === 'ring' && row.kind === 'refuse' && row.refuse?.direction === 'request' && (row.request?.opcode === 218 || row.request?.opcode === 219));

test('the refused list and count rows are the thirteen of the corpus', () => {
  assert.equal(refusedRequests.length, 13);
});

test('every refused list and count row is refused: the writer from its intent, the reader from its bytes', () => {
  const intents = new Map(inputs.intents.map((intent) => [intent.row, intent]));
  let fromIntent = 0;
  for (const row of refusedRequests) {
    const request = row.request as { opcode: number; payload_hex: string };
    const intent = intents.get(row.name);
    if (intent !== undefined) {
      fromIntent += 1;
      assert.equal(intent.payload_hex, request.payload_hex, `${row.name}: the intent is for this row`);
      assert.throws(() => encodeRingList(listRequestOf(intent.intent['list'])), InvalidArgumentError, `${row.name}: the writer refuses the intent`);
    } else {
      const document = request.opcode === 218 ? 'ringListDoc' : 'ringCountDoc';
      assert.throws(() => readCanonical(document, hexToBytes(request.payload_hex), 'request'), ProtocolError, `${row.name}: the reader refuses the bytes`);
    }
  }
  assert.equal(fromIntent, 2, 'two of the thirteen are requests a typed API can form');
});

/** The refuse rows of direction reply that carry the bytes of a reply. */
const refusedReplies = vectors.filter((row) => row.group === 'ring' && row.kind === 'refuse' && row.refuse?.direction === 'reply' && row.response?.opcode === 223 && row.name.startsWith('ring reply refused'));

test('the reply refuse rows that a canonical reader refuses are refused, and the unknown-member row is read through', () => {
  assert.equal(refusedReplies.length, 5);
  for (const row of refusedReplies) {
    const payload = hexToBytes((row.response as { payload_hex: string }).payload_hex);
    if (row.name === 'ring reply refused: an extra member') {
      // Held by the lenient-unknown-member rule: the Go driver and these skip a member they do not know.
      assert.deepEqual(readCanonical('RingReplyDoc', payload, 'reply'), { served_by: 'node-a' });
      assert.throws(() => readCanonical('RingReplyDoc', payload, 'request'), ProtocolError, 'a strict reader refuses it');
      continue;
    }
    assert.throws(() => readCanonical('RingReplyDoc', payload, 'reply'), ProtocolError, row.name);
  }
});

test('an unknown reply member is ignored, wherever it sits, and the known ones are read', () => {
  const bytes = document(
    stringElement('served_by', 'node-a'),
    element(0x10, 'a_future_member', int32(7)),
    element(0x12, 'epoch', hex('0400000000000000')),
    element(0x03, 'another', document(stringElement('x', 'y'))),
    element(0x12, 'state_seq', hex('0900000000000000')),
  );
  assert.deepEqual(readCanonical('RingReplyDoc', bytes, 'reply'), { served_by: 'node-a', epoch: 4, state_seq: 9 });
});

test('an unknown reply member does not excuse a known one out of order, widened or written at its default', () => {
  const out = document(element(0x12, 'epoch', hex('0400000000000000')), element(0x10, 'future', int32(1)), stringElement('served_by', 'node-a'));
  assert.throws(() => readCanonical('RingReplyDoc', out, 'reply'), /order/);
  const widened = document(element(0x10, 'future', int32(1)), element(0x12, 'copies_confirmed', hex('0100000000000000')));
  assert.throws(() => readCanonical('RingReplyDoc', widened, 'reply'), /copies_confirmed/);
  const twice = document(stringElement('served_by', 'a'), stringElement('served_by', 'b'));
  assert.throws(() => readCanonical('RingReplyDoc', twice, 'reply'), ProtocolError);
});

test('a reply member present at zero is read when the wire holds it as a pointer, and refused otherwise', () => {
  assert.deepEqual(readCanonical('RingReplyDoc', document(element(0x12, 'count', hex('0000000000000000'))), 'reply'), { count: 0 });
  assert.deepEqual(readCanonical('RingReplyDoc', document(element(0x08, 'found', Uint8Array.of(0))), 'reply'), { found: false });
  assert.throws(() => readCanonical('RingReplyDoc', document(element(0x08, 'deduped', Uint8Array.of(0))), 'reply'), /deduped/);
});

test('an int64 the reader cannot hold exactly as a number is a bigint', () => {
  const big = readCanonical('RingReplyDoc', document(element(0x12, 'epoch', hex('ffffffffffffff7f'))), 'reply');
  assert.equal(big['epoch'], 9223372036854775807n);
});

test('a reader refuses what is not one whole document', () => {
  const good = hexToBytes(listRows[0]?.payload_hex as string);
  assert.throws(() => readCanonical('ringListDoc', good.subarray(0, good.length - 3), 'request'), ProtocolError);
  assert.throws(() => readCanonical('ringListDoc', join(good, Uint8Array.of(0)), 'request'), ProtocolError);
  assert.throws(() => readCanonical('ringListDoc', new Uint8Array(0), 'request'), ProtocolError);
  assert.throws(() => readCanonical('ringListDoc', Uint8Array.from([5, 0, 0, 0, 1]), 'request'), ProtocolError);
  assert.throws(() => readCanonical('noSuchDoc', good, 'request'), /noSuchDoc/);
});

test('the writer writes limit 0, which the wire holds as a pointer, and no other optional member at its zero', () => {
  const zero = bytesToHex(encodeRingList({ database: 'app', bucket: 'User', limit: 0 }));
  assert.ok(zero.endsWith('106c696d697400' + '00000000' + '00'), `limit 0 is written as int32: ${zero}`);
  assert.ok(bytesToHex(encodeRingList({ database: 'app', bucket: 'User', limit: -1 })).includes('106c696d697400' + 'ffffffff'), 'a negative limit is carried to the node');
});

test('the writer refuses a written default, naming the member', () => {
  for (const [member, value] of [['epoch', 0], ['epoch', 0n], ['local', false], ['cursor', new Uint8Array(0)], ['expand', []]] as const) {
    assert.throws(
      () => encodeRingList({ database: 'app', bucket: 'User', [member]: value } as unknown as RingListRequest),
      (error: unknown) => error instanceof InvalidArgumentError && error.message.includes(`"${member}"`) && /[Ll]eave/.test(error.message),
      `${member} ${String(value)}`,
    );
  }
  assert.throws(() => writeCanonical('adminFieldDoc', { name: 'Age', type: 'int', of: '' }), /"of"/);
  assert.doesNotThrow(() => writeCanonical('adminShowDoc', { cmd: 'show_buckets', database: '' }), 'a required member is written at its zero');
});

test('the writer refuses a widened integer and a value of the wrong type, naming the member', () => {
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', limit: 2 ** 31 }), /"limit"/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', limit: 5n } as unknown as RingListRequest), /"limit"/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', limit: 1.5 }), /"limit"/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', epoch: 1.5 }), /"epoch"/);
  assert.throws(() => encodeRingList({ database: 5, bucket: 'User' } as unknown as RingListRequest), /database name/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', local: 1 } as unknown as RingListRequest), /"local"/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', cursor: 'abc' } as unknown as RingListRequest), /"cursor"/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', fields: [1] } as unknown as RingListRequest), /fields/);
});

test('the writer refuses a member the table does not have, and a required member that is missing', () => {
  assert.throws(() => writeCanonical('ringListDoc', { database: 'app', bucket: 'User', sort: 'x' }), /"sort"/);
  assert.throws(() => writeCanonical('ringListDoc', { database: 'app' }), /"bucket"/);
  assert.throws(() => writeCanonical('noSuchDoc', {}), /noSuchDoc/);
});

test('a required array is written even when it is empty', () => {
  const written = writeCanonical('adminCreateBucketDoc', { cmd: 'create_bucket', database: 'app', name: 'User' });
  assert.ok(bytesToHex(written).includes('04' + '6669656c647300' + '05000000' + '00'), 'fields is written as an empty array');
});

test('the writer writes an array of documents by its element table', () => {
  const written = writeCanonical('adminCreateBucketDoc', { cmd: 'create_bucket', database: 'app', name: 'User', fields: [{ name: 'Age', type: 'int' }] });
  const read = readCanonical('adminCreateBucketDoc', written, 'request');
  assert.deepEqual(read, { cmd: 'create_bucket', database: 'app', name: 'User', fields: [{ name: 'Age', type: 'int' }] });
  assert.throws(() => writeCanonical('adminCreateBucketDoc', { cmd: 'create_bucket', database: 'app', name: 'User', fields: [{ name: 'Age', type: 'int', extra: 1 }] }), /"extra"/);
});

test('list and count refuse a name that is not 1 to 1021 bytes, the database first', () => {
  assert.throws(() => encodeRingList({ database: '', bucket: '' }), /database/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'b'.repeat(1022) }), /bucket/);
  assert.throws(() => encodeRingCount({ database: 'app', bucket: '' }), /bucket/);
  assert.doesNotThrow(() => encodeRingCount({ database: 'd'.repeat(1021), bucket: 'b'.repeat(1021) }));
});

test('list refuses fields that are empty, repeated, too many, too long or not text, and a cursor or epoch out of range', () => {
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', fields: [] }), /fields is empty/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', fields: ['A', 'A'] }), /"A" twice/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', fields: Array.from({ length: 65 }, (_, index) => `f${index}`) }), /65 names/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', fields: [''] }), /1 to 255/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', fields: ['x'.repeat(256)] }), /1 to 255/);
  assert.doesNotThrow(() => encodeRingList({ database: 'app', bucket: 'User', fields: Array.from({ length: 64 }, (_, index) => `f${index}`) }));
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', cursor: new Uint8Array(2060) }), /cursor/);
  assert.doesNotThrow(() => encodeRingList({ database: 'app', bucket: 'User', cursor: new Uint8Array(2059) }));
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', epoch: -1 }), /epoch/);
});

test('list refuses a filter that is not one BSON document', () => {
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', filter: Uint8Array.from([1, 2, 3]) }), /filter/);
  assert.throws(() => encodeRingList({ database: 'app', bucket: 'User', filter: hexToBytes('0500000001') }), /filter/);
  assert.doesNotThrow(() => encodeRingList({ database: 'app', bucket: 'User', filter: hexToBytes('0500000000') }));
});

function hex(text: string): Uint8Array {
  return hexToBytes(text);
}
