// SPDX-License-Identifier: Apache-2.0
//
// A server for the ring connection's tests: a real TLS 1.3 listener that runs the login exchange itself
// (a FakeScramNode holds the account) and hands every other frame to the test, which answers when it
// chooses. Frames are handed over one at a time, so a test's handler must not wait for a later frame.

import { decodeDocument } from '../../src/codec/index.js';
import { AUTH_PROOF, type LoginTransport } from '../../src/ring/login.js';
import type { Frame } from '../../src/wire/frame.js';
import { Op } from '../../src/wire/opcodes.js';
import { FakeScramNode, saltOf } from './fake-scram-node.js';
import { startFakeServer, type FakeConnection, type FakeServer, type FakeServerOptions } from './fake-server.js';
import type { TlsIdentity } from './tls-identity.js';

export const RING_REPLY = 223;
export const USER = 'ada';
export const PASSWORD = 'correct horse battery staple';

export interface Ring {
  server: FakeServer;
  node: FakeScramNode;
  /** The ring frames the server received, in order, with the connection each came on. */
  seen: { frame: Frame; on: FakeConnection }[];
  /** How many logins began (AUTH frames) on this server, refused ones included. */
  readonly logins: { count: number };
}

export interface RingServerOptions {
  node?: FakeScramNode;
  extra?: Partial<FakeServerOptions>;
  /** Answer every ring frame at once with the first four bytes of its payload. */
  answer?: boolean;
  /** Called for every ring frame after it is recorded; the test answers through `on.reply`. */
  onRing?: (frame: Frame, on: FakeConnection) => void;
  /** Called for every AUTH frame before the login runs, with the number of this login (from 1); returning true means the test answered it and the login does not run. */
  onLogin?: (frame: Frame, on: FakeConnection, number: number) => boolean;
}

/** Starts the server and records it in `servers`, so the test can close it. */
export async function startRingServer(identity: TlsIdentity, options: RingServerOptions, servers: FakeServer[]): Promise<Ring> {
  const node = options.node ?? new FakeScramNode(USER, PASSWORD, saltOf(1));
  const seen: Ring['seen'] = [];
  const logins = new Map<FakeConnection, LoginTransport>();
  const counted = { count: 0 };
  const server = await startFakeServer({
    identity,
    onFrame: (frame, conn) => {
      if (frame.opcode === Op.AUTH || frame.opcode === AUTH_PROOF) {
        if (frame.opcode === Op.AUTH) {
          counted.count += 1;
          if (options.onLogin?.(frame, conn, counted.count) === true) return undefined;
        }
        let transport = logins.get(conn);
        if (transport === undefined) {
          transport = node.connection();
          logins.set(conn, transport);
        }
        return transport.exchange(frame.opcode, decodeDocument(frame.payload, 'safe')).then((reply) => conn.reply(reply.opcode, frame.requestId, reply.payload));
      }
      seen.push({ frame, on: conn });
      if (options.answer === true) conn.reply(RING_REPLY, frame.requestId, frame.payload.subarray(0, 4));
      options.onRing?.(frame, conn);
      return undefined;
    },
    ...options.extra,
  });
  servers.push(server);
  return { server, node, seen, logins: counted };
}
