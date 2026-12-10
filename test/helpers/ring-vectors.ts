// SPDX-License-Identifier: Apache-2.0
//
// The ring files of driver-vectors/: ring-constants.json (what the wire module generates from its own
// source) and ring-inputs.json (a structured input beside the bytes of each ring request row). Both
// carry 64-bit numbers a JSON.parse would round, so a whole number of 16 digits or more is read as a
// bigint from its source text.

import { readFileSync } from 'node:fs';

import { testdataPath } from './testdata.js';

export interface ConstantsMember {
  name: string;
  type: string;
  optional?: boolean;
  written_when_empty?: boolean;
  present_zero_written?: boolean;
  element?: string;
  element_document?: string;
}

export interface RingConstantsFile {
  format: string;
  opcodes: { name: string; value: number }[];
  write_classes: { name: string; value: number }[];
  read_classes: { name: string; value: number }[];
  verbs: { name: string; value: number }[];
  update_operators: { name: string; value: number }[];
  key_tags: { name: string; value: number }[];
  aggregate_kinds: { name: string; value: number }[];
  metrics: { name: string; value: number }[];
  limits: { name: string; value: number }[];
  trailer: Record<string, unknown>;
  value_rules: Record<string, unknown>;
  type_words: Record<string, unknown>;
  words: Record<string, { name: string; value: string }[]>;
  codes: { value: number; name: string; exit: number; ring: boolean }[];
  documents: { name: string; members: ConstantsMember[] }[];
}

export interface InputRow {
  row: string;
  opcode: number;
  payload_hex: string;
  input: Record<string, any>;
}

export interface IntentRow {
  row: string;
  opcode: number;
  payload_hex: string;
  intent: Record<string, any>;
  refused: { code: number; name: string; message: string };
}

export interface RingInputsFile {
  format: string;
  counts: { inputs: number; intents: number };
  rows: InputRow[];
  intents: IntentRow[];
}

function readDriverVectorsFile(name: string): string {
  return readFileSync(testdataPath(`driver-vectors/${name}`), 'utf8');
}

/** JSON.parse that keeps a whole number of 16 digits or more exact, as a bigint. */
function parseExact(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value === 'number' && context?.source !== undefined && /^-?\d{16,}$/.test(context.source)) {
      return BigInt(context.source);
    }
    return value;
  });
}

export function loadRingConstants(): RingConstantsFile {
  return parseExact(readDriverVectorsFile('ring-constants.json')) as RingConstantsFile;
}

export function loadRingInputs(): RingInputsFile {
  return parseExact(readDriverVectorsFile('ring-inputs.json')) as RingInputsFile;
}

export interface RoutingPlacement {
  database: string;
  bucket: string;
  id: string;
  encoded_id_hex: string;
  slot: number;
  copies: string[];
  owner: string;
}

export interface RoutingVectors {
  format: string;
  members: { id: string; state: string; client_address: string }[];
  databases: { name: string; rf: number }[];
  placements: RoutingPlacement[];
  plans: RoutingPlan[];
}

/** One plan row: the keys of a get-many (each names a placement), who this client can use, and the frames the reference makes. */
export interface RoutingPlan {
  name: string;
  split_min: number;
  keys: { placement: number; local: boolean }[];
  usable: string[];
  dialled_usable: boolean;
  frames: { member: string; keys: number[] }[];
  unreachable: number[];
}

/** ring-routing.json: the placements and plans the server generated with its own placement code. */
export function loadRoutingVectors(): RoutingVectors {
  return parseExact(readDriverVectorsFile('ring-routing.json')) as RoutingVectors;
}
