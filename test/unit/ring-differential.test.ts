// SPDX-License-Identifier: Apache-2.0
//
// The differential check of unit 14: 20,000 seeded requests are encoded by the Node driver and by
// ringvec, the Go codec that writes the wire, and the two payloads must be the same bytes. The vectors
// replay frozen rows; this catches a codec that drifts on data nobody wrote a row for. The second test
// is the report's own check: one byte flipped in any one encoder's answer must turn the report red, so a
// green report cannot mean the comparison did nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { flipOneByte, encodingMismatches, seededRequests, type EncodingMismatch } from '../helpers/ring-differential.js';
import { ringvecEncodings, ringvecSkip } from '../helpers/ringvec.js';
import { bytesToHex } from '../helpers/vectors.js';

/** The unit's count: 20,000 requests, the same 20,000 for this seed on every run. */
const REQUESTS = 20_000;
/** The unit number, so the seed says where the corpus comes from. */
const SEED = 0x5eed_0014;

/** The first few differences, written so a failure says which request and which encoder. */
function report(mismatches: readonly EncodingMismatch[]): string {
  const shown = mismatches.slice(0, 3).map((mismatch) => `${mismatch.index} (${mismatch.label}): ${mismatch.request}`);
  const rest = mismatches.length > shown.length ? ` and ${mismatches.length - shown.length} more` : '';
  return `${mismatches.length} seeded requests encode differently in the Node driver and ringvec: ${shown.join('; ')}${rest}`;
}

test('20,000 seeded requests equal ringvec', { timeout: 600_000, skip: ringvecSkip() }, async () => {
  const requests = seededRequests(SEED, REQUESTS);
  assert.equal(requests.length, REQUESTS, 'the generator returned the count it was asked for');
  const labels = new Set(requests.map((request) => request.label));
  assert.ok(labels.size >= 7, `the corpus covers every encoder: ${[...labels].join(', ')}`);

  const nodeHexes = requests.map((request) => bytesToHex(request.encode()));
  const checkHexes = await ringvecEncodings(requests.map((request) => request.json));
  assert.equal(checkHexes.length, REQUESTS, 'ringvec answered every request');

  const mismatches = encodingMismatches(requests, nodeHexes, checkHexes);
  assert.deepEqual(mismatches, [], report(mismatches));
});

test('the report goes red when one byte of one encoder is flipped', { timeout: 120_000, skip: ringvecSkip() }, async () => {
  const sample = seededRequests(SEED, 280);
  const nodeHexes = sample.map((request) => bytesToHex(request.encode()));
  const checkHexes = await ringvecEncodings(sample.map((request) => request.json));
  assert.deepEqual(encodingMismatches(sample, nodeHexes, checkHexes), [], 'the sample is equal before anything is flipped');

  const flippedLabels: string[] = [];
  for (const label of new Set(sample.map((request) => request.label))) {
    const index = sample.findIndex((request) => request.label === label);
    const once = nodeHexes.slice();
    once[index] = flipOneByte(nodeHexes[index] as string, 20); // byte 20 is inside the request, after the opcode and id
    const mismatches = encodingMismatches(sample, once, checkHexes);
    assert.equal(mismatches.length, 1, `one flipped byte of ${label} is one difference, got ${mismatches.length}`);
    assert.equal(mismatches[0]?.index, index, `the difference is the request whose ${label} was flipped`);
    assert.equal(mismatches[0]?.label, label, 'the report names the encoder');
    flippedLabels.push(label);
  }
  assert.ok(flippedLabels.length >= 7, 'every encoder was flipped once');

  const checkOnce = checkHexes.slice();
  const somewhere = 1;
  checkOnce[somewhere] = flipOneByte(checkHexes[somewhere] as string, 20);
  assert.equal(encodingMismatches(sample, nodeHexes, checkOnce).length, 1, 'a flipped byte on the ringvec side is caught too');
});
