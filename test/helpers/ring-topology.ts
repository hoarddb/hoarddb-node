// SPDX-License-Identifier: Apache-2.0
//
// The bytes of a topology reply, written by hand from the layout in the wire note, so a test never takes
// an expected byte from the decoder under test: a members blob, a table of ranks, and the reply document.

import { document, element, int32, join, string } from './raw-bson.js';

const TEXT = new TextEncoder();

export function uvarint(value: number): Uint8Array {
  const out: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    out.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return Uint8Array.from(out);
}

const text = (value: string | Uint8Array): Uint8Array => {
  const bytes = typeof value === 'string' ? TEXT.encode(value) : value;
  return join(uvarint(bytes.length), bytes);
};

/** One member row: the state byte, the flags byte, then the id, the data address and the client address. */
export function memberRow(state: number, flags: number, id: string | Uint8Array, dataAddr: string | Uint8Array, clientAddr: string | Uint8Array): Uint8Array {
  return join(Uint8Array.of(state, flags), text(id), text(dataAddr), text(clientAddr));
}

/** A members blob: the count, then the rows. */
export function blobOf(...rows: Uint8Array[]): Uint8Array {
  return join(uvarint(rows.length), ...rows);
}

/** A table: for each of the 8192 slots a count, then that many rank indices. */
export function tableOf(rowOf: (slot: number) => number[]): Uint8Array {
  const bytes: number[] = [];
  for (let slot = 0; slot < 8192; slot += 1) {
    const row = rowOf(slot);
    bytes.push(...uvarint(row.length));
    for (const index of row) bytes.push(...uvarint(index));
  }
  return Uint8Array.from(bytes);
}

/** The members of a cluster of `count` ranked from slot modulo count: the ranking a rotation gives. */
export function rotation(count: number): (slot: number) => number[] {
  return (slot) => Array.from({ length: count }, (_, place) => (slot + place) % count);
}

/** A value of a given BSON width, so a test can write a number as the wrong one. */
export type Wide = { kind: 'int32' | 'int64' | 'double'; value: number | bigint };
export const int32Of = (value: number): Wide => ({ kind: 'int32', value });
export const int64Of = (value: number | bigint): Wide => ({ kind: 'int64', value });
export const doubleOf = (value: number): Wide => ({ kind: 'double', value });

/** A database row of a reply, written the way the node writes it unless a width is given. */
export interface DatabaseRow { name: string; id: Wide; rf: Wide }
export const databaseRow = (name: string, id: number | bigint, rf: number | Wide): DatabaseRow => ({ name, id: int64Of(id), rf: typeof rf === 'number' ? int32Of(rf) : rf });

function number(name: string, wide: Wide): Uint8Array {
  if (wide.kind === 'int32') return element(0x10, name, int32(Number(wide.value)));
  if (wide.kind === 'int64') {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigInt64(0, BigInt(wide.value), true);
    return element(0x12, name, out);
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, Number(wide.value), true);
  return element(0x01, name, out);
}

const binary = (name: string, bytes: Uint8Array): Uint8Array => element(0x05, name, join(int32(bytes.length), Uint8Array.of(0), bytes));

/** The members of a topology reply, by name; a member left undefined is absent. */
export interface ReplyParts {
  epoch?: Wide;
  state_seq?: Wide;
  unchanged?: boolean;
  members?: Uint8Array;
  witnesses?: Uint8Array;
  voters?: Wide;
  table?: Uint8Array;
  databases?: DatabaseRow[];
  /** Elements added after the rest, written by the test. */
  extra?: Uint8Array[];
}

export function replyDocument(parts: ReplyParts): Uint8Array {
  const elements: Uint8Array[] = [];
  if (parts.epoch !== undefined) elements.push(number('epoch', parts.epoch));
  if (parts.state_seq !== undefined) elements.push(number('state_seq', parts.state_seq));
  if (parts.unchanged !== undefined) elements.push(element(0x08, 'unchanged', Uint8Array.of(parts.unchanged ? 1 : 0)));
  if (parts.members !== undefined) elements.push(binary('members', parts.members));
  if (parts.witnesses !== undefined) elements.push(binary('witnesses', parts.witnesses));
  if (parts.voters !== undefined) elements.push(number('voters', parts.voters));
  if (parts.table !== undefined) elements.push(binary('table', parts.table));
  if (parts.databases !== undefined) {
    const rows = parts.databases.map((row, index) =>
      element(0x03, String(index), document(element(0x02, 'name', string(row.name)), number('id', row.id), number('rf', row.rf))),
    );
    elements.push(element(0x04, 'databases', document(...rows)));
  }
  elements.push(...(parts.extra ?? []));
  return document(...elements);
}

/** The reply the "first call" row of the corpus carries, rebuilt from its facts so a test can break one member. */
export function firstCallParts(): ReplyParts {
  return {
    epoch: int64Of(4),
    state_seq: int64Of(9),
    voters: int32Of(3),
    members: blobOf(memberRow(2, 1, 'node-a', '192.0.2.1:4433', 'a.example:7434'), memberRow(3, 1, 'node-b', '192.0.2.2:4433', ''), memberRow(2, 0, 'node-c', '192.0.2.3:4433', '')),
    witnesses: blobOf(memberRow(2, 1, 'node-w', '192.0.2.4:4433', '')),
    table: tableOf(rotation(3)),
    databases: [databaseRow('app', 1, 2), databaseRow('logs', 2, 1)],
  };
}
