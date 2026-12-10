// SPDX-License-Identifier: Apache-2.0
//
// planFrames: the pure split of a get-many's keys by owner. The 14 plans of ring-routing.json are the
// reference (the server's own placement code made them, and the Go driver passes the same rows); the
// cut of a frame at 255 keys is the wire's limit, which a 256th key breaks.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LIMIT } from '../../src/ring/constants.js';
import { GET_MANY_FRAME_KEYS, GET_MANY_SPLIT_MIN, cutFrames, planFrames, type PlanKey } from '../../src/ring/plan.js';
import { loadRoutingVectors } from '../helpers/ring-vectors.js';

const vectors = loadRoutingVectors();
const memberIds = vectors.members.map((member) => member.id);
const down = new Set(vectors.members.filter((member) => member.state === 'down').map((member) => member.id));

test('the routing vectors hold the 14 plans', () => {
  assert.equal(vectors.plans.length, 14);
});

test('planFrames makes the frames and the unreachable keys of every plan row', () => {
  for (const row of vectors.plans) {
    // A key's copy set is its placement's with the members the cluster marks down left out, as a client builds it from its view.
    const keys: PlanKey[] = row.keys.map((key, index) => ({
      index,
      local: key.local,
      copies: (vectors.placements[key.placement] as { copies: string[] }).copies.filter((member) => !down.has(member)),
    }));
    const usable = (member: string): boolean => (member === '' ? row.dialled_usable : row.usable.includes(member));
    const plan = planFrames(keys, row.split_min, usable, memberIds);
    assert.deepEqual(plan.frames, row.frames, `${row.name}: frames`);
    assert.deepEqual(plan.unreachable, row.unreachable, `${row.name}: unreachable`);
  }
});

test('the split threshold is the one the Go measurement set, and a frame holds the 255 keys the wire allows', () => {
  assert.equal(GET_MANY_SPLIT_MIN, 2);
  assert.equal(GET_MANY_FRAME_KEYS, 255);
  assert.equal(GET_MANY_FRAME_KEYS, LIMIT.MaxGetManyKeys);
});

const everyKeyOn = (member: string, count: number): PlanKey[] => Array.from({ length: count }, (_unused, index) => ({ index, copies: [member], local: false }));
const allUsable = (): boolean => true;

test('a call of no keys has no frame', () => {
  assert.deepEqual(planFrames([], 2, allUsable, ['node-a']), { frames: [], unreachable: [] });
});

test('a call under the threshold is one frame to the dialled node, whoever owns the keys', () => {
  const plan = planFrames(everyKeyOn('node-a', 1), 2, allUsable, ['node-a']);
  assert.deepEqual(plan.frames, [{ member: '', keys: [0] }]);
});

test('600 keys of one owner are three frames in order: 255, 255 and 90', () => {
  const plan = planFrames(everyKeyOn('node-c', 600), 2, allUsable, ['node-a', 'node-c']);
  assert.deepEqual(plan.frames.map((frame) => [frame.member, frame.keys.length]), [['node-c', 600]]);
  const frames = cutFrames(plan.frames);
  assert.deepEqual(frames.map((frame) => frame.keys.length), [255, 255, 90]);
  assert.ok(frames.every((frame) => frame.member === 'node-c'));
  assert.deepEqual(frames.flatMap((frame) => frame.keys), Array.from({ length: 600 }, (_unused, index) => index), 'request order is kept across the cut');
});

test('a frame is cut per owner, and the order of the owners is kept', () => {
  const frames = cutFrames([
    { member: 'node-a', keys: Array.from({ length: 256 }, (_unused, index) => index) },
    { member: 'node-b', keys: [256] },
    { member: '', keys: [257] },
  ]);
  assert.deepEqual(frames.map((frame) => [frame.member, frame.keys.length]), [['node-a', 255], ['node-a', 1], ['node-b', 1], ['', 1]]);
});

test('a frame of exactly 255 keys is one frame, and no frame is empty', () => {
  assert.deepEqual(cutFrames([{ member: 'node-a', keys: Array.from({ length: 255 }, (_unused, index) => index) }]).map((frame) => frame.keys.length), [255]);
  assert.deepEqual(cutFrames([]), []);
});

test('cutFrames refuses a cut size under 1', () => {
  assert.throws(() => cutFrames([{ member: 'node-a', keys: [0] }], 0), /at least 1/);
});
