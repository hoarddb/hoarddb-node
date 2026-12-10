// SPDX-License-Identifier: Apache-2.0
//
// scram-argon2id.json of driver-vectors/: the known answers of the login exchange.

import { readFileSync } from 'node:fs';

import { testdataPath } from './testdata.js';

export interface ScramExchangeRow {
  name: string;
  username: string;
  password: string;
  salt: string;
  iterations: number;
  memory_kib: number;
  parallelism: number;
  client_nonce: string;
  server_nonce: string;
  client_first: string;
  server_first: string;
  client_final: string;
  server_final: string;
  auth_message: string;
  salted_password: string;
  client_key: string;
  stored_key: string;
  server_key: string;
  client_proof: string;
  server_signature: string;
}

export interface ScramWindowRow {
  name: string;
  iterations: number;
  memory_kib: number;
  parallelism: number;
  salt_len: number;
  accepted: boolean;
  refused_because?: string;
}

export interface Rfc7677Row {
  username: string;
  password: string;
  salt: string;
  pbkdf2_iterations: number;
  client_first_bare: string;
  server_first: string;
  client_final: string;
  server_final: string;
  auth_message: string;
  salted_password: string;
  client_key: string;
  stored_key: string;
  server_key: string;
  client_proof: string;
  server_signature: string;
}

export interface ScramVectors {
  mechanism: string;
  rfc7677: Rfc7677Row;
  labels: Record<string, string>;
  exchanges: ScramExchangeRow[];
  window: ScramWindowRow[];
}

export function loadScramVectors(): ScramVectors {
  return JSON.parse(readFileSync(testdataPath('driver-vectors/scram-argon2id.json'), 'utf8')) as ScramVectors;
}
