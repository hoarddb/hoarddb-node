// SPDX-License-Identifier: Apache-2.0
//
// The arithmetic and the grammar of the login (RFC 5802 over an Argon2id-derived key), against
// scram-argon2id.json: the RFC 7677 vector for the proof arithmetic, the exchange rows (the keys, the
// proof and the signature at fixed inputs) and the window rows (which challenges this driver derives at).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pbkdf2Sync } from 'node:crypto';

import {
  GS2_HEADER, KEY_LENGTH, authMessage, checkUsername, clientFinal, clientFirstBare, clientProof, escapeUsername, keysFromSaltedPassword,
  newClientNonce, parseServerFinal, parseServerFirst, serverSignature, serverSignatureChecks,
} from '../../src/ring/scram.js';
import { bytesToHex, hexToBytes } from '../helpers/vectors.js';
import { loadScramVectors } from '../helpers/scram-vectors.js';

const vectors = loadScramVectors();
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

test('the proof arithmetic is RFC 7677 section 3 with PBKDF2 standing in for the derivation', () => {
  const row = vectors.rfc7677;
  const salted = pbkdf2Sync(row.password, Buffer.from(row.salt, 'base64'), row.pbkdf2_iterations, KEY_LENGTH, 'sha256');
  assert.equal(salted.toString('hex'), row.salted_password);
  const keys = keysFromSaltedPassword(salted);
  assert.equal(bytesToHex(keys.clientKey), row.client_key);
  assert.equal(bytesToHex(keys.storedKey), row.stored_key);
  assert.equal(bytesToHex(keys.serverKey), row.server_key);
  const nonce = row.client_final.split(',')[1]?.slice(2) as string;
  const message = authMessage(row.client_first_bare, row.server_first, nonce);
  assert.equal(new TextDecoder().decode(message), row.auth_message);
  const proof = clientProof(keys, message);
  assert.equal(base64(proof), row.client_proof);
  assert.equal(clientFinal(nonce, proof), row.client_final);
  assert.equal(base64(serverSignature(keys.serverKey, message)), row.server_signature);
  assert.ok(serverSignatureChecks(keys.serverKey, message, parseServerFinal(row.server_final)));
});

test('every exchange row: the client-first, the keys, the proof, the client-final and the server signature', () => {
  for (const row of vectors.exchanges) {
    assert.equal(GS2_HEADER + clientFirstBare(row.username, row.client_nonce), row.client_first, `${row.name}: client-first`);
    const challenge = parseServerFirst(row.server_first, row.client_nonce);
    assert.deepEqual(challenge.params, { iterations: row.iterations, memoryKiB: row.memory_kib, parallelism: row.parallelism }, row.name);
    assert.equal(base64(challenge.salt), row.salt, row.name);
    const keys = keysFromSaltedPassword(hexToBytes(row.salted_password));
    assert.equal(bytesToHex(keys.clientKey), row.client_key, `${row.name}: client key`);
    assert.equal(bytesToHex(keys.storedKey), row.stored_key, `${row.name}: stored key`);
    assert.equal(bytesToHex(keys.serverKey), row.server_key, `${row.name}: server key`);
    const message = authMessage(clientFirstBare(row.username, row.client_nonce), row.server_first, challenge.nonce);
    assert.equal(new TextDecoder().decode(message), row.auth_message, `${row.name}: auth message`);
    const proof = clientProof(keys, message);
    assert.equal(base64(proof), row.client_proof, `${row.name}: proof`);
    assert.equal(clientFinal(challenge.nonce, proof), row.client_final, `${row.name}: client-final`);
    assert.equal(base64(serverSignature(keys.serverKey, message)), row.server_signature, `${row.name}: signature`);
    assert.equal(`v=${row.server_signature}`, row.server_final);
    assert.ok(serverSignatureChecks(keys.serverKey, message, parseServerFinal(row.server_final)), `${row.name}: the server's proof checks`);
  }
});

test('the window rows say which challenges the driver derives at', () => {
  const clientNonce = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYX';
  assert.equal(vectors.window.length, 12);
  for (const row of vectors.window) {
    const salt = base64(new Uint8Array(row.salt_len));
    const serverFirst = `r=${clientNonce}${'s'.repeat(32)},s=${salt},i=${row.iterations},k=${row.memory_kib},l=${row.parallelism}`;
    let accepted = true;
    try {
      parseServerFirst(serverFirst, clientNonce);
    } catch {
      accepted = false;
    }
    assert.equal(accepted, row.accepted, row.name);
  }
});

test('a challenge outside the window is refused in words that name the limit', () => {
  const nonce = 'c'.repeat(32);
  const refused = (parameters: string, pattern: RegExp): void =>
    assert.throws(() => parseServerFirst(`r=${nonce}${'s'.repeat(32)},s=AQEBAQEBAQEBAQEBAQEBAQ==,${parameters}`, nonce), pattern);
  refused('i=3,k=1048576,l=4', /memory cost is 1048576 KiB and this driver derives at 65536 to 131072 KiB/);
  refused('i=1,k=65536,l=4', /1 iterations and this driver derives at 3 to 6/);
  refused('i=3,k=65536,l=17', /parallelism is 17 and this driver derives at 1 to 16/);
});

test('sasl names escape = and ,', () => {
  const cases: [string, string][] = [['ada', 'ada'], ['ops,team=blue', 'ops=2Cteam=3Dblue'], ['=,', '=3D=2C'], ['a=2C', 'a=3D2C']];
  for (const [username, escaped] of cases) assert.equal(escapeUsername(username), escaped, username);
});

test('a user name the server would refuse is refused before anything is derived or sent', () => {
  assert.equal(checkUsername('ada'), undefined);
  assert.equal(checkUsername('ops,team=blue'), undefined);
  assert.match(checkUsername('') as string, /empty/);
  assert.match(checkUsername('a'.repeat(1022)) as string, /1022 bytes and a server accepts at most 1021/);
  assert.equal(checkUsername('a'.repeat(1021)), undefined);
  assert.match(checkUsername('bad\u0000name') as string, /control character/);
  assert.match(checkUsername('tab\there') as string, /control character/);
  assert.match(checkUsername('lone\ud800surrogate') as string, /not valid UTF-8/);
});

test('the server-first grammar is r, s, i, k, l in that order, canonical, with a nonce that extends the client\'s', () => {
  const clientNonce = 'c'.repeat(32);
  const serverPart = 's'.repeat(32);
  const salt = base64(new Uint8Array(16).fill(1));
  const valid = `r=${clientNonce}${serverPart},s=${salt},i=3,k=65536,l=4`;
  assert.equal(parseServerFirst(valid, clientNonce).nonce, clientNonce + serverPart);
  const refused: Record<string, string> = {
    'foreign nonce': `r=${'d'.repeat(32)}${serverPart},s=${salt},i=3,k=65536,l=4`,
    'client nonce alone': `r=${clientNonce},s=${salt},i=3,k=65536,l=4`,
    'short server nonce': `r=${clientNonce}${'s'.repeat(23)},s=${salt},i=3,k=65536,l=4`,
    'nonce with a space': `r=${clientNonce}${serverPart} ,s=${salt},i=3,k=65536,l=4`,
    'attributes reordered': `r=${clientNonce}${serverPart},s=${salt},k=65536,i=3,l=4`,
    'rfc iteration only': `r=${clientNonce}${serverPart},s=${salt},i=4096`,
    'an extension': `${valid},x=1`,
    'm attribute': `r=${clientNonce}${serverPart},s=${salt},i=3,m=65536,l=4`,
    'salt not base64': `r=${clientNonce}${serverPart},s=***,i=3,k=65536,l=4`,
    'salt unpadded': `r=${clientNonce}${serverPart},s=${salt.replace(/=+$/, '')},i=3,k=65536,l=4`,
    'salt with a newline': `r=${clientNonce}${serverPart},s=${salt.slice(0, 8)}\n${salt.slice(8)},i=3,k=65536,l=4`,
    'leading zero': `r=${clientNonce}${serverPart},s=${salt},i=03,k=65536,l=4`,
    'signed number': `r=${clientNonce}${serverPart},s=${salt},i=+3,k=65536,l=4`,
    'number over 32 bits': `r=${clientNonce}${serverPart},s=${salt},i=3,k=4294967296,l=4`,
    'lanes over a byte': `r=${clientNonce}${serverPart},s=${salt},i=3,k=65536,l=260`,
    'error attribute': 'e=other-error',
    empty: '',
    'missing equals': `r${clientNonce}${serverPart},s=${salt},i=3,k=65536,l=4`,
    'memory over the limit': `r=${clientNonce}${serverPart},s=${salt},i=3,k=131073,l=4`,
  };
  for (const [name, message] of Object.entries(refused)) assert.throws(() => parseServerFirst(message, clientNonce), Error, `${name}: ${message} was accepted`);
});

test('the server-final grammar is v= and the standard base64 of 32 bytes', () => {
  const good = `v=${base64(new Uint8Array(KEY_LENGTH))}`;
  assert.equal(parseServerFinal(good).length, KEY_LENGTH);
  for (const bad of ['', 'v=', 'e=invalid-proof', `v=${base64(new Uint8Array(31))}`, `v=${base64(new Uint8Array(33))}`, good.replace(/=+$/, '')]) {
    assert.throws(() => parseServerFinal(bad), Error, `${bad} was accepted`);
  }
});

test('a client nonce is 24 random bytes in standard base64, new every time', () => {
  const first = newClientNonce();
  assert.match(first, /^[A-Za-z0-9+/]{32}$/);
  assert.notEqual(first, newClientNonce());
  assert.equal(text(first).length, 32);
});
