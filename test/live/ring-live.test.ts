// SPDX-License-Identifier: Apache-2.0
//
// The live test of unit 14: every public method of the ring client is called once against a real
// three-node ring. It skips (with the reason) when HOARDDB_LIVE_ADDRS is unset, because the suite that
// runs in every checkout has no ring; the ring is the operator's to start, as the Go driver's live test
// starts with HOARDDB_SERVER_BIN. Set:
//
//   HOARDDB_LIVE_ADDRS          the driver addresses of the three nodes, comma separated
//   HOARDDB_ROOT_PASSWORD       the root password the ring was started with
//   HOARDDB_LIVE_KNOWN_SERVERS  a known-servers file with every address and its raw key, as `hoarddb`
//                               writes it (the way to trust a ring of three)
//   HOARDDB_LIVE_FINGERPRINTS   or one SHA256: key pin; a pin is applied to every server dialled, so it
//                               suits a ring whose nodes share a key and not a real three-node one
//   HOARDDB_ROOT_USER           admin when unset
//   HOARDDB_LIVE_INSECURE=1     for a throwaway ring on a test machine
//
// npm run test:live runs it.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeTrustPolicy } from '../../src/trust.js';
import { RingLogin } from '../../src/ring/login.js';
import { ringContractSteps, type RingContractScene } from '../helpers/ring-contract.js';

const addresses = (process.env['HOARDDB_LIVE_ADDRS'] ?? '').split(',').map((address) => address.trim()).filter((address) => address !== '');

const skip = addresses.length === 0
  ? 'HOARDDB_LIVE_ADDRS is not set: start a three-node ring and set it to the three driver addresses, for example HOARDDB_LIVE_ADDRS=127.0.0.1:17533,127.0.0.1:17543,127.0.0.1:17553, with HOARDDB_ROOT_PASSWORD and either HOARDDB_LIVE_KNOWN_SERVERS or HOARDDB_LIVE_INSECURE=1'
  : false;

const insecureReason = 'the live test dials a ring it started on a throwaway test virtual machine';

/** `host:port` split, the way the dialler reads it. */
function splitAddress(address: string): { host: string; port: number } {
  const split = /^\[([^\]]+)\]:(\d+)$/.exec(address) ?? /^([^:[\]]+):(\d+)$/.exec(address);
  if (split === null) throw new Error(`the live address "${address}" is not host:port`);
  return { host: split[1] as string, port: Number(split[2]) };
}

test('every public method is called once against a built three-node ring', { skip, timeout: 600_000 }, async (t) => {
  assert.ok(addresses.length >= 3, `HOARDDB_LIVE_ADDRS lists ${addresses.length} address(es) and the test needs the three of a built ring`);
  const password = process.env['HOARDDB_ROOT_PASSWORD'] ?? '';
  assert.notEqual(password, '', 'HOARDDB_ROOT_PASSWORD is not set: export the password the ring\'s nodes were started with');
  const user = process.env['HOARDDB_ROOT_USER'] ?? 'admin';
  const insecure = process.env['HOARDDB_LIVE_INSECURE'] === '1';
  const knownServersPath = process.env['HOARDDB_LIVE_KNOWN_SERVERS'] ?? '';
  const fingerprints = (process.env['HOARDDB_LIVE_FINGERPRINTS'] ?? '').split(',').map((fingerprint) => fingerprint.trim()).filter((fingerprint) => fingerprint !== '');
  assert.ok(insecure || knownServersPath !== '' || fingerprints.length > 0, 'set HOARDDB_LIVE_KNOWN_SERVERS to a known-servers file with every node\'s key, or HOARDDB_LIVE_INSECURE=1 for a throwaway ring');
  // A pin is applied to every server the client dials, so more than one pin for the one address dial takes
  // is refused; that is why a real three-node ring is trusted through the file.
  assert.ok(insecure || knownServersPath !== '' || fingerprints.length === 1, `a pin is applied to every server dialled, so a three-node ring needs HOARDDB_LIVE_KNOWN_SERVERS; ${fingerprints.length} pins were given`);

  const trust = makeTrustPolicy(insecure ? { insecure: { reason: insecureReason } } : knownServersPath !== '' ? { knownServersPath } : { fingerprints }, [], 1);
  t.diagnostic(`trusting ${addresses.join(', ')} via ${insecure ? 'insecure verification' : knownServersPath !== '' ? knownServersPath : 'a pin'}`);
  const dialled = splitAddress(addresses[0] as string);
  const trustOptions = insecure ? { insecure: { reason: insecureReason } } : knownServersPath !== '' ? { knownServersPath } : { fingerprint: fingerprints[0] as string };
  const scene: RingContractScene = {
    dial: { address: addresses[0] as string, user, password, ...trustOptions },
    connect: { host: dialled.host, port: dialled.port, trust, login: new RingLogin({ username: user, password }) },
    expectedAddresses: addresses,
    // A unique database means a second run needs nothing cleaned up, and a failed run leaves what it wrote.
    database: `live_unit14_${Date.now().toString(36)}_${process.pid}`,
    bucketName: 'User',
  };

  let stopped = '';
  try {
    for (const step of ringContractSteps()) {
      if (stopped !== '') break;
      await t.test(step.method, async () => {
        try {
          await step.run(scene);
        } catch (error) {
          stopped = step.method;
          throw error;
        }
      });
    }
  } finally {
    // close is safe twice, and the RingClient.close step already ran when it could.
    scene.second?.close();
    scene.client?.close();
  }
  assert.equal(stopped, '', `stopped at ${stopped}: the steps after it read the document, store or lease it leaves on the ring`);
});
