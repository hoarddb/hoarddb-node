// SPDX-License-Identifier: Apache-2.0
//
// The members blob of a topology reply (and the witnesses blob, which has the same layout): the count,
// then per member a state byte, a flags byte, the id, the data address and the client address, each text
// behind a uvarint length. The members are listed by id bytes with no id twice, because the rank indices
// of the slot table count in that order. Every length is checked against the bytes left before anything
// is made from it, and every number is the shortest form of its varint.

import { BlockList, isIPv4, isIPv6 } from 'node:net';

import { refuseReply } from './refusal.js';

/** The state of a listed member; a joining or dead member is on neither list. */
export type RingMemberState = 'active' | 'down' | 'leaving';

/** One member a topology reply lists. A witness is listed apart, is never ranked, and has the same fields. */
export interface RingMember {
  id: string;
  state: RingMemberState;
  /** Whether the member votes in the cluster state group (flags bit 0). */
  votes: boolean;
  /** The internode listener, never dialled by a driver. */
  dataAddr: string;
  /** The address a driver connects to; empty when the member published none. */
  clientAddr: string;
}

const STATE_OF_BYTE: Readonly<Record<number, RingMemberState>> = { 2: 'active', 3: 'down', 4: 'leaving' };
const VOTE_BIT = 1;
/** The least a member row takes: state, flags and three one-byte lengths. */
const MEMBER_MIN_BYTES = 6;
const MAX_TEXT = 256;
/** The most members a table ranks: a rank index is two bytes in memory. */
export const MAX_RING_MEMBERS = 0xffff;
const STRICT_TEXT = new TextDecoder('utf-8', { fatal: true });

/**
 * Reads a uvarint that is the shortest form of its number, or reports that it is cut short, longer than
 * the 7 bytes a safe integer takes, or not the shortest. Plain arithmetic: a table reads one for every
 * rank of every slot, and a bigint for each would be slow.
 */
export function readShortestUvarint(bytes: Uint8Array, at: number): { value: number; width: number } | undefined {
  let value = 0;
  for (let used = 0; used < 7; used += 1) {
    const byte = bytes[at + used];
    if (byte === undefined) return undefined;
    value += (byte & 0x7f) * 2 ** (7 * used);
    if ((byte & 0x80) !== 0) continue;
    if (used > 0 && byte === 0) return undefined;
    return { value, width: used + 1 };
  }
  return undefined;
}

function plainText(bytes: Uint8Array): string | undefined {
  let text: string;
  try {
    text = STRICT_TEXT.decode(bytes);
  } catch {
    return undefined;
  }
  return text.includes('\0') ? undefined : text;
}

/** Reads one uvarint-prefixed text of at most MAX_TEXT bytes at `at`; the text, and the bytes the prefix and the text take. */
function readText(blob: Uint8Array, at: number, what: string, index: number, name: string): { bytes: Uint8Array; used: number } {
  const length = readShortestUvarint(blob, at);
  if (length === undefined || length.value > MAX_TEXT || length.value > blob.length - at - length.width) {
    throw refuseReply(name, `member ${index}'s ${what} is cut short, longer than ${MAX_TEXT} bytes, or its length is not the shortest varint`);
  }
  return { bytes: blob.subarray(at + length.width, at + length.width + length.value), used: length.width + length.value };
}

function decodeMember(blob: Uint8Array, at: number, index: number, name: string): { member: RingMember; used: number } {
  if (blob.length - at < 2) throw refuseReply(name, `member ${index} is cut short: its state and flags bytes are missing`);
  const stateByte = blob[at] as number;
  const state = STATE_OF_BYTE[stateByte];
  if (state === undefined) throw refuseReply(name, `member ${index} has state byte ${stateByte}: a members list holds only active (2), down (3) and leaving (4)`);
  const flags = blob[at + 1] as number;
  if ((flags & ~VOTE_BIT) !== 0) throw refuseReply(name, `member ${index} sets flag bits 0x${(flags & ~VOTE_BIT).toString(16)}, which this format reserves: only bit 0 (votes) is defined`);
  let position = at + 2;
  const id = readText(blob, position, 'id', index, name);
  position += id.used;
  const data = readText(blob, position, 'data address', index, name);
  position += data.used;
  const client = readText(blob, position, 'client address', index, name);
  position += client.used;
  const idText = plainText(id.bytes);
  const dataAddr = plainText(data.bytes);
  const clientAddr = plainText(client.bytes);
  if (idText === undefined || idText === '') throw refuseReply(name, `member ${index} has an empty id or one that is not UTF-8`);
  if (dataAddr === undefined || dataAddr === '') throw refuseReply(name, `member ${index} has an empty data address, or one that is not UTF-8 or holds a NUL byte`);
  if (clientAddr === undefined) throw refuseReply(name, `member ${index} has a client address that is not UTF-8 or holds a NUL byte`);
  return { member: { id: idText, state, votes: (flags & VOTE_BIT) !== 0, dataAddr, clientAddr }, used: position - at };
}

/** Compares two ids by their UTF-8 bytes, the order the node lists them in (a JavaScript string compares by UTF-16 units). */
function compareIds(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

/**
 * Reads a members blob, or a witnesses blob when `name` says so (the name is what a refusal calls the
 * member of the reply). The members are sorted by id bytes with none twice, and nothing follows the last.
 */
export function decodeRingMembers(blob: Uint8Array, name = 'members'): RingMember[] {
  const count = readShortestUvarint(blob, 0);
  if (count === undefined) throw refuseReply(name, 'the member count is missing or is not the shortest varint');
  if (count.value > MAX_RING_MEMBERS) throw refuseReply(name, `${count.value} members are claimed and a table ranks at most ${MAX_RING_MEMBERS}`);
  let position = count.width;
  if (count.value > Math.floor((blob.length - position) / MEMBER_MIN_BYTES)) {
    throw refuseReply(name, `${count.value} members are claimed but ${blob.length - position} bytes follow, and a member takes at least ${MEMBER_MIN_BYTES}`);
  }
  const members: RingMember[] = [];
  for (let index = 0; index < count.value; index += 1) {
    const { member, used } = decodeMember(blob, position, index, name);
    const previous = members[members.length - 1];
    if (previous !== undefined && compareIds(previous.id, member.id) >= 0) {
      throw refuseReply(name, `member ${JSON.stringify(member.id)} follows ${JSON.stringify(previous.id)}: members are listed once each, sorted by id bytes, because a table's rank indices count in that order`);
    }
    members.push(member);
    position += used;
  }
  if (position !== blob.length) throw refuseReply(name, `${blob.length - position} bytes follow the last member`);
  return members;
}

const WILDCARDS = new BlockList();
WILDCARDS.addAddress('0.0.0.0', 'ipv4');
WILDCARDS.addAddress('::', 'ipv6');

/**
 * The address a driver dials for a member: its client address, and nothing when that is not a usable host
 * and port. The data address is the node's internode listener and does not speak the driver protocol, so
 * it is never dialled. A usable address has a host and a numeric port from 1 to 65535, no space, control
 * character, user info, path or zone, and is no wildcard address.
 */
export function dialAddress(member: RingMember): string {
  const address = member.clientAddr;
  if (address.length === 0 || address.length > MAX_TEXT || /[\s\p{Cc}@/%]/u.test(address)) return '';
  const split = /^\[([^\]]*)\]:([^:]*)$/.exec(address) ?? /^([^:[\]]*):([^:]*)$/.exec(address);
  if (split === null) return '';
  const [, host, port] = split as unknown as [string, string, string];
  if (host === '' || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return '';
  if (address.startsWith('[') ? isIPv6(host) && WILDCARDS.check(host, 'ipv6') : isIPv4(host) && WILDCARDS.check(host, 'ipv4')) return '';
  return address;
}
