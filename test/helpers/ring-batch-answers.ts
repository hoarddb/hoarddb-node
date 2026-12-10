// SPDX-License-Identifier: Apache-2.0
//
// The answers a fake ring node gives a RING_BATCH frame, read from the frame itself: one applied
// answer per operation, a refused answer at a place, or a whole-frame refusal. A batch reply carries
// 1 to 255 answers, one per operation of the frame, so an answer count that disagrees with the frame
// fails the test.

import { writeCanonical } from '../../src/ring/canonical.js';
import { BATCH_PROLOGUE_BYTES } from './batch-request.js';
import type { Answer } from './ring-doc-scene.js';
import { RING_REPLY } from './ring-server.js';

/** How many operations the frame carries: the count byte after the prologue. */
export const batchCountOf = (payload: Uint8Array): number => payload[BATCH_PROLOGUE_BYTES] as number;

/** One applied answer: what the operation would have answered alone. */
export const appliedAnswer = (): Record<string, unknown> => ({ reply: writeCanonical('RingReplyDoc', { write_outcome: 'applied' }) });

/** One refused answer, with a message a test can read back. */
export const refusedAnswer = (code: number, message: string): Record<string, unknown> => ({
  error: writeCanonical('ringErrorDoc', { code, message }),
});

/** One found answer carrying `elements`, as a pop, a take or a claim answers. */
export const foundAnswer = (elements: Uint8Array[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  reply: writeCanonical('RingReplyDoc', { write_outcome: 'applied', found: true, elements, ...extra }),
});

/** A batch reply of these answers; the outcome is partial when any answer is a refusal. */
export function batchReply(answers: Record<string, unknown>[]): Uint8Array {
  const outcome = answers.some((answer) => answer['error'] !== undefined) ? 'partial' : 'ok';
  return writeCanonical('RingReplyDoc', { outcome, answers });
}

/** A node that answers every RING_BATCH frame with one applied answer per operation of that frame. */
export const applyingEach = (): Answer => (frame, on) => {
  const answers = Array.from({ length: batchCountOf(frame.payload) }, appliedAnswer);
  on.reply(RING_REPLY, frame.requestId, batchReply(answers));
};

/** A node that answers an operation by its place: `place` gets `answer`, every other operation is applied. */
export const answeringAt = (place: number, answer: Record<string, unknown>): Answer => (frame, on) => {
  const answers = Array.from({ length: batchCountOf(frame.payload) }, (_unused, position) => (position === place ? answer : appliedAnswer()));
  on.reply(RING_REPLY, frame.requestId, batchReply(answers));
};
