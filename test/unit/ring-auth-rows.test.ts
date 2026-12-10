// SPDX-License-Identifier: Apache-2.0
//
// The `auth` and `session` rows of the corpus (clients/testdata/driver-vectors/v1.json), replayed by the
// ring login and connection against a fake node. Three kinds of row, and what each proves:
//   - a request a driver sends: the opening frame this login writes is the row's request, byte for byte
//     (the row fixes the nonce, the client string and the protocol version), and the answer the row froze
//     is decoded into the refusal it names;
//   - a request a driver never sends (a password in the login, channel binding, protocol 2, a proof with
//     no challenge): this login's opening frame is not that frame and carries none of what the row
//     refuses, and the server's refusal of it decodes into the row's reason and words;
//   - the two-frame exchanges the server varies per run (success, wrong password, unknown user, foreign
//     nonce): the whole exchange runs against a node that holds the account, and the shapes of the
//     answers are the row's.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { decodeDocument, encodeDocument } from '../../src/codec/index.js';
import { LoginEndedError, LoginHoldingOffError, LoginRefusedError, RingLogin } from '../../src/ring/login.js';
import { RingConnection } from '../../src/ring/connection.js';
import { makeTrustPolicy } from '../../src/trust.js';
import { requestIdHex } from '../../src/wire/frame.js';
import { Op } from '../../src/wire/opcodes.js';
import { FakeScramNode, saltOf, standInDerive } from '../helpers/fake-scram-node.js';
import type { FakeServer } from '../helpers/fake-server.js';
import { startRingServer } from '../helpers/ring-server.js';
import { makeTlsIdentity, removeTlsIdentity, type TlsIdentity } from '../helpers/tls-identity.js';
import { bytesToHex, hexToBytes, loadDriverVectors } from '../helpers/vectors.js';

interface Payload {
  opcode: number;
  opcode_name: string;
  request_id_hex: string;
  payload_hex: string;
  payload_json?: Record<string, unknown>;
  allowed_fields?: string[];
}

interface AuthRow {
  name: string;
  group: string;
  request: Payload;
  response: Payload;
  proof?: { request: Payload; response: Payload; auth_fail?: { reason: number; name: string; message_contains: string[] } };
  auth_fail?: { reason: number; name: string; message_contains: string[] };
}

const rows = (loadDriverVectors().vectors as unknown as AuthRow[]).filter((row) => row.group === 'auth' || row.group === 'session');
const authRows = rows.filter((row) => row.group === 'auth');
const ROOT_PASSWORD = 'vectors-root-password';
const CLIENT = 'hoarddb-vectors/1';

let identity: TlsIdentity;
const servers: FakeServer[] = [];

before(() => {
  identity = makeTlsIdentity();
});

after(async () => {
  for (const server of servers) await server.close();
  removeTlsIdentity(identity);
});

/** The user name and the client nonce of a client-first message, whatever its gs2 header. */
function partsOf(message: string): { username: string; nonce: string } {
  const match = /n=([^,]*),r=(.*)$/.exec(message) as RegExpExecArray;
  return { username: (match[1] as string).replaceAll('=2C', ',').replaceAll('=3D', '='), nonce: match[2] as string };
}

const frameOf = (payload: Payload): { opcode: number; payload: Uint8Array } => ({ opcode: payload.opcode, payload: hexToBytes(payload.payload_hex) });

/** Whether this driver's login can send the row's request at all. */
function driverSends(row: AuthRow): boolean {
  const body = row.request.payload_json as Record<string, unknown>;
  return row.request.opcode === Op.AUTH && String(body['message']).startsWith('n,,') && !('password' in body) && String(body['protocol_version']) !== '2' && Number((body['protocol_version'] as { $numberLong?: string }).$numberLong ?? 1) === 1;
}

test('the corpus holds ten login rows and one ping row', () => {
  assert.equal(authRows.length, 10);
  assert.equal(rows.length, 11);
});

for (const row of authRows) {
  test(`${row.name}`, async () => {
    const body = row.request.payload_json as Record<string, unknown>;
    // A proof with no challenge is the one row whose request is not an AUTH: the login that answers it is the ordinary one.
    const { username, nonce } = row.request.opcode === Op.AUTH ? partsOf(String(body['message'])) : { username: 'admin', nonce: 'aG9hcmRkYi12ZWN0b3Itbm9uY2UtdjAw' };
    const authFail = row.auth_fail ?? row.proof?.auth_fail;
    const node = new FakeScramNode(username, ROOT_PASSWORD, saltOf(1));
    if (row.proof === undefined) node.openingReply = frameOf(row.response);
    else if (row.proof.response.opcode === Op.AUTH_FAIL) node.proofReply = frameOf(row.proof.response);
    let derives = 0;
    const login = new RingLogin({ username, password: ROOT_PASSWORD, clientName: CLIENT, newNonce: () => nonce, deriveSalted: standInDerive, onDerive: () => { derives += 1; } });
    const outcome = await login.exchange(node.connection(), 'node:7433').then((info) => ({ info }), (error: unknown) => ({ error }));
    const opening = node.requests[0] as Record<string, unknown>;

    if (driverSends(row)) {
      assert.equal(bytesToHex(encodeDocument(opening)), row.request.payload_hex, 'the opening frame is the row\'s request, byte for byte');
    } else {
      assert.notEqual(bytesToHex(encodeDocument(opening)), row.request.payload_hex, 'this login never writes the row\'s request');
      assert.equal(node.opcodes[0], Op.AUTH, 'the first frame of a login is AUTH, never a proof');
      if (row.request.opcode === Op.AUTH) for (const member of Object.keys(opening)) assert.ok(row.request.allowed_fields?.includes(member), `${member} is not one the row allows`);
      assert.ok(!('password' in opening) && !('token' in opening), 'a login never carries a password or a token');
      assert.ok((opening['message'] as string).startsWith('n,,'), 'no channel binding and no authorization identity');
      assert.equal(opening['protocol_version'], 1n);
    }

    if (authFail !== undefined) {
      const error = (outcome as { error?: unknown }).error;
      assert.ok(error instanceof LoginRefusedError, `${row.name}: ${String(error)}`);
      assert.equal(error.authFailCode, authFail.reason);
      assert.ok(error.message.includes(`(${authFail.name})`), `${error.message} names ${authFail.name}`);
      for (const words of authFail.message_contains) assert.ok(error.message.includes(words), `the server's words "${words}" are in: ${error.message}`);
      const document = decodeDocument(frameOf(row.proof === undefined ? row.response : row.proof.response).payload, 'safe');
      assert.ok(error.message.includes(String(document['message'])), 'the server\'s whole sentence is kept');
      // What each refusal does to the login that got it (the Go table): the exchange and credential refusals end it, a rate limit holds it off, and "already logged in" does neither.
      const next = await login.exchange(node.connection(), 'node:7433').then(() => undefined, (caught: unknown) => caught);
      if ([1, 5, 9].includes(authFail.reason)) assert.ok(next instanceof LoginEndedError, `the next login: ${String(next)}`);
      else if (authFail.reason === 6) assert.ok(next instanceof LoginHoldingOffError, `the next login: ${String(next)}`);
      else assert.ok(next instanceof LoginRefusedError, `the login was not ended: ${String(next)}`);
    } else {
      const info = (outcome as { info?: { passwordMinLength: number } }).info;
      assert.ok(info !== undefined, `the exchange logs in: ${String((outcome as { error?: unknown }).error)}`);
      const row12 = decodeDocument(hexToBytes((row.proof as { response: Payload }).response.payload_hex), 'safe');
      assert.equal(info.passwordMinLength, Number(row12['password_min_length']));
      assert.deepEqual(Object.keys(decodeDocument(hexToBytes((row.proof as { response: Payload }).response.payload_hex), 'safe')), ['success', 'message', 'protocol_version', 'server_version', 'capabilities', 'password_min_length', 'server_final']);
      assert.equal(derives, 1);
    }

    if (row.proof !== undefined) {
      const proofBody = node.requests[1] as Record<string, unknown>;
      assert.deepEqual(Object.keys(proofBody), row.proof.request.allowed_fields, 'the second frame carries the row\'s one member');
      assert.match(proofBody['message'] as string, /^c=biws,r=[^,]+,p=[A-Za-z0-9+/]{43}=$/, 'the client-final is channel binding "biws", the combined nonce and a 32-byte proof');
      assert.ok(String(proofBody['message']).includes(`r=${nonce}`), 'the proof names the nonce this login sent, extended by the server');
    }
  });
}

test('ping before authentication: the PING row\'s request id is echoed on the PONG, with no payload', async () => {
  const row = rows.find((candidate) => candidate.group === 'session') as AuthRow;
  assert.equal(row.request.opcode, 160);
  assert.equal(row.response.opcode, 161);
  assert.equal(row.request.payload_hex, '');
  const server = await startRingServer(identity, {}, servers);
  const connection = await RingConnection.dial({
    host: '127.0.0.1', port: server.server.port, dialTimeoutMs: 5000,
    trust: makeTrustPolicy({ fingerprints: [identity.fingerprint], knownServersPath: false }, [], 1),
    login: new RingLogin({ username: server.node.username, password: 'correct horse battery staple', deriveSalted: standInDerive }),
  });
  const id = hexToBytes(row.request.request_id_hex);
  const answer = connection.request(row.request.opcode, hexToBytes(row.request.payload_hex), { id });
  await new Promise<void>((resolve) => { const poll = setInterval(() => { if (server.seen.length > 0) { clearInterval(poll); resolve(); } }, 5); });
  const entry = server.seen[0] as (typeof server.seen)[number];
  assert.equal(entry.frame.opcode, 160);
  assert.equal(requestIdHex(entry.frame.requestId), row.request.request_id_hex);
  entry.on.reply(row.response.opcode, entry.frame.requestId, hexToBytes(row.response.payload_hex));
  const frame = await answer;
  assert.equal(frame.opcode, 161);
  assert.equal(requestIdHex(frame.requestId), row.response.request_id_hex);
  assert.equal(frame.payload.length, 0);
  connection.close();
});
