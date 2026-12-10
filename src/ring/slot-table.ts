// SPDX-License-Identifier: Apache-2.0
//
// The slot table of a topology reply: the ranking of every one of the 8192 slots, best first, down
// members included so a caller can see which one it skips. It holds the members once and two bytes of
// rank index for each member of each slot.

import { LIMIT } from './constants.js';
import { MAX_RING_MEMBERS, readShortestUvarint, type RingMember } from './members.js';
import { refuseReply } from './refusal.js';

const SLOTS = LIMIT.Slots;

/** The ranking of every slot of the ring. Build one with decodeRingSlotTable. */
export class RingSlotTable {
  /** The table of a reply that ranks nothing, and of an unchanged reply. */
  static readonly empty: RingSlotTable = new RingSlotTable([], new Uint16Array(0));

  /** @internal */
  constructor(
    private readonly members: readonly RingMember[],
    /** 8192 rows of members.length indices, best first. */
    private readonly ranks: Uint16Array,
  ) {}

  private row(slot: number): Uint16Array | undefined {
    const count = this.members.length;
    if (count === 0 || !Number.isInteger(slot) || slot < 0 || slot >= SLOTS) return undefined;
    return this.ranks.subarray(slot * count, (slot + 1) * count);
  }

  /** The whole ranking of a slot, best first, down members included; empty for a slot past 8191 and for a table that ranks no member. */
  ranking(slot: number): RingMember[] {
    return Array.from(this.row(slot) ?? [], (index) => this.members[index] as RingMember);
  }

  /** The copy set of a slot: the first `replicas` names of its ranking, down names included, or all of them when the ranking is shorter. Empty for a factor under 1. */
  copies(slot: number, replicas: number): RingMember[] {
    const row = this.row(slot);
    if (row === undefined || replicas < 1) return [];
    return Array.from(row.subarray(0, Math.min(replicas, row.length)), (index) => this.members[index] as RingMember);
  }

  /**
   * The first member of the copy set whose state is not down. A ranked member outside the copy set holds
   * no copy, so it is never the owner even when every copy is down: the slot then has none.
   */
  owner(slot: number, replicas: number): RingMember | undefined {
    return this.copies(slot, replicas).find((member) => member.state !== 'down');
  }
}

/**
 * Reads a wire table whose rank indices count the members of the same reply: for each of the 8192 slots
 * a count equal to the member count and that many rank indices, each below the member count and none
 * twice, every number the shortest form of its uvarint, and no byte after the last slot. The length is
 * checked first: a table of m members takes at least one byte for the count and one for each rank of
 * every slot, so a shorter one is refused before the ranks, two bytes for each member of each slot, are
 * made.
 */
export function decodeRingSlotTable(raw: Uint8Array, members: readonly RingMember[]): RingSlotTable {
  const count = members.length;
  if (count > MAX_RING_MEMBERS) throw refuseReply('table', `${count} members are ranked and a table ranks at most ${MAX_RING_MEMBERS}`);
  const least = SLOTS * (1 + count);
  if (raw.length < least) {
    throw refuseReply('table', `the table is ${raw.length} bytes and the members listed need at least ${least}: a count and a rank index for each member of each of ${SLOTS} slots`);
  }
  const ranks = new Uint16Array(SLOTS * count);
  const listed = new Uint8Array(count);
  let position = 0;
  for (let slot = 0; slot < SLOTS; slot += 1) {
    const listing = readShortestUvarint(raw, position);
    if (listing === undefined) throw refuseReply('table', `slot ${slot} starts at byte ${position} with a count that is cut short or is not the shortest varint`);
    position += listing.width;
    if (listing.value !== count) throw refuseReply('table', `slot ${slot} lists ${listing.value} names and the reply has ${count} ranked members: a slot lists every member`);
    listed.fill(0);
    for (let place = 0; place < count; place += 1) {
      const index = readShortestUvarint(raw, position);
      if (index === undefined) throw refuseReply('table', `slot ${slot} has a rank index at byte ${position} that is cut short or is not the shortest varint`);
      position += index.width;
      if (index.value >= count || listed[index.value] === 1) {
        throw refuseReply('table', `slot ${slot} names rank index ${index.value}, which is not below the ${count} members or is named twice`);
      }
      listed[index.value] = 1;
      ranks[slot * count + place] = index.value;
    }
  }
  if (position !== raw.length) throw refuseReply('table', `slot ${SLOTS - 1} is the last, and ${raw.length - position} more bytes follow it`);
  return new RingSlotTable([...members], ranks);
}
