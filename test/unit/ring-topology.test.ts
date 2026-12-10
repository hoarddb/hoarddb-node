// SPDX-License-Identifier: Apache-2.0
//
// RING_TOPOLOGY: the request (the epoch and state sequence the client holds, both written even at
// zero) and the reply (the members, the witnesses, the slot table and the databases a session may
// see). The reply is read leniently for what a server one version ahead may send (a member this reader
// does not know, an integer of another width) and strictly for everything else: every bound the node
// holds is held here, and a refusal names the member of the reply that is wrong.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError, ProtocolError } from '../../src/errors.js';
import { decodeRingErrorFrame } from '../../src/ring/error-frame.js';
import { decodeRingTopology, decodeRingTopologyRequest, encodeRingTopologyRequest, ringOwnerOf, type RingTopology } from '../../src/ring/topology.js';
import { bytesToHex, hexToBytes, loadDriverVectors } from '../helpers/vectors.js';
import { document, element, int32, join } from '../helpers/raw-bson.js';
import {
  blobOf, databaseRow, doubleOf, firstCallParts, int32Of, int64Of, memberRow, replyDocument, rotation, tableOf, type ReplyParts,
} from '../helpers/ring-topology.js';

interface Row {
  name: string;
  group: string;
  kind: string;
  request?: { opcode: number; payload_hex: string };
  response?: { opcode: number; payload_hex: string };
  refuse?: { direction: string };
}

const rows = (loadDriverVectors().vectors as unknown as Row[]).filter((row) => row.group === 'ring' && /^ring topology/.test(row.name));
const named = (name: string): Row => rows.find((row) => row.name === name) as Row;
const replyOf = (name: string): Uint8Array => hexToBytes((named(name).response as { payload_hex: string }).payload_hex);

const FIRST_CALL = 'ring topology: the first call after AUTH';
const SINGLE_NODE = 'ring topology: a single node';
const CURRENT = 'ring topology: the view held is current';
const WITNESS = 'ring topology: a witness is listed apart from the members';
const REFUSED_SESSION = 'ring topology: a session the server refuses';

test('the topology rows of the corpus are there to be replayed', () => {
  assert.equal(rows.filter((row) => row.kind === 'exchange').length, 5, 'four replies and one refusal');
  assert.equal(rows.filter((row) => row.kind === 'refuse' && row.refuse?.direction === 'request').length, 4);
  assert.equal(rows.filter((row) => row.kind === 'refuse' && row.refuse?.direction === 'reply').length, 11, 'ten the driver refuses and one it reads on purpose');
});

// ---- the request ------------------------------------------------------------------------------------

test('a request is two int64 members, epoch then state_seq, both written at zero, as the server\'s rows write them', () => {
  assert.equal(bytesToHex(encodeRingTopologyRequest({ epoch: 0, stateSeq: 0 })), (named(FIRST_CALL).request as { payload_hex: string }).payload_hex);
  assert.equal(bytesToHex(encodeRingTopologyRequest({ epoch: 4, stateSeq: 9 })), (named(CURRENT).request as { payload_hex: string }).payload_hex);
  assert.equal(bytesToHex(encodeRingTopologyRequest({ epoch: 4n, stateSeq: 9n })), (named(CURRENT).request as { payload_hex: string }).payload_hex, 'bigint');
});

test('a negative epoch or state sequence is refused at the call and named', () => {
  assert.throws(() => encodeRingTopologyRequest({ epoch: -1, stateSeq: 0 }), (error: unknown) => error instanceof InvalidArgumentError && /epoch is -1/.test(error.message) && /Nothing was sent/.test(error.message));
  assert.throws(() => encodeRingTopologyRequest({ epoch: 0, stateSeq: -1n }), (error: unknown) => error instanceof InvalidArgumentError && /stateSeq is -1/.test(error.message));
  assert.throws(() => encodeRingTopologyRequest({ epoch: 1.5, stateSeq: 0 }), InvalidArgumentError);
});

test('every topology request of the corpus reads back and writes the same bytes; the four refused rows are refused from their bytes', () => {
  for (const row of rows.filter((candidate) => candidate.kind === 'exchange')) {
    const payload = (row.request as { payload_hex: string }).payload_hex;
    const request = decodeRingTopologyRequest(hexToBytes(payload));
    assert.equal(bytesToHex(encodeRingTopologyRequest(request)), payload, row.name);
  }
  const refused = rows.filter((row) => row.kind === 'refuse' && row.refuse?.direction === 'request');
  for (const row of refused) {
    assert.throws(() => decodeRingTopologyRequest(hexToBytes((row.request as { payload_hex: string }).payload_hex)), (error: unknown) => error instanceof ProtocolError, row.name);
  }
  assert.equal(refused.length, 4);
});

// ---- the reply rows ---------------------------------------------------------------------------------

const names = (members: { id: string }[]): string[] => members.map((member) => member.id);

test('the first call decodes to its view of the cluster', () => {
  const view = decodeRingTopology(replyOf(FIRST_CALL));
  assert.equal(view.epoch, 4n);
  assert.equal(view.stateSeq, 9n);
  assert.equal(view.unchanged, false);
  assert.equal(view.voters, 3);
  assert.deepEqual(view.members, [
    { id: 'node-a', state: 'active', votes: true, dataAddr: '192.0.2.1:4433', clientAddr: 'a.example:7434' },
    { id: 'node-b', state: 'down', votes: true, dataAddr: '192.0.2.2:4433', clientAddr: '' },
    { id: 'node-c', state: 'active', votes: false, dataAddr: '192.0.2.3:4433', clientAddr: '' },
  ]);
  assert.deepEqual(view.witnesses, [{ id: 'node-w', state: 'active', votes: true, dataAddr: '192.0.2.4:4433', clientAddr: '' }]);
  assert.deepEqual(view.databases, [{ name: 'app', id: 1n, rf: 2 }, { name: 'logs', id: 2n, rf: 1 }]);
});

test('the first call\'s table ranks as the row does, and the owner is the first live name of the copy set', () => {
  const view = decodeRingTopology(replyOf(FIRST_CALL));
  assert.deepEqual(names(view.table.ranking(0)), ['node-a', 'node-b', 'node-c']);
  assert.deepEqual(names(view.table.ranking(1)), ['node-c', 'node-a', 'node-b']);
  assert.deepEqual(names(view.table.ranking(2)), ['node-b', 'node-a', 'node-c']);
  assert.equal(ringOwnerOf(view, 'app', 0)?.id, 'node-a');
  assert.equal(ringOwnerOf(view, 'app', 2)?.id, 'node-a', 'node-b is down and keeps its rank, so the owner is the next copy');
  assert.equal(ringOwnerOf(view, 'logs', 2), undefined, 'a database of one copy, held by a down member, has no owner');
  assert.equal(ringOwnerOf(view, 'logs', 1)?.id, 'node-c');
  assert.equal(ringOwnerOf(view, 'nowhere', 0), undefined, 'a database the view does not list');
});

test('a single node, a witness and a current view decode as the rows say', () => {
  const single = decodeRingTopology(replyOf(SINGLE_NODE));
  assert.equal(single.epoch, 1n);
  assert.equal(single.stateSeq, 3n);
  assert.deepEqual(names(single.members), ['node-a']);
  assert.deepEqual(names(single.table.ranking(8191)), ['node-a']);
  assert.deepEqual(single.witnesses, []);
  const witness = decodeRingTopology(replyOf(WITNESS));
  assert.deepEqual(names(witness.members), ['node-a', 'node-b']);
  assert.deepEqual(names(witness.witnesses), ['node-w']);
  assert.ok(!names(witness.table.ranking(0)).includes('node-w'), 'a witness is never ranked');
  const current = decodeRingTopology(replyOf(CURRENT));
  assert.deepEqual([current.epoch, current.stateSeq, current.unchanged, current.members, current.table.ranking(0)], [4n, 9n, true, [], []]);
});

test('the refusal of a session with no identity is an error frame, PERMISSION_DENIED', () => {
  const frame = decodeRingErrorFrame(replyOf(REFUSED_SESSION));
  assert.equal(frame.code, 3);
});

test('the ten refused reply rows are refused, and the widened integer is read on purpose', () => {
  const refused = rows.filter((row) => row.kind === 'refuse' && row.refuse?.direction === 'reply');
  const readOnPurpose = 'ring topology reply refused: a widened integer';
  for (const row of refused.filter((candidate) => candidate.name !== readOnPurpose)) {
    assert.throws(() => decodeRingTopology(hexToBytes((row.response as { payload_hex: string }).payload_hex)), (error: unknown) => error instanceof ProtocolError, row.name);
  }
  const widened = decodeRingTopology(hexToBytes((named(readOnPurpose).response as { payload_hex: string }).payload_hex));
  assert.ok(widened.databases.length > 0 && (widened.databases[0] as { rf: number }).rf >= 1, 'the row\'s rf, written wider, still reads');
});

// ---- the twelve refused replies, by name ------------------------------------------------------------

const nestedArrays = (levels: number): Uint8Array => (levels === 0 ? document() : document(element(0x04, '0', nestedArrays(levels - 1))));
const nested = (levels: number): Uint8Array => (levels === 0 ? document() : document(element(0x03, 'a', nested(levels - 1))));
const withParts = (change: Partial<Record<keyof ReplyParts, unknown>>): Uint8Array => replyDocument({ ...firstCallParts(), ...(change as ReplyParts) });
const twoMembers = blobOf(memberRow(2, 1, 'node-a', 'd:1', ''), memberRow(2, 1, 'node-b', 'd:1', ''));

const REFUSED_REPLIES: [string, string, () => Uint8Array][] = [
  ['a payload that is not a document', 'payload', () => new TextEncoder().encode('not a document, not even close to one')],
  ['a payload nested past the four levels a reply has', 'payload', () => withParts({ extra: [element(0x03, 'zz', nested(4))] })],
  ['a negative epoch', 'epoch', () => withParts({ epoch: int64Of(-1) })],
  ['a negative state_seq', 'state_seq', () => withParts({ state_seq: int64Of(-1) })],
  ['voters past 2147483647', 'voters', () => withParts({ voters: int64Of(2147483648) })],
  ['unchanged with a members blob beside it', 'unchanged', () => replyDocument({ epoch: int64Of(4), state_seq: int64Of(9), unchanged: true, members: twoMembers })],
  ['a full reply with no members', 'members', () => withParts({ members: undefined })],
  ['a full reply with no table', 'table', () => withParts({ table: undefined })],
  ['members out of order', 'members', () => withParts({ members: blobOf(memberRow(2, 1, 'node-b', 'd:1', ''), memberRow(2, 1, 'node-a', 'd:1', '')) })],
  ['an empty witnesses blob', 'witnesses', () => withParts({ witnesses: blobOf() })],
  ['a table one byte short', 'table', () => withParts({ table: tableOf(rotation(3)).subarray(0, 8192 * 4 - 1) })],
  ['database ids that do not ascend from 1', 'databases', () => withParts({ databases: [databaseRow('app', 2, 1), databaseRow('logs', 1, 1)] })],
];

test('twelve refused replies are refused by name, each saying which member of the reply is wrong', () => {
  assert.equal(REFUSED_REPLIES.length, 12);
  for (const [label, member, build] of REFUSED_REPLIES) {
    assert.throws(() => decodeRingTopology(build()), (error: unknown) => error instanceof ProtocolError && error.message.startsWith(`${member}:`) && /Report this reply/.test(error.message), label);
  }
});

test('the other bounds a reply is held to are refused too', () => {
  const refused = (payload: Uint8Array, member: string, label: string): void =>
    assert.throws(() => decodeRingTopology(payload), (error: unknown) => error instanceof ProtocolError && error.message.startsWith(`${member}:`), label);
  const whole = withParts({});
  refused(whole.subarray(0, whole.length - 3), 'payload', 'a reply cut short');
  refused(join(whole, Uint8Array.of(0)), 'payload', 'a byte after the document');
  refused(new Uint8Array(0), 'payload', 'no bytes');
  refused(withParts({ extra: [element(0x03, 'zz', nested(4))] }), 'payload', 'a depth of five');
  refused(withParts({ extra: [element(0x04, 'zz', nestedArrays(4))] }), 'payload', 'arrays nest as documents do');
  refused(withParts({ extra: [element(0x01, 'zz', new Uint8Array(3))] }), 'payload', 'a value cut short');
  refused(withParts({ extra: [Uint8Array.of(0x42, 0x7a, 0)] }), 'payload', 'a type no BSON has');
  refused(withParts({ epoch: undefined }), 'epoch', 'no epoch');
  refused(withParts({ voters: int32Of(-1) }), 'voters', 'negative voters');
  refused(withParts({ members: new Uint8Array(0) }), 'members', 'an empty members blob');
  refused(withParts({ table: new Uint8Array(0) }), 'table', 'an empty table');
  refused(withParts({ witnesses: blobOf(memberRow(2, 1, 'node-a', 'd:1', '')) }), 'witnesses', 'a witness that is also ranked');
  refused(withParts({ witnesses: blobOf(memberRow(2, 1, 'node-x', 'd:1', ''), memberRow(2, 1, 'node-w', 'd:1', '')) }), 'witnesses', 'witnesses out of order');
  refused(replyDocument({ epoch: int64Of(4), state_seq: int64Of(9), unchanged: true, voters: int32Of(1) }), 'unchanged', 'unchanged with voters');
  refused(replyDocument({ epoch: int64Of(4), state_seq: int64Of(9), unchanged: true, databases: [] }), 'unchanged', 'unchanged with databases');
  refused(withParts({ databases: [databaseRow('', 1, 1)] }), 'databases', 'an empty name');
  refused(withParts({ databases: [databaseRow('d'.repeat(1022), 1, 1)] }), 'databases', 'a name of 1022 bytes');
  refused(withParts({ databases: [databaseRow('app', 0, 1)] }), 'databases', 'an id of 0');
  refused(withParts({ databases: [databaseRow('app', 1, 0)] }), 'databases', 'a factor of 0');
  refused(withParts({ databases: [databaseRow('app', 1, int64Of(2147483648))] }), 'databases', 'a factor past 2147483647');
  refused(withParts({ databases: [databaseRow('app', 1, 1), databaseRow('app', 2, 1)] }), 'databases', 'a name listed twice');
  refused(replyDocument({ ...firstCallParts(), extra: [element(0x10, 'epoch', int32(5))] }), 'epoch', 'a member named twice');
});

test('a database name of 1021 bytes and an id and factor at their limits are taken, and a reply with no databases has none', () => {
  const view = decodeRingTopology(withParts({ databases: [databaseRow('d'.repeat(1021), 7, int64Of(2147483647)), databaseRow('é', 9223372036854775807n, 1)] }));
  assert.equal(view.databases.length, 2);
  assert.equal((view.databases[0] as { rf: number }).rf, 2147483647);
  assert.equal((view.databases[1] as { id: bigint }).id, 9223372036854775807n);
  assert.deepEqual(decodeRingTopology(withParts({ databases: undefined })).databases, []);
  assert.equal(decodeRingTopology(withParts({ epoch: int64Of(0), state_seq: int64Of(0), voters: int64Of(2147483647) })).voters, 2147483647);
});

// ---- what a server one version ahead may send -------------------------------------------------------

test('a member this reader does not know, and every integer as int32, int64 or a double that holds it, decode to the same view', () => {
  const plain = decodeRingTopology(withParts({}));
  const widths = [int32Of, int64Of, doubleOf] as const;
  for (const wide of widths) {
    const parts = firstCallParts();
    const varied = replyDocument({
      ...parts,
      epoch: wide(4), state_seq: wide(9), voters: wide(3),
      databases: [{ name: 'app', id: wide(1), rf: wide(2) }, { name: 'logs', id: wide(2), rf: wide(1) }],
      extra: [element(0x02, 'zz', join(int32(2), Uint8Array.of(0x78, 0))), element(0x05, 'yy', join(int32(1), Uint8Array.of(0, 7)))],
    });
    const view: RingTopology = decodeRingTopology(varied);
    assert.deepEqual({ ...view, table: names(view.table.ranking(0)) }, { ...plain, table: names(plain.table.ranking(0)) });
  }
  for (const row of [FIRST_CALL, SINGLE_NODE, CURRENT, WITNESS]) assert.doesNotThrow(() => decodeRingTopology(replyOf(row)), row);
});

test('a number that is not a whole number, or not a number, is refused naming its member', () => {
  assert.throws(() => decodeRingTopology(withParts({ epoch: doubleOf(4.5) })), (error: unknown) => error instanceof ProtocolError && error.message.startsWith('epoch:'));
  assert.throws(() => decodeRingTopology(replyDocument({ ...firstCallParts(), epoch: undefined, extra: [element(0x02, 'epoch', join(int32(2), Uint8Array.of(0x34, 0)))] })), (error: unknown) => error instanceof ProtocolError && error.message.startsWith('epoch:'));
  assert.throws(() => decodeRingTopology(replyDocument({ ...firstCallParts(), members: undefined, extra: [element(0x10, 'members', int32(1))] })), (error: unknown) => error instanceof ProtocolError && error.message.startsWith('members:'));
});
