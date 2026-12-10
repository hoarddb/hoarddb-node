// SPDX-License-Identifier: Apache-2.0
//
// The arithmetic and the grammar of the login: SCRAM (RFC 5802) over a key derived with Argon2id, the
// mechanism `scram-argon2id`. Pure functions, no socket and no clock: the exchange that uses them is
// login.ts. The Go driver's internal/auth/scram.go is the reference, and scram-argon2id.json holds the
// known answers both are tested against. Everything the server sends is checked before anything is
// derived or sent back.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** The length of every key and signature: a SHA-256 output. */
export const KEY_LENGTH = 32;
/** The gs2 header of a client-first message: no channel binding, no authorization identity. */
export const GS2_HEADER = 'n,,';

const CLIENT_NONCE_BYTES = 24;
const MIN_SERVER_NONCE_CHARS = 24;
const MAX_USERNAME_BYTES = 1021;
const CHANNEL_BINDING_NONE = 'c=biws';

// The work the driver derives at: the server's accepted window. A challenge outside it is refused before
// any derivation, so a hostile or broken server cannot make the client spend a gigabyte or run for minutes.
const MIN_MEMORY_KIB = 65536;
const MAX_MEMORY_KIB = 131072;
const MIN_ITERATIONS = 3;
const MAX_ITERATIONS = 6;
const MIN_PARALLELISM = 1;
const MAX_PARALLELISM = 16;
const MIN_SALT_LENGTH = 16;
const MAX_SALT_LENGTH = 64;

/** The work factor a challenge asks for. */
export interface ScramParams {
  iterations: number;
  memoryKiB: number;
  parallelism: number;
}

/** A challenge the driver accepted. */
export interface ScramChallenge {
  nonce: string;
  salt: Uint8Array;
  params: ScramParams;
}

/** The three keys a salted password gives. */
export interface ScramKeys {
  clientKey: Uint8Array;
  storedKey: Uint8Array;
  serverKey: Uint8Array;
}

const hmac = (key: Uint8Array, message: Uint8Array | string): Uint8Array => new Uint8Array(createHmac('sha256', key).update(message).digest());

function windowViolation(params: ScramParams, saltLength: number): string {
  if (params.memoryKiB < MIN_MEMORY_KIB || params.memoryKiB > MAX_MEMORY_KIB) {
    return `its memory cost is ${params.memoryKiB} KiB and this driver derives at ${MIN_MEMORY_KIB} to ${MAX_MEMORY_KIB} KiB`;
  }
  if (params.iterations < MIN_ITERATIONS || params.iterations > MAX_ITERATIONS) {
    return `it takes ${params.iterations} iterations and this driver derives at ${MIN_ITERATIONS} to ${MAX_ITERATIONS}`;
  }
  if (params.parallelism < MIN_PARALLELISM || params.parallelism > MAX_PARALLELISM) {
    return `its parallelism is ${params.parallelism} and this driver derives at ${MIN_PARALLELISM} to ${MAX_PARALLELISM}`;
  }
  if (saltLength < MIN_SALT_LENGTH || saltLength > MAX_SALT_LENGTH) {
    return `its salt is ${saltLength} bytes and this driver derives at ${MIN_SALT_LENGTH} to ${MAX_SALT_LENGTH}`;
  }
  return '';
}

/** Why a user name cannot log in, or undefined when it can: the rules the server holds a name to. */
export function checkUsername(username: string): string | undefined {
  if (username === '') return 'the user name is empty';
  if (!isWellFormed(username)) return 'the user name is not valid UTF-8';
  const bytes = Buffer.byteLength(username, 'utf8');
  if (bytes > MAX_USERNAME_BYTES) return `the user name is ${bytes} bytes and a server accepts at most ${MAX_USERNAME_BYTES}`;
  if (/\p{Cc}/u.test(username)) return 'the user name holds a control character';
  return undefined;
}

function isWellFormed(text: string): boolean {
  // A lone surrogate is what a JavaScript string holds in place of bytes that are not UTF-8.
  return !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);
}

/** The saslname of a user name (RFC 5802 section 5.1): `=` and `,` are written as `=3D` and `=2C`. */
export function escapeUsername(username: string): string {
  return username.replaceAll('=', '=3D').replaceAll(',', '=2C');
}

/** A fresh client nonce: 24 random bytes in standard base64. */
export function newClientNonce(): string {
  return randomBytes(CLIENT_NONCE_BYTES).toString('base64');
}

/** The client-first-message-bare: `n=<saslname>,r=<nonce>`. */
export function clientFirstBare(username: string, clientNonce: string): string {
  return `n=${escapeUsername(username)},r=${clientNonce}`;
}

/** The decimal text of a 32-bit unsigned number, written the shortest way, or undefined. */
function canonicalUint32(text: string): number | undefined {
  if (!/^(0|[1-9][0-9]*)$/.test(text)) return undefined;
  const value = Number(text);
  return value <= 0xffffffff ? value : undefined;
}

/**
 * Reads the server-first message: exactly `r`, `s`, `i`, `k`, `l` in that order, a nonce that extends the
 * client's by at least 24 printable characters, a salt in canonical standard base64, numbers in their
 * shortest decimal form, and a work factor inside the window. Anything else is refused with the reason, and
 * nothing is derived or sent.
 */
export function parseServerFirst(serverFirst: string, clientNonce: string): ScramChallenge {
  const attributes = serverFirst.split(',');
  const names = ['r', 's', 'i', 'k', 'l'];
  if (attributes.length !== names.length) throw new Error(`the challenge has ${attributes.length} attributes, not the five r, s, i, k, l`);
  const values = attributes.map((attribute, index) => {
    const cut = attribute.indexOf('=');
    if (cut < 0 || attribute.slice(0, cut) !== names[index]) throw new Error(`attribute ${index + 1} of the challenge is not "${names[index]}="`);
    return attribute.slice(cut + 1);
  });
  const [nonce, saltText, ...numbers] = values as [string, string, string, string, string];
  if (!nonce.startsWith(clientNonce)) throw new Error('the challenge\'s nonce does not start with the nonce this client sent');
  if (nonce.length - clientNonce.length < MIN_SERVER_NONCE_CHARS) {
    throw new Error(`the server's part of the challenge's nonce is ${nonce.length - clientNonce.length} characters, under ${MIN_SERVER_NONCE_CHARS}`);
  }
  if (/[^\x21-\x7e]/.test(nonce)) throw new Error('the challenge\'s nonce holds a character that is not printable ASCII');
  const salt = canonicalBase64(saltText);
  if (salt === undefined) throw new Error('the challenge\'s salt is not canonical standard base64');
  const parsed = numbers.map((value, index) => {
    const number = canonicalUint32(value);
    if (number === undefined) throw new Error(`the challenge's "${names[index + 2]}" is not a decimal number`);
    return number;
  }) as [number, number, number];
  const params: ScramParams = { iterations: parsed[0], memoryKiB: parsed[1], parallelism: parsed[2] };
  const violation = windowViolation(params, salt.length);
  if (violation !== '') throw new Error(`the challenge is outside the work this driver derives at: ${violation}`);
  return { nonce, salt, params };
}

/** Standard base64 in its one canonical spelling (padded, no line breaks), as bytes; undefined for any other. */
function canonicalBase64(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? new Uint8Array(bytes) : undefined;
}

/** The client key, the stored key and the server key of a salted password. */
export function keysFromSaltedPassword(salted: Uint8Array): ScramKeys {
  const clientKey = hmac(salted, 'Client Key');
  return { clientKey, storedKey: new Uint8Array(createHash('sha256').update(clientKey).digest()), serverKey: hmac(salted, 'Server Key') };
}

/** The AuthMessage that both proofs sign: client-first-bare, server-first and client-final-without-proof. */
export function authMessage(clientFirstBareText: string, serverFirst: string, nonce: string): Uint8Array {
  return new TextEncoder().encode(`${clientFirstBareText},${serverFirst},${CHANNEL_BINDING_NONE},r=${nonce}`);
}

/** The client-final-message: the channel binding, the combined nonce and the proof. */
export function clientFinal(nonce: string, proof: Uint8Array): string {
  return `${CHANNEL_BINDING_NONE},r=${nonce},p=${Buffer.from(proof).toString('base64')}`;
}

/** The ClientProof: the client key XOR the signature of the AuthMessage under the stored key. */
export function clientProof(keys: ScramKeys, message: Uint8Array): Uint8Array {
  const signature = hmac(keys.storedKey, message);
  return keys.clientKey.map((byte, index) => byte ^ (signature[index] as number));
}

/** The ServerSignature: the AuthMessage signed under the server key. */
export function serverSignature(serverKey: Uint8Array, message: Uint8Array): Uint8Array {
  return hmac(serverKey, message);
}

/** Reads `v=<base64 of 32 bytes>`; any other server-final is refused. */
export function parseServerFinal(serverFinal: string): Uint8Array {
  if (!serverFinal.startsWith('v=')) throw new Error('its server_final does not start with "v="');
  const signature = canonicalBase64(serverFinal.slice(2));
  if (signature === undefined || signature.length !== KEY_LENGTH) throw new Error(`its server_final is not the base64 of a ${KEY_LENGTH}-byte signature`);
  return signature;
}

/** Whether the server's signature is the one this login's keys give (constant time). */
export function serverSignatureChecks(serverKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  const expected = serverSignature(serverKey, message);
  return expected.length === signature.length && timingSafeEqual(expected, signature);
}
