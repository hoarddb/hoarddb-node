// SPDX-License-Identifier: Apache-2.0
//
// The plan of a get-many: which keys go in which frame. The function has no connection, no clock and no
// client, so every driver shares its rules through the committed routing vectors
// (clients/testdata/driver-vectors/ring-routing.json, the plans). The Go driver's planFrames is the
// reference; where this file and a vector row disagree, the row wins.

import { LIMIT } from './constants.js';

/**
 * The fewest keys a get-many must hold before the driver splits it by owner. The Go driver measured
 * clusters of 3 and 5 nodes at replication factors 1 and 3 and found splitting by owner faster at every
 * batch from 2 to 255 keys; the same constant stands here until a Node measurement says otherwise.
 */
export const GET_MANY_SPLIT_MIN = 2;

/** The most keys one RING_GET_MANY frame carries: the wire refuses a 256th. */
export const GET_MANY_FRAME_KEYS = LIMIT.MaxGetManyKeys;

/**
 * One key of a get-many as the plan sees it: its place in the caller's list, the member ids of its copy
 * set best first with the members the cluster marks down removed, and whether it was sent as local (any
 * ready copy may answer it).
 */
export interface PlanKey {
  index: number;
  copies: readonly string[];
  local: boolean;
}

/** The keys one frame carries and the member that should answer it; member "" is the dialled node, unrouted. */
export interface PlanFrame {
  member: string;
  keys: number[];
}

/** What planFrames made of one get-many call. */
export interface FramePlan {
  /** One frame per member, ordered by member id ascending with the dialled node ("") last, and the keys ascending inside a frame. */
  frames: PlanFrame[];
  /** The keys no frame could carry, ascending. */
  unreachable: number[];
}

const byteOrder = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** Frames order by member id ascending (byte order; ids are ASCII) with the dialled node last. */
function memberOrder(left: string, right: string): number {
  if (left === right) return 0;
  if (left === '') return 1;
  if (right === '') return -1;
  return byteOrder(left, right);
}

/** The first member of the key's copy set the client can use, or "" for the dialled node when there is none. */
function keyMember(key: PlanKey, usable: (member: string) => boolean): string {
  return key.copies.find((member) => usable(member)) ?? '';
}

/**
 * Covers the keys sent as local with as few members as their copy sets allow: the member that is a usable
 * copy of the most keys still unplaced takes them all, and so on. A tie goes to the smallest member id, so
 * every driver makes the same plan. A key with no usable copy goes to the dialled node.
 */
function placeLocalKeys(local: readonly PlanKey[], usable: (member: string) => boolean, byMember: Map<string, number[]>): void {
  const add = (member: string, index: number): void => {
    const held = byMember.get(member);
    if (held === undefined) byMember.set(member, [index]);
    else held.push(index);
  };
  let unplaced: PlanKey[] = [];
  for (const key of local) {
    if (keyMember(key, usable) === '') add('', key.index);
    else unplaced.push(key);
  }
  while (unplaced.length > 0) {
    const covers = new Map<string, number>();
    for (const key of unplaced) {
      for (const member of key.copies) if (usable(member)) covers.set(member, (covers.get(member) ?? 0) + 1);
    }
    let chosen = '';
    let chosenCount = 0;
    for (const [member, count] of covers) {
      if (chosen === '' || count > chosenCount || (count === chosenCount && byteOrder(member, chosen) < 0)) {
        chosen = member;
        chosenCount = count;
      }
    }
    const rest: PlanKey[] = [];
    for (const key of unplaced) {
      if (key.copies.includes(chosen)) add(chosen, key.index);
      else rest.push(key);
    }
    unplaced = rest;
  }
}

/** The usable member with the smallest id among `members`, or undefined when none is usable. */
function smallestUsable(members: readonly string[], usable: (member: string) => boolean): string | undefined {
  let smallest: string | undefined;
  for (const member of members) {
    if (usable(member) && (smallest === undefined || byteOrder(member, smallest) < 0)) smallest = member;
  }
  return smallest;
}

/**
 * Turns the keys of one get-many into the frames that carry them. A call under `splitMin` keys is one frame
 * to the dialled node. From `splitMin` up, a key not sent as local goes to the first member of its copy set
 * that `usable` accepts, and to the dialled node when there is none; the keys sent as local are then
 * covered with as few members as their copy sets allow.
 *
 * `usable` says whether this client can use a member for the call, and is asked about "" for the dialled
 * node. The dialled node carries its keys only while it is usable: otherwise they move to the usable member
 * with the smallest id among `members` (every member of the view), which forwards them as the dialled node
 * would have; and with no member usable they are unreachable. A key is never sent to a member outside its
 * copy set while the dialled node can take it.
 */
export function planFrames(keys: readonly PlanKey[], splitMin: number, usable: (member: string) => boolean, members: readonly string[]): FramePlan {
  const byMember = new Map<string, number[]>();
  if (keys.length > 0 && keys.length < splitMin) {
    byMember.set('', keys.map((key) => key.index));
  } else if (keys.length > 0) {
    const local: PlanKey[] = [];
    for (const key of keys) {
      if (key.local) {
        local.push(key);
        continue;
      }
      const member = keyMember(key, usable);
      const held = byMember.get(member);
      if (held === undefined) byMember.set(member, [key.index]);
      else held.push(key.index);
    }
    placeLocalKeys(local, usable, byMember);
  }

  const unreachable: number[] = [];
  const dialled = byMember.get('');
  if (dialled !== undefined && dialled.length > 0 && !usable('')) {
    byMember.delete('');
    const stand = smallestUsable(members, usable);
    if (stand === undefined) {
      unreachable.push(...dialled);
    } else {
      const held = byMember.get(stand);
      if (held === undefined) byMember.set(stand, dialled);
      else held.push(...dialled);
    }
  }
  unreachable.sort((left, right) => left - right);

  const carriers = [...byMember.keys()].sort(memberOrder);
  // Local and moved keys were added after the member's own, so each frame is put back in the caller's order.
  const frames = carriers.map((member): PlanFrame => ({ member, keys: (byMember.get(member) as number[]).sort((left, right) => left - right) }));
  return { frames, unreachable };
}

/**
 * Cuts each frame of a plan into frames of at most `maxKeys` keys (the wire's 255), keeping the order of
 * the frames and of the keys: the first cut of a member holds its earliest keys.
 */
export function cutFrames(frames: readonly PlanFrame[], maxKeys: number = GET_MANY_FRAME_KEYS): PlanFrame[] {
  if (!Number.isInteger(maxKeys) || maxKeys < 1) throw new RangeError(`a frame holds at least 1 key, and the cut size is ${maxKeys}`);
  const cut: PlanFrame[] = [];
  for (const frame of frames) {
    for (let start = 0; start < frame.keys.length; start += maxKeys) cut.push({ member: frame.member, keys: frame.keys.slice(start, start + maxKeys) });
  }
  return cut;
}
