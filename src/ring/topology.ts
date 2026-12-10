// SPDX-License-Identifier: Apache-2.0
//
// RING_TOPOLOGY: the request (the epoch and state sequence the client holds) and the reply (the members
// the table ranks, the witnesses that are never ranked, the table, and the databases the session may
// see). The reply is read leniently for what a server one version ahead may send (a member this reader
// does not know, an integer written wider or as a double that holds it) and strictly for everything
// else: a bad number, an unchanged reply that carries more, a blob that breaks its layout, a database row
// out of order, and a document that is not BSON or nests too deep. Every size is checked before anything
// is made from it.

import { LIMIT } from './constants.js';
import { documentProblem, elementsOf, type RawElement } from './canonical.js';
import { decodeRingMembers, type RingMember } from './members.js';
import { refuseBytes, refuseReply, refuseRequest } from './refusal.js';
import { decodeRingSlotTable, RingSlotTable } from './slot-table.js';

const INT64_MAX = 2n ** 63n - 1n;
const INT32_MAX = 2 ** 31 - 1;
/** The levels a reply nests: the reply, the databases array, one database document. */
const DEPTH = 4;
const DATABASE_MAX_NAME = 1021;
const TEXT = new TextEncoder();
const STRICT_TEXT = new TextDecoder('utf-8', { fatal: true });

/** The epoch and state sequence the client holds; both 0 asks for the whole view. */
export interface RingTopologyRequest {
  epoch: number | bigint;
  stateSeq: number | bigint;
}

function counter(value: number | bigint, name: string, fix: string): bigint {
  const whole = typeof value === 'bigint' ? value : Number.isSafeInteger(value) ? BigInt(value) : undefined;
  if (whole === undefined) throw refuseRequest(`${name} is ${String(value)}, which is not a whole number. ${fix}`);
  if (whole < 0n || whole > INT64_MAX) throw refuseRequest(`${name} is ${whole}, and ${name === 'epoch' ? 'an epoch' : 'a state sequence'} counts from 0 to ${INT64_MAX}. ${fix}`);
  return whole;
}

/**
 * The RING_TOPOLOGY payload: epoch then state_seq, both int64 and both written even at zero, because the
 * node reads the two members and a zero pair asks for the whole view. The node answers unchanged only to a
 * non-zero epoch that matches its own.
 */
export function encodeRingTopologyRequest(request: RingTopologyRequest): Uint8Array {
  const epoch = counter(request.epoch, 'epoch', 'Send the epoch the last reply returned, or 0 for the whole view');
  const stateSeq = counter(request.stateSeq, 'stateSeq', 'Send the state_seq the last reply returned, or 0 for the whole view');
  const out = new Uint8Array(4 + 1 + 'epoch'.length + 1 + 8 + 1 + 'state_seq'.length + 1 + 8 + 1);
  const view = new DataView(out.buffer);
  let at = 4;
  for (const [name, value] of [['epoch', epoch], ['state_seq', stateSeq]] as const) {
    out[at] = 0x12;
    out.set(TEXT.encode(name), at + 1);
    at += 1 + name.length + 1;
    view.setBigInt64(at, value, true);
    at += 8;
  }
  view.setInt32(0, out.length, true);
  return out;
}

/** Reads a topology request: exactly epoch then state_seq, both int64, nothing else, nothing after. */
export function decodeRingTopologyRequest(payload: Uint8Array): { epoch: bigint; stateSeq: bigint } {
  const members = elementsOf(payload, 'a topology request');
  const [first, second] = members;
  if (members.length !== 2 || first?.name !== 'epoch' || second?.name !== 'state_seq') {
    throw refuseBytes(`a topology request is the members epoch then state_seq and nothing else, and this one has ${members.map((member) => `"${member.name}"`).join(', ')}`);
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const read = (member: RawElement): bigint => {
    if (member.type !== 0x12) throw refuseBytes(`${member.name} of a topology request is an int64, and this is BSON type 0x${member.type.toString(16).padStart(2, '0')}. The wire does not widen it`);
    const value = view.getBigInt64(member.start, true);
    if (value < 0n) throw refuseBytes(`${member.name} of a topology request is ${value}, and it counts from 0`);
    return value;
  };
  return { epoch: read(first), stateSeq: read(second) };
}

/** One database row of a topology reply: its name, its id, and the replication factor that sizes the copy set of each of its slots. */
export interface RingDatabase {
  name: string;
  id: bigint;
  rf: number;
}

/**
 * A topology reply decoded. An unchanged reply holds only the epoch and state sequence, and the caller
 * keeps the view it has; every other field of it is empty.
 */
export interface RingTopology {
  epoch: bigint;
  stateSeq: bigint;
  unchanged: boolean;
  /** The ranked data members, sorted by id bytes. */
  members: RingMember[];
  /** The witnesses (voting or not), never ranked and never routed to. */
  witnesses: RingMember[];
  /** How many members vote, from the committed voter list: a voter that is joining or dead is on neither list. */
  voters: number;
  table: RingSlotTable;
  databases: RingDatabase[];
}

/**
 * The member that owns a slot of a database: the first live name of the first RF names of the slot's
 * ranking, RF being the database's own factor. Undefined when the database is not listed or no copy is live.
 */
export function ringOwnerOf(topology: RingTopology, database: string, slot: number): RingMember | undefined {
  const listed = topology.databases.find((row) => row.name === database);
  return listed === undefined ? undefined : topology.table.owner(slot, listed.rf);
}

/** An integer member of a reply as a bigint: an int32, an int64, or a double that holds a whole number. */
function integerOf(payload: Uint8Array, member: RawElement, name: string): bigint {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  switch (member.type) {
    case 0x10:
      return BigInt(view.getInt32(member.start, true));
    case 0x12:
      return view.getBigInt64(member.start, true);
    case 0x01: {
      const real = view.getFloat64(member.start, true);
      if (Number.isInteger(real) && Math.abs(real) <= Number.MAX_SAFE_INTEGER) return BigInt(real);
      throw refuseReply(name, `${real} is not a whole number`);
    }
    default:
      throw refuseReply(name, `BSON type 0x${member.type.toString(16).padStart(2, '0')} is not an integer`);
  }
}

function binaryOf(payload: Uint8Array, member: RawElement, name: string): Uint8Array {
  if (member.type !== 0x05) throw refuseReply(name, `BSON type 0x${member.type.toString(16).padStart(2, '0')} is not binary`);
  if (payload[member.start + 4] !== 0) throw refuseReply(name, `binary of subtype ${payload[member.start + 4]}, and the wire writes subtype 0`);
  return payload.subarray(member.start + 5, member.start + member.width);
}

function databasesOf(payload: Uint8Array, member: RawElement): RingDatabase[] {
  if (member.type !== 0x04) throw refuseReply('databases', `BSON type 0x${member.type.toString(16).padStart(2, '0')} is not an array`);
  const list = payload.subarray(member.start, member.start + member.width);
  const rows: RingDatabase[] = [];
  for (const row of elementsOf(list, 'databases')) {
    if (row.type !== 0x03) throw refuseReply('databases', 'a row is not a document');
    const document = list.subarray(row.start, row.start + row.width);
    const fields = new Map(elementsOf(document, 'a database row').map((field) => [field.name, field]));
    const text = fields.get('name');
    let name = '';
    if (text !== undefined) {
      if (text.type !== 0x02) throw refuseReply('databases', 'a database name is not a string');
      const bytes = document.subarray(text.start + 4, text.start + text.width - 1);
      try {
        name = STRICT_TEXT.decode(bytes);
      } catch {
        throw refuseReply('databases', 'a database name is not UTF-8');
      }
    }
    const id = fields.get('id');
    const factor = fields.get('rf');
    rows.push({
      name,
      id: id === undefined ? 0n : integerOf(document, id, 'databases'),
      rf: factor === undefined ? 0 : Number(clamp(integerOf(document, factor, 'databases'))),
    });
  }
  return rows;
}

/** A factor wider than int32 stays out of range as a number, so the bound refuses it by value. */
const clamp = (value: bigint): bigint => (value > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : value < BigInt(Number.MIN_SAFE_INTEGER) ? BigInt(Number.MIN_SAFE_INTEGER) : value);

/** A name of 1 to 1021 bytes of UTF-8 listed once, ids ascending from 1, and a factor of 1 to 2147483647. */
function checkDatabases(databases: RingDatabase[]): void {
  const seen = new Set<string>();
  let previous = 0n;
  for (const database of databases) {
    const bytes = TEXT.encode(database.name).length;
    if (bytes < 1 || bytes > DATABASE_MAX_NAME) throw refuseReply('databases', `a database name is ${bytes} bytes, and a name is 1 to ${DATABASE_MAX_NAME} bytes of UTF-8`);
    if (database.id <= previous) throw refuseReply('databases', `database ${JSON.stringify(database.name)} has id ${database.id} after id ${previous}: databases are listed by id ascending, from 1`);
    if (database.rf < 1 || database.rf > INT32_MAX) throw refuseReply('databases', `database ${JSON.stringify(database.name)} has replication factor ${database.rf}, and a factor is 1 to ${INT32_MAX}`);
    if (seen.has(database.name)) throw refuseReply('databases', `database ${JSON.stringify(database.name)} is listed twice`);
    seen.add(database.name);
    previous = database.id;
  }
}

function decodeWitnesses(blob: Uint8Array | undefined, members: RingMember[]): RingMember[] {
  if (blob === undefined) return [];
  const witnesses = decodeRingMembers(blob, 'witnesses');
  if (witnesses.length === 0) throw refuseReply('witnesses', 'the blob is present with no witness: it is left out when there is none');
  const ranked = new Set(members.map((member) => member.id));
  for (const witness of witnesses) {
    if (ranked.has(witness.id)) throw refuseReply('witnesses', `${JSON.stringify(witness.id)} is both a ranked member and a witness: a witness is never ranked`);
  }
  return witnesses;
}

/** Reads a RING_REPLY payload that answers a topology request. */
export function decodeRingTopology(payload: Uint8Array): RingTopology {
  if (payload.length === 0 || payload.length > LIMIT.MaxSubScanBody) {
    throw refuseReply('payload', `the reply is ${payload.length} bytes, and a topology reply is one document of 1 to ${LIMIT.MaxSubScanBody} bytes`);
  }
  const problem = documentProblem(payload, DEPTH);
  if (problem !== undefined) throw refuseReply('payload', problem);
  const found = new Map<string, RawElement>();
  for (const member of elementsOf(payload, 'a topology reply')) {
    if (found.has(member.name)) throw refuseReply(member.name, 'the member is named twice. Each member is written once');
    found.set(member.name, member);
  }
  const number = (name: string): bigint | undefined => {
    const member = found.get(name);
    return member === undefined ? undefined : integerOf(payload, member, name);
  };
  const epoch = number('epoch');
  const stateSeq = number('state_seq');
  const voters = number('voters');
  if (epoch === undefined || epoch < 0n) throw refuseReply('epoch', epoch === undefined ? 'the reply has none' : `${epoch}, and an epoch counts from 0`);
  if (stateSeq === undefined || stateSeq < 0n) throw refuseReply('state_seq', stateSeq === undefined ? 'the reply has none' : `${stateSeq}, and a state sequence counts from 0`);
  if (voters !== undefined && (voters < 0n || voters > BigInt(INT32_MAX))) throw refuseReply('voters', `${voters}, and a voter count is 0 to ${INT32_MAX}`);
  const flag = found.get('unchanged');
  if (flag !== undefined && flag.type !== 0x08) throw refuseReply('unchanged', `BSON type 0x${flag.type.toString(16).padStart(2, '0')} is not a boolean`);
  const unchanged = flag !== undefined && payload[flag.start] === 1;
  if (unchanged) {
    if (['members', 'witnesses', 'table', 'databases'].some((name) => found.has(name)) || (voters !== undefined && voters !== 0n)) {
      throw refuseReply('unchanged', 'an unchanged reply carries no members, witnesses, table, databases or voters: the view held stays as it is');
    }
    return { epoch, stateSeq, unchanged: true, members: [], witnesses: [], voters: 0, table: RingSlotTable.empty, databases: [] };
  }
  const blob = (name: string): Uint8Array | undefined => {
    const member = found.get(name);
    return member === undefined ? undefined : binaryOf(payload, member, name);
  };
  const membersBlob = blob('members');
  if (membersBlob === undefined) throw refuseReply('members', 'a reply that is not unchanged carries the members blob');
  const tableBlob = blob('table');
  if (tableBlob === undefined) throw refuseReply('table', 'a reply that is not unchanged carries the table');
  const members = decodeRingMembers(membersBlob);
  const witnesses = decodeWitnesses(blob('witnesses'), members);
  const table = decodeRingSlotTable(tableBlob, members);
  const listed = found.get('databases');
  const databases = listed === undefined ? [] : databasesOf(payload, listed);
  checkDatabases(databases);
  return { epoch, stateSeq, unchanged: false, members, witnesses, voters: Number(voters ?? 0n), table, databases };
}
