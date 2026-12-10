// SPDX-License-Identifier: Apache-2.0
//
// The server half of the login exchange, with no socket: a node that holds one account, challenges with
// the account's salt and checks the proof, as the server does (SCRAM over a derived key). The derivation is
// a fast stand-in on both halves, so a test runs the whole exchange in milliseconds; the real Argon2id is
// proven against the vectors in ring-argon2.test.ts. Each field a test overrides is one thing the real
// server could do wrong or differently.

import { createHash, createHmac, pbkdf2Sync, timingSafeEqual } from 'node:crypto';

import { decodeDocument, encodeDocument } from '../../src/codec/index.js';
import type { LoginFrame, LoginTransport } from '../../src/ring/login.js';
import { authMessage, keysFromSaltedPassword, serverSignature } from '../../src/ring/scram.js';

export const AUTH = 0x01;
export const AUTH_OK = 0x02;
export const AUTH_FAIL = 0x03;
export const AUTH_CHALLENGE = 0x05;
export const AUTH_PROOF = 0x06;
export const ERROR = 0xa2;

/** What both halves derive with in a test: one PBKDF2 round, not Argon2id. */
export const standInDerive = async (password: Uint8Array, salt: Uint8Array): Promise<Uint8Array> => new Uint8Array(pbkdf2Sync(password, salt, 1, 32, 'sha256'));

export const saltOf = (fill: number): Uint8Array => new Uint8Array(16).fill(fill);

export function frameOf(opcode: number, document: Record<string, unknown>): LoginFrame {
  return { opcode, payload: encodeDocument(document) };
}

export function authFailFrame(reason: number, message: string): LoginFrame {
  return frameOf(AUTH_FAIL, { reason, message });
}

interface Pending {
  nonce: string;
  clientFirstBare: string;
  serverFirst: string;
}

let nextNode = 1;

export class FakeScramNode {
  /** The address a login says it is talking to: one per node, so a test can tell two nodes apart. */
  readonly address = `node-${nextNode++}.test:7433`;
  /** Connections that sent a first frame. */
  opened = 0;
  /** AUTH_PROOF frames received. */
  proofs = 0;
  /** The client-first messages received, one per connection. */
  clientFirsts: string[] = [];
  /** The documents of every request received, in order. */
  requests: Record<string, unknown>[] = [];
  /** The opcode of each, in the same order. */
  opcodes: number[] = [];
  /** Replaces the answer to the opening AUTH. */
  openingReply: LoginFrame | undefined;
  /** Replaces the answer to AUTH_PROOF. */
  proofReply: LoginFrame | undefined;
  /** Replaces the server-first message (given the client's nonce). */
  challengeOverride: ((clientNonce: string) => string) | undefined;
  /** Replaces the AUTH_OK document (given the real server-final). */
  authOk: ((serverFinal: string) => Record<string, unknown>) | undefined;

  constructor(
    readonly username: string,
    private password: string,
    private salt: Uint8Array,
    /** What the node derives the salted password with; the stand-in unless a test runs the client's real derivation. */
    private readonly derive: (password: Uint8Array, salt: Uint8Array) => Promise<Uint8Array> = standInDerive,
  ) {}

  changePassword(password: string, salt: Uint8Array): void {
    this.password = password;
    this.salt = salt;
  }

  /** One connection's worth of the server: the transport a login exchanges over. */
  connection(): LoginTransport {
    let pending: Pending | undefined;
    return {
      exchange: async (opcode, request) => {
        this.requests.push(request);
        this.opcodes.push(opcode);
        if (opcode === AUTH) {
          this.opened += 1;
          const message = request['message'] as string;
          this.clientFirsts.push(message);
          if (this.openingReply !== undefined) return this.openingReply;
          const clientFirstBare = message.slice('n,,'.length);
          const clientNonce = (clientFirstBare.split(',')[1] as string).slice(2);
          const nonce = `${clientNonce}${'S'.repeat(32)}`;
          const serverFirst = this.challengeOverride?.(clientNonce) ?? `r=${nonce},s=${Buffer.from(this.salt).toString('base64')},i=3,k=65536,l=4`;
          pending = { nonce, clientFirstBare, serverFirst };
          return frameOf(AUTH_CHALLENGE, { message: serverFirst });
        }
        this.proofs += 1;
        if (this.proofReply !== undefined) return this.proofReply;
        if (pending === undefined) return authFailFrame(9, 'a proof with no challenge');
        const keys = keysFromSaltedPassword(await this.derive(new TextEncoder().encode(this.password), this.salt));
        const final = request['message'] as string;
        const proof = new Uint8Array(Buffer.from(final.slice(final.indexOf(',p=') + 3), 'base64'));
        const message = authMessage(pending.clientFirstBare, pending.serverFirst, pending.nonce);
        // The client key is the proof XOR the signature of the AuthMessage under the stored key; its hash is the stored key.
        const signature = new Uint8Array(createHmac('sha256', keys.storedKey).update(message).digest());
        const clientKey = proof.map((byte, index) => byte ^ (signature[index] as number));
        if (!timingSafeEqual(createHash('sha256').update(clientKey).digest(), keys.storedKey)) return authFailFrame(1, 'the password is wrong');
        const serverFinal = `v=${Buffer.from(serverSignature(keys.serverKey, message)).toString('base64')}`;
        return frameOf(AUTH_OK, this.authOk?.(serverFinal) ?? {
          success: true, message: '', protocol_version: 1n, server_version: 'fake-1.3', capabilities: [], password_min_length: 12n, server_final: serverFinal,
        });
      },
    };
  }
}

export const documentOf = (frame: LoginFrame): Record<string, unknown> => decodeDocument(frame.payload, 'safe');
