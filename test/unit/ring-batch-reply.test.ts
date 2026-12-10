// SPDX-License-Identifier: Apache-2.0
//
// The outcome and answers of a RING_BATCH (and RING_GET_MANY) reply are read for their meaning, not
// only their layout: the two go together, a batch holds 1 to 255 answers, each answer is exactly one of
// a lone reply and an error, a batch does not nest, the outcome says whether any answer is an error,
// and nothing of a lone reply sits beside them but the node's epoch and state sequence. Each answer is
// read with the decoder of the lone reply or the error it is, so a bad one refuses the whole reply.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ProtocolError } from '../../src/errors.js';
import { writeCanonical } from '../../src/ring/canonical.js';
import { decodeRingAnswers, decodeRingReply } from '../../src/ring/reply.js';
import { hexToBytes, loadDriverVectors } from '../helpers/vectors.js';

interface ExchangeRow { name: string; group: string; kind: string; request: { opcode: number }; response: { opcode: number; payload_hex: string } }
const batchRows = (loadDriverVectors().vectors as unknown as ExchangeRow[]).filter((row) => row.group === 'ring' && row.kind === 'exchange' && row.request.opcode === 224 && row.response.opcode === 223);

const loneReply = writeCanonical('RingReplyDoc', { write_outcome: 'applied', copies_confirmed: 2 });
const errorPayload = writeCanonical('ringErrorDoc', { code: 4, message: 'a name is missing. Send one' });
const batch = (members: Record<string, unknown>): Uint8Array => writeCanonical('RingReplyDoc', members);
const refused = (payload: Uint8Array, pattern: RegExp, label: string): void =>
  assert.throws(() => decodeRingReply(payload), (error: unknown) => error instanceof ProtocolError && pattern.test(error.message), label);

test('the batch reply rows of the corpus decode, and their answers are what their outcome says', () => {
  assert.equal(batchRows.length, 7, 'the RING_REPLY answers to a RING_BATCH');
  for (const row of batchRows) {
    const reply = decodeRingReply(hexToBytes(row.response.payload_hex));
    const answers = decodeRingAnswers(reply);
    assert.equal(answers.length, (reply.answers ?? []).length, row.name);
    const anyError = answers.some((answer) => 'error' in answer);
    assert.equal(reply.outcome, anyError ? 'partial' : 'ok', row.name);
  }
});

test('an answer is read as a lone reply or as the error frame it is', () => {
  const reply = decodeRingReply(batch({ outcome: 'partial', answers: [{ reply: loneReply }, { error: errorPayload }] }));
  const [first, second] = decodeRingAnswers(reply);
  assert.ok(first !== undefined && 'reply' in first && first.reply.writeOutcome === 'applied' && first.reply.copiesConfirmed === 2);
  assert.ok(second !== undefined && 'error' in second && second.error.code === 4);
});

test('a batch with every answer a reply is ok, and one error makes it partial', () => {
  assert.equal(decodeRingReply(batch({ outcome: 'ok', answers: [{ reply: loneReply }] })).outcome, 'ok');
  assert.equal(decodeRingReply(batch({ outcome: 'partial', answers: [{ error: errorPayload }] })).outcome, 'partial');
  refused(batch({ outcome: 'ok', answers: [{ reply: loneReply }, { error: errorPayload }] }), /has outcome "ok", want "partial"/, 'ok with an error');
  refused(batch({ outcome: 'partial', answers: [{ reply: loneReply }] }), /has outcome "partial", want "ok"/, 'partial with no error');
  refused(batch({ outcome: 'done', answers: [{ reply: loneReply }] }), /outcome "done"/, 'an outcome that is neither word');
});

test('the outcome and the answers go together, and a batch holds 1 to 255 answers', () => {
  refused(batch({ outcome: 'ok' }), /carries 1 to 255 answers and this one has 0/, 'an outcome with no answers');
  refused(batch({ answers: [{ reply: loneReply }] }), /outcome/, 'answers with no outcome');
  refused(batch({ outcome: 'ok', answers: Array.from({ length: 256 }, () => ({ reply: loneReply })) }), /1 to 255 answers and this one has 256/, '256 answers');
  assert.doesNotThrow(() => decodeRingReply(batch({ outcome: 'ok', answers: Array.from({ length: 255 }, () => ({ reply: loneReply })) })), '255 answers');
});

test('an answer is a reply or an error and never both or neither', () => {
  refused(batch({ outcome: 'partial', answers: [{ reply: loneReply, error: errorPayload }] }), /answer 0 .* a reply or an error, exactly one/, 'both');
  refused(batch({ outcome: 'ok', answers: [{ reply: loneReply }, {}] }), /answer 1 .* a reply or an error, exactly one/, 'neither');
});

test('a batch does not nest, and a bad answer refuses the whole reply naming it', () => {
  const inner = batch({ outcome: 'ok', answers: [{ reply: loneReply }] });
  refused(batch({ outcome: 'ok', answers: [{ reply: inner }] }), /answer 0 .* a batch does not nest/, 'a batch inside a batch');
  refused(batch({ outcome: 'ok', answers: [{ reply: loneReply }, { reply: Uint8Array.of(1, 2, 3) }] }), /answer 1/, 'a reply that is not a document');
  refused(batch({ outcome: 'partial', answers: [{ error: Uint8Array.of(1, 2, 3) }] }), /answer 0/, 'an error that is not a document');
  const noMessage = writeCanonical('ringErrorDoc', { code: 4, message: 'x' }).slice(0, 12);
  refused(batch({ outcome: 'partial', answers: [{ error: noMessage }] }), /answer 0/, 'an error cut short');
});

test('only epoch and state_seq may sit beside the outcome and the answers', () => {
  assert.doesNotThrow(() => decodeRingReply(batch({ outcome: 'ok', answers: [{ reply: loneReply }], epoch: 4, state_seq: 9 })), 'epoch and state_seq');
  refused(batch({ outcome: 'ok', answers: [{ reply: loneReply }], found: true }), /no member of a lone reply/, 'found');
  refused(batch({ outcome: 'ok', answers: [{ reply: loneReply }], write_outcome: 'applied' }), /no member of a lone reply/, 'write_outcome');
});
