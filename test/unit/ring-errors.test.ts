// SPDX-License-Identifier: Apache-2.0
//
// The error decoder and the error classes: every ERROR frame of the corpus that answers a list, a
// count or a keyed request decodes to its code, its detail and its write_outcome; the four refused
// frames are refused; every registered code has a class and a row; and what a frame is allowed to say
// about a write is read only where the wire says it.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { HoardDBError, ProtocolError } from '../../src/errors.js';
import { decodeRingErrorFrame, displayText, ringCodeName } from '../../src/ring/error-frame.js';
import {
  DocumentExistsRingError,
  NotOwnerError,
  REGISTERED_RING_CODES,
  RING_CLASS_CODES,
  RING_ERROR_CLASS,
  RingError,
  SchemaNotCurrentError,
  UserExistsError,
  isExpired,
  isRingNotFound,
  ringErrorFromFrame,
  ringErrorOf,
} from '../../src/ring/errors.js';
import { writeOutcomeOf } from '../../src/ring/outcome.js';
import { CODES, WORDS } from '../../src/ring/constants.js';
import { readCanonical } from '../../src/ring/canonical.js';
import { normalise } from '../helpers/compare.js';
import { extendedJsonFromBytes } from '../../src/codec/ejson.js';
import { hexToBytes, loadDriverVectors } from '../helpers/vectors.js';
import { document, element, int32, join, stringElement } from '../helpers/raw-bson.js';

interface Row {
  name: string;
  group: string;
  kind: string;
  request?: { opcode: number; payload_hex: string };
  response?: { opcode: number; payload_hex: string; payload_json?: Record<string, any> };
  refuse?: { direction: string };
  error?: { code: number; name: string; write_outcome?: string; message_contains?: string[] };
}

const vectors = loadDriverVectors().vectors as unknown as Row[];
const errorRows = vectors.filter((row) => row.group === 'ring' && row.kind === 'exchange' && row.response?.opcode === 162 && [218, 219, 220].includes(row.request?.opcode ?? 0));
const WRITE_CLASS_BYTE_AT = 20;
const isWrite = (row: Row): boolean => {
  const klass = hexToBytes((row.request as { payload_hex: string }).payload_hex)[WRITE_CLASS_BYTE_AT] as number;
  return klass >= 1 && klass <= 9;
};

test('the error rows of lists, counts and keyed requests are there to be replayed', () => {
  assert.equal(errorRows.length, 28);
});

test('every error row decodes to its code, its detail, its text and its write_outcome', () => {
  for (const row of errorRows) {
    const payload = hexToBytes((row.response as { payload_hex: string }).payload_hex);
    const frame = decodeRingErrorFrame(payload);
    const expected = row.error as NonNullable<Row['error']>;
    assert.equal(frame.code, expected.code, row.name);
    assert.equal(ringCodeName(frame.code), expected.name, row.name);
    for (const word of expected.message_contains ?? []) assert.ok(frame.message.includes(word), `${row.name}: the message names ${word}`);
    assert.equal(frame.writeOutcome, expected.write_outcome, `${row.name}: write_outcome`);
    const json = (row.response as { payload_json: Record<string, any> }).payload_json;
    if (json['detail'] === undefined) {
      assert.equal(frame.detail, undefined, `${row.name}: no detail`);
    } else {
      assert.ok(frame.detail !== undefined, `${row.name}: detail`);
      const read = normalise(Object.fromEntries(Object.entries(frame.detail).map(([name, value]) => [name, typeof value === 'bigint' ? { $numberLong: String(value) } : typeof value === 'number' ? { $numberLong: String(value) } : value])));
      const wire = normalise(json['detail']) as Record<string, unknown>;
      const camel = (name: string): string => name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
      assert.deepEqual(read, normalise(Object.fromEntries(Object.entries(wire).map(([name, value]) => [camel(name), value]))), `${row.name}: detail`);
    }
  }
});

test('an error row becomes the class of its code, with the write_outcome only where the wire says it', () => {
  for (const row of errorRows) {
    const payload = hexToBytes((row.response as { payload_hex: string }).payload_hex);
    const expected = row.error as NonNullable<Row['error']>;
    const asWrite = ringErrorFromFrame(payload, { operation: 'insert', write: isWrite(row) });
    assert.ok(asWrite instanceof RingError && asWrite instanceof HoardDBError, row.name);
    assert.equal(asWrite.code, expected.name, row.name);
    assert.equal(asWrite.ringCode, expected.code, row.name);
    assert.equal(asWrite.wireCode, expected.code, row.name);
    assert.equal(asWrite.writeOutcome, isWrite(row) && expected.name === 'UNAVAILABLE' ? expected.write_outcome : undefined, `${row.name}: the word of a keyed write on UNAVAILABLE`);
    assert.equal(ringErrorFromFrame(payload, { operation: 'get' }).writeOutcome, undefined, `${row.name}: a read never carries a word`);
  }
});

/** The error rows whose frame carries write_outcome: the only frames a refusal may take a word from. */
const writeOutcomeRows = vectors.filter((row) => row.group === 'ring' && row.kind === 'exchange' && row.response?.opcode === 162 && (row.error as Row['error'])?.write_outcome !== undefined);

/** The UNAVAILABLE error rows whose frame carries no write_outcome at all. */
const silentUnavailableRows = vectors.filter((row) => row.group === 'ring' && row.kind === 'exchange' && row.response?.opcode === 162 && row.error?.name === 'UNAVAILABLE' && row.error.write_outcome === undefined);

test('the corpus carries write_outcome on seven error frames: a keyed write and a create', () => {
  assert.equal(writeOutcomeRows.length, 7, 'a row with an error write_outcome is replayed here when the corpus grows one');
  const verbs = writeOutcomeRows.map((row) => {
    if (row.request?.opcode === 220) return 'keyed';
    const admin = readCanonical('adminCreateBucketDoc', hexToBytes((row.request as { payload_hex: string }).payload_hex), 'request');
    assert.equal(admin['cmd'], WORDS.admin_command.AdminCreateBucket, row.name);
    return String(admin['cmd']);
  });
  assert.deepEqual([...new Set(verbs)].sort(), ['create_bucket', 'keyed'], 'a create is the one admin command the corpus says the word on');
});

test('every error row that carries write_outcome exposes it through the public error, as Go does', () => {
  for (const row of writeOutcomeRows) {
    const payload = hexToBytes((row.response as { payload_hex: string }).payload_hex);
    const expected = row.error as NonNullable<Row['error']>;
    const word = expected.write_outcome as 'applied' | 'not_applied' | 'unknown';
    assert.equal(decodeRingErrorFrame(payload).writeOutcome, word, `${row.name}: the decoder keeps the member`);
    const operation = row.request?.opcode === 220 ? 'insert' : 'create_bucket';
    const refused = ringErrorFromFrame(payload, { operation, write: true });
    // Go's Error.Outcome holds the word on UNAVAILABLE only: a word on another code is left empty.
    const exposed = expected.name === 'UNAVAILABLE' ? word : undefined;
    assert.equal(refused.writeOutcome, exposed, `${row.name}: the word of the public error`);
    assert.equal(writeOutcomeOf(refused), exposed, `${row.name}: matched through the cause chain, as Go's WriteOutcomeOf does`);
    assert.equal(ringErrorFromFrame(payload, { operation }).writeOutcome, undefined, `${row.name}: only a write reads the member`);
  }
});

test('a frame with no write_outcome decodes as Go does: no word, never not_applied', () => {
  assert.ok(silentUnavailableRows.length > 0, 'the corpus has an UNAVAILABLE with no member to replay');
  for (const row of silentUnavailableRows) {
    const payload = hexToBytes((row.response as { payload_hex: string }).payload_hex);
    const frame = decodeRingErrorFrame(payload);
    assert.equal('writeOutcome' in frame, false, `${row.name}: the member is absent, not written empty`);
    const refused = ringErrorFromFrame(payload, { operation: 'create_bucket', write: true });
    assert.equal(refused.writeOutcome, undefined, `${row.name}: Go leaves Outcome empty`);
    assert.equal(writeOutcomeOf(refused), undefined, `${row.name}: an unstated outcome is not not_applied`);
  }
  const silent = document(element(0x10, 'code', int32(6)), stringElement('message', 'the pair has not synced; retry with the same request id'));
  assert.equal(decodeRingErrorFrame(silent).writeOutcome, undefined, 'a keyed write answered without the member');
  assert.equal(ringErrorFromFrame(silent, { operation: 'insert', write: true }).writeOutcome, undefined, 'a keyed write answered without the member');
  assert.equal(writeOutcomeOf(ringErrorFromFrame(silent, { operation: 'get' })), undefined, 'a read never carries a word');
});

const refusedErrors = vectors.filter((row) => row.group === 'ring' && row.kind === 'refuse' && row.refuse?.direction === 'error');

test('the refused error frames are the four of the corpus, and each is refused', () => {
  assert.equal(refusedErrors.length, 4);
  for (const row of refusedErrors) {
    assert.throws(() => decodeRingErrorFrame(hexToBytes((row.response as { payload_hex: string }).payload_hex)), ProtocolError, row.name);
  }
});

test('a write_outcome that is empty, outside the three words, not a string or not last is refused naming it', () => {
  const base = [element(0x10, 'code', int32(6)), stringElement('message', 'try again')];
  const refuse = (members: Uint8Array[], pattern: RegExp, label: string): void => assert.throws(() => decodeRingErrorFrame(document(...base, ...members)), (error: unknown) => error instanceof ProtocolError && pattern.test(error.message), label);
  refuse([stringElement('write_outcome', '')], /write_outcome ""/, 'empty');
  refuse([stringElement('write_outcome', 'applied_degraded')], /"applied_degraded" is not one of not_applied, applied or unknown/, 'applied_degraded');
  refuse([element(0x10, 'write_outcome', int32(1))], /write_outcome is not a string/, 'an int');
  refuse([stringElement('write_outcome', 'applied'), stringElement('extra', 'x')], /must be the last member/, 'a member after it');
  assert.equal(decodeRingErrorFrame(document(...base, stringElement('write_outcome', 'applied'))).writeOutcome, 'applied');
  assert.equal(decodeRingErrorFrame(document(...base)).writeOutcome, undefined, 'an absent member is absent, never not_applied');
});

test('the frame is refused when it is not the layout: order, a member twice, a widened code, an empty message, a code out of range', () => {
  const code = element(0x10, 'code', int32(6));
  const message = stringElement('message', 'try again');
  const refuse = (bytes: Uint8Array, pattern: RegExp, label: string): void => assert.throws(() => decodeRingErrorFrame(bytes), (error: unknown) => error instanceof ProtocolError && pattern.test(error.message), label);
  refuse(document(message, code), /out of order/, 'message before code');
  refuse(document(code, message, message), /"message" twice/, 'a member twice');
  refuse(document(element(0x12, 'code', new Uint8Array(8)), message), /not an int32/, 'a widened code');
  refuse(document(code, stringElement('message', '')), /needs a message/, 'an empty message');
  refuse(document(code), /needs a code and a message/, 'no message');
  refuse(document(element(0x10, 'code', int32(-1)), message), /outside 0 to 65535/, 'a negative code');
  refuse(document(element(0x10, 'code', int32(70000)), message), /outside 0 to 65535/, 'a code past 65535');
  refuse(document(code, stringElement('message', 'x'.repeat(65537))), /at most 65536/, 'a message over the bound');
  refuse(document(code, message, element(0x03, 'detail', document(stringElement('a', 'b')))), /UNAVAILABLE has no detail shape/, 'a detail on a code with no shape');
  refuse(document(element(0x10, 'code', int32(1)), message, element(0x03, 'detail', document(element(0x08, 'expired', Uint8Array.of(0))))), /expired: false/, 'NOT_FOUND with expired false');
});

test('a code this driver does not list keeps its number and the server\'s text, and its detail is left out', () => {
  const frame = decodeRingErrorFrame(document(element(0x10, 'code', int32(0x7f31)), stringElement('message', 'create user "ada" was not applied'), element(0x03, 'detail', document(stringElement('node', 'node-a')))));
  assert.deepEqual(frame, { code: 0x7f31, message: 'create user "ada" was not applied' });
  const error = ringErrorOf({ message: frame.message, ringCode: frame.code, operation: 'insert' });
  assert.equal(error.code, 'UNKNOWN(32561)');
  assert.equal(error.errorClass, undefined);
});

test('a member the reader does not know is skipped, in any place before write_outcome', () => {
  const frame = decodeRingErrorFrame(document(element(0x10, 'code', int32(6)), stringElement('future', 'x'), stringElement('message', 'try again'), stringElement('write_outcome', 'unknown')));
  assert.deepEqual(frame, { code: 6, message: 'try again', writeOutcome: 'unknown' });
});

test('a detail is held to the rules of its code: the owner is named, a slot is a slot, a count is not negative', () => {
  const owner = (fields: Uint8Array[]): Uint8Array => document(element(0x10, 'code', int32(19)), stringElement('message', 'wrong node'), element(0x03, 'detail', document(...fields)));
  const epoch = element(0x12, 'epoch', new Uint8Array(8));
  const good = [stringElement('owner', 'node-b'), stringElement('owner_addr', 'b:1'), epoch, element(0x10, 'slot', int32(5))];
  assert.deepEqual(decodeRingErrorFrame(owner(good)).detail, { owner: 'node-b', ownerAddr: 'b:1', epoch: 0, slot: 5 });
  assert.throws(() => decodeRingErrorFrame(owner([stringElement('owner', ''), ...good.slice(1)])), /name the node/);
  assert.throws(() => decodeRingErrorFrame(owner([...good.slice(0, 3), element(0x10, 'slot', int32(8192))])), /slot 8192/);
  assert.throws(() => decodeRingErrorFrame(owner([...good.slice(0, 3), element(0x10, 'slot', int32(-1))])), /slot -1/);
  assert.throws(() => decodeRingErrorFrame(owner([good[0] as Uint8Array, good[1] as Uint8Array, good[3] as Uint8Array, epoch])), /epoch|order/);
  const quorum = document(element(0x10, 'code', int32(22)), stringElement('message', 'no majority'), element(0x03, 'detail', document(element(0x10, 'voters', int32(3)), element(0x10, 'answered', int32(-1)))));
  assert.throws(() => decodeRingErrorFrame(quorum), /answered is -1/);
});

test('a message is made safe to print and never refused for its text', () => {
  const cases: [string, number[], string][] = [
    ['a newline', [...Buffer.from('two\nlines')], 'two\nlines'],
    ['a tab', [...Buffer.from('a\tb')], 'a\tb'],
    ['an ESC', [...Buffer.from('bad\x1b[31m red')], 'bad\\x1b[31m red'],
    ['a BEL', [...Buffer.from('ring\x07')], 'ring\\x07'],
    ['a byte 0xff', [...Buffer.from('bad '), 0xff, ...Buffer.from(' byte')], 'bad \\xff byte'],
    ['a split rune', [...Buffer.from('cut '), 0xe2, 0x82], 'cut \\xe2\\x82'],
    ['a C1 control', [...Buffer.from('nel\u0085')], 'nel\\x85'],
    ['a right-to-left override', [...Buffer.from('file ‮exe.txt')], 'file \\u202eexe.txt'],
    ['a line separator', [...Buffer.from('one two')], 'one\\u2028two'],
    ['a paragraph separator', [...Buffer.from('one two')], 'one\\u2029two'],
    ['a zero-width space', [...Buffer.from('na​me')], 'na\\u200bme'],
    ['a byte order mark', [...Buffer.from('﻿text')], '\\ufefftext'],
    ['a soft hyphen', [...Buffer.from('so­ft')], 'so\\u00adft'],
    ['a tag character', [...Buffer.from('tag\u{e0001}')], 'tag\\U000e0001'],
    ['an overlong NUL', [0xc0, 0x80], '\\xc0\\x80'],
    ['clean text', [...Buffer.from('nothing to do')], 'nothing to do'],
    ['valid multi-byte', [...Buffer.from('café €')], 'café €'],
  ];
  for (const [name, bytes, shown] of cases) {
    assert.equal(displayText(Uint8Array.from(bytes)), shown, name);
    const withText = join(int32(bytes.length + 1), Uint8Array.from(bytes), Uint8Array.of(0));
    const frame = decodeRingErrorFrame(document(element(0x10, 'code', int32(6)), element(0x02, 'message', withText)));
    assert.equal(frame.message, shown, `${name}: through a frame`);
  }
});

// ---- the classes ------------------------------------------------------------------------------------

test('every registered code has a class in the table, and every code from 0x12 to 0x2C a class of its own', () => {
  assert.deepEqual([...REGISTERED_RING_CODES].sort(), Object.keys(RING_ERROR_CLASS).sort(), 'the table holds the wire registry exactly');
  for (const code of CODES.filter((entry) => entry.value >= 0x12)) {
    const error = ringErrorOf({ message: 'm', ringCode: code.value, operation: 'op' });
    assert.equal(error.code, code.name);
    assert.equal(error.ringCode, code.value);
    assert.ok(error.errorClass !== undefined, `${code.name} has a class`);
    if (code.value > 0x12 && !['CONFLICT'].includes(code.name)) assert.notEqual(Object.getPrototypeOf(error).constructor, RingError, `${code.name} has a class of its own`);
  }
  assert.equal(ringErrorOf({ message: 'm', ringCode: 0x12, operation: 'op' }).name, 'DocumentExistsRingError');
  assert.ok(ringErrorOf({ message: 'm', ringCode: 0x12, operation: 'op' }) instanceof DocumentExistsRingError);
  assert.ok(ringErrorOf({ message: 'm', ringCode: 19, operation: 'op' }) instanceof NotOwnerError);
  assert.ok(ringErrorOf({ message: 'm', ringCode: 32, operation: 'op' }) instanceof SchemaNotCurrentError);
  assert.ok(ringErrorOf({ message: 'm', ringCode: 43, operation: 'op' }) instanceof UserExistsError);
  assert.equal(RING_CLASS_CODES.length, 25, 'the codes 0x13 to 0x2C');
});

test('every ring code of the registry has a row in the corpus', () => {
  const rowCodes = new Set(vectors.filter((row) => row.group === 'ring' && row.kind === 'exchange' && row.error !== undefined).map((row) => (row.error as { code: number }).code));
  const missing = CODES.filter((code) => code.ring && !rowCodes.has(code.value)).map((code) => code.name);
  assert.deepEqual(missing, [], 'a ring code with no frozen row: add one to the vectors');
});

test('the helpers read the detail and the word, never the message', () => {
  const expired = ringErrorOf({ message: 'gone', ringCode: 1, operation: 'get', detail: { expired: true } });
  assert.equal(isExpired(expired), true);
  assert.equal(isRingNotFound(expired), true);
  assert.equal(isExpired(ringErrorOf({ message: 'document expired', ringCode: 1, operation: 'get' })), false, 'a message is not a detail');
  assert.equal(isExpired(new Error('x')), false);
  const unknown = ringErrorOf({ message: 'm', ringCode: 6, operation: 'insert', writeOutcome: 'unknown' });
  assert.equal(writeOutcomeOf(unknown), 'unknown');
  assert.equal(writeOutcomeOf(ringErrorOf({ message: 'm', ringCode: 6, operation: 'insert' })), undefined, 'no word is not not_applied');
  assert.equal(writeOutcomeOf(new Error('x')), undefined);
  assert.equal(typeof extendedJsonFromBytes, 'function');
});
