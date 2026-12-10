// SPDX-License-Identifier: Apache-2.0
//
// RING_GET_MANY: one client prologue, a count byte (1 to 255), then each key as a 2-byte length and the
// body of a RING_KEYED get (0x81) or get_fields (0x89) read; the reply is a RING_REPLY with an outcome and
// one answer per key. The frozen rows are the reference: every request this driver writes is the row's
// bytes, every request the server refused is refused here from its bytes in the server's own words, and
// every reply decodes to the answers its keys came to.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError, ProtocolError } from '../../src/errors.js';
import { writeCanonical } from '../../src/ring/canonical.js';
import { decodeRingErrorFrame } from '../../src/ring/error-frame.js';
import { checkRingGetManySize, decodeRingGetMany, decodeRingGetManyReply, encodeRingGetMany, type RingGetManyRequest } from '../../src/ring/get-many.js';
import { bytesToHex, hexToBytes, loadDriverVectors } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { readOf } from '../helpers/ring-keyed-rows.js';

interface Row {
  name: string;
  group: string;
  kind: string;
  request?: { opcode: number; payload_hex: string };
  response?: { opcode: number; payload_hex: string; payload_json?: { code?: unknown; message?: string } };
  refuse?: { direction: string };
}

const rows = (loadDriverVectors().vectors as unknown as Row[]).filter((row) => row.group === 'ring' && /^ring get-many/.test(row.name));
const named = (name: string): Row => rows.find((row) => row.name === name) as Row;
const payloadOf = (row: Row): Uint8Array => hexToBytes((row.request as { payload_hex: string }).payload_hex);
const answeredOk = rows.filter((row) => row.kind === 'exchange' && row.response?.opcode === 223);
const answeredError = rows.filter((row) => row.kind === 'exchange' && row.response?.opcode === 162);
const refusedRows = rows.filter((row) => row.kind === 'refuse');

const inputs = loadRingInputs();
const requestOf = (form: Record<string, any>): RingGetManyRequest => ({
  prologue: { epoch: form['prologue']['epoch'], stateSeq: form['prologue']['state_seq'], deadlineMs: form['prologue']['deadline_ms'] },
  reads: (form['reads'] as Record<string, any>[]).map(readOf),
});
const inputRows = inputs.rows.filter((row) => row.opcode === 225);

test('the get-many rows of the corpus are there to be replayed', () => {
  assert.equal(answeredOk.length, 6);
  assert.equal(answeredError.length, 5);
  assert.equal(refusedRows.length, 5);
  assert.equal(inputRows.length, 6, 'a structured input beside each request that is answered');
});

// ---- the request ------------------------------------------------------------------------------------

test('every get-many input row writes its payload_hex, reads back, and writes again to the same bytes', () => {
  for (const row of inputRows) {
    assert.equal(bytesToHex(encodeRingGetMany(requestOf(row.input))), row.payload_hex, row.row);
    const read = decodeRingGetMany(hexToBytes(row.payload_hex));
    assert.equal(bytesToHex(encodeRingGetMany(read)), row.payload_hex, `${row.row}: written back`);
  }
});

test('a frame holds 1 to 255 keys, and a 256th key is refused before anything is sent', () => {
  const key = requestOf(inputRows[0]?.input as Record<string, any>).reads[0] as RingGetManyRequest['reads'][number];
  const prologue = { epoch: 0, stateSeq: 0, deadlineMs: 0 };
  assert.equal(decodeRingGetMany(encodeRingGetMany({ prologue, reads: Array.from({ length: 255 }, () => key) })).reads.length, 255);
  assert.throws(() => encodeRingGetMany({ prologue, reads: Array.from({ length: 256 }, () => key) }), (error: unknown) => error instanceof InvalidArgumentError && /at most 255 keys go in one get-many frame and this has 256\. Split it into frames of 255 or fewer/.test(error.message) && /Nothing was sent/.test(error.message));
  assert.throws(() => encodeRingGetMany({ prologue, reads: [] }), (error: unknown) => error instanceof InvalidArgumentError && /carries 0 keys\. Send 1 to 255 keys, or use Get for one/.test(error.message));
  assert.doesNotThrow(() => checkRingGetManySize(255));
  assert.throws(() => checkRingGetManySize(256), InvalidArgumentError);
  assert.throws(() => checkRingGetManySize(0), InvalidArgumentError);
});

test('a key that is not a get or a get_fields, or that asks for expand, is refused naming the key', () => {
  const key = requestOf(inputRows[0]?.input as Record<string, any>).reads[0] as RingGetManyRequest['reads'][number];
  const prologue = { epoch: 4, stateSeq: 9, deadlineMs: 5000 };
  const refuse = (reads: RingGetManyRequest['reads'], pattern: RegExp, label: string): void =>
    assert.throws(() => encodeRingGetMany({ prologue, reads }), (error: unknown) => error instanceof InvalidArgumentError && pattern.test(error.message), label);
  refuse([key, { ...key, class: 0x83, fieldId: 3, limit: 10 }], /^key 1 of 2 is a store list \(class 0x83\)\. A get-many reads whole documents \(get 0x81, get_fields 0x89\); read a store with a store list/, 'a store read');
  refuse([{ ...key, class: 0x02 }], /^key 0 of 1 is an update \(class 0x02\)\. A get-many reads documents only; send writes in a RING_BATCH/, 'a write class');
  refuse([{ ...key, class: 0x7f }], /^key 0 of 1 is class 0x7f, which is neither a write/, 'no class');
  refuse([{ ...key, options: { expand: [{ field: 'Author' }] } }], /^key 0 of 1 asks for expand\. A get-many does not expand/, 'expand');
  refuse([key, { ...key, encodedId: new Uint8Array(0) }], /^key 1 of 2: document id encoding is 0 bytes/, 'a bad id carries its key');
  const intent = inputs.intents.find((row) => row.row === 'ring get-many refused: expand on a key');
  assert.ok(intent !== undefined, 'the corpus holds the expand intent');
  refuse(requestOf(intent.intent).reads, new RegExp(`^${((intent.refused.message.split('. ')[0]) as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'the corpus intent says the same words');
});

// ---- the requests the server refuses ----------------------------------------------------------------

test('the five frames the server refused whole are refused here from their bytes, in the server\'s words, which differ only where they name a Go call', () => {
  for (const row of answeredError) {
    const message = (row.response?.payload_json as { message: string }).message;
    // The server's text of a class refusal names the Go call that sends the right thing; the sentence that names the key and its class is the same, and the byte-level refusals are word for word.
    const first = message.split('. ')[0] as string;
    assert.throws(
      () => decodeRingGetMany(payloadOf(row)),
      (error: unknown) => error instanceof ProtocolError && error.message.startsWith(first) && (/class 0x/.test(message) || error.message === message),
      row.name,
    );
    const frame = decodeRingErrorFrame(hexToBytes((row.response as { payload_hex: string }).payload_hex));
    assert.equal(frame.code, 4, `${row.name}: INVALID_ARGUMENT`);
    assert.equal(frame.message, message, row.name);
  }
});

test('the five refused request rows are refused from their bytes', () => {
  for (const row of refusedRows) {
    assert.equal(row.refuse?.direction, 'request');
    assert.throws(() => decodeRingGetMany(payloadOf(row)), (error: unknown) => error instanceof ProtocolError, row.name);
  }
});

test('a request is refused for each way it can be cut, padded or lie about its lengths', () => {
  const good = hexToBytes((named('ring get-many: every key found, in request order').request as { payload_hex: string }).payload_hex);
  const refused = (payload: Uint8Array, pattern: RegExp, label: string): void =>
    assert.throws(() => decodeRingGetMany(payload), (error: unknown) => error instanceof ProtocolError && pattern.test(error.message), label);
  refused(good.subarray(0, 20), /starts with a 20-byte client prologue and a 1-byte count of keys, and this one is 20 bytes/, 'no count byte');
  refused(good.subarray(0, 25), /key 0 of 2 claims 47 bytes and 2 remain/, 'cut inside the first key');
  refused(Uint8Array.of(...good, 0), /1 bytes follow the last key/, 'a byte after the last key');
  refused(good.subarray(0, 23), /key 0 of 2 claims 47 bytes and 0 remain/, 'a length and no body');
  refused(good.subarray(0, 22), /key 0 of 2 is missing/, 'half a length');
  const missing = Uint8Array.from(good);
  missing[20] = 3;
  refused(missing, /key 2 of 3 is missing/, 'a count past the keys');
  const short = Uint8Array.from(good);
  short[21 + 1] = 1;
  refused(short, /key 0 of 2: /, 'a length shorter than the body cuts the key short');
});

// ---- the replies ------------------------------------------------------------------------------------

const answersOf = (name: string, keys: number) => decodeRingGetManyReply(hexToBytes((named(name).response as { payload_hex: string }).payload_hex), keys);

test('every key found comes back as its document, in request order', () => {
  const [ada, grace] = answersOf('ring get-many: every key found, in request order', 2);
  assert.ok(ada !== undefined && 'found' in ada && ada.found);
  assert.ok(grace !== undefined && 'found' in grace && grace.found);
  assert.equal(Buffer.from((ada as { document: Uint8Array }).document).includes(Buffer.from('Ada')), true);
  assert.equal(Buffer.from((grace as { document: Uint8Array }).document).includes(Buffer.from('grace')), true);
});

test('a miss is an answer and not an error, and a get_fields answers its fields', () => {
  const answers = answersOf('ring get-many: two buckets, a miss and a get_fields', 5);
  assert.deepEqual(answers.map((answer) => ('found' in answer ? answer.found : 'error')), [true, true, false, true, true]);
});

test('a key answered from a ready copy says so', () => {
  const [only] = answersOf('ring get-many: a key answered from a ready copy says so', 1);
  assert.ok(only !== undefined && 'found' in only && only.found && only.servedFrom === 'local');
});

test('a refused key, a key over the reply budget and a key not read before the deadline are errors of their own key', () => {
  const codeOf = (name: string, keys: number, at: number): number => {
    const answer = answersOf(name, keys)[at];
    assert.ok(answer !== undefined && 'error' in answer, `${name}: key ${at} is an error`);
    return (answer as { error: { code: number } }).error.code;
  };
  assert.equal(codeOf('ring get-many: one key refused, the others answered', 3, 1), 3);
  assert.equal(codeOf('ring get-many: a key over the reply budget', 3, 1), 14);
  assert.equal(codeOf('ring get-many: the deadline leaves a key not read', 3, 2), 6);
  const others = answersOf('ring get-many: one key refused, the others answered', 3);
  assert.ok('found' in (others[0] as object) && 'found' in (others[2] as object), 'the others were answered');
});

test('a reply whose answers are not one per key, or that is no batch, or whose found answer holds no one document, is refused', () => {
  const reply = hexToBytes((named('ring get-many: every key found, in request order').response as { payload_hex: string }).payload_hex);
  assert.throws(() => decodeRingGetManyReply(reply, 3), (error: unknown) => error instanceof ProtocolError && /answered a get-many of 3 keys with 2 answers/.test(error.message));
  const lone = hexToBytes('0d00000008666f756e64000000');
  assert.throws(() => decodeRingGetManyReply(lone, 1), (error: unknown) => error instanceof ProtocolError && /carries no answers/.test(error.message));
  const empty = writeCanonical('RingReplyDoc', { found: true });
  const found = writeCanonical('RingReplyDoc', { outcome: 'ok', answers: [{ reply: empty }] });
  assert.throws(() => decodeRingGetManyReply(found, 1), (error: unknown) => error instanceof ProtocolError && /found with 0 documents, want 1/.test(error.message));
});
