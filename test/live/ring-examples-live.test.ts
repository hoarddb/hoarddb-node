// SPDX-License-Identifier: Apache-2.0
//
// The shipped examples against a real ring: each example named here runs to the end, twice in a row (an example
// that cannot be run again is a trap for the next reader), and exits 0. It skips (with the reason) when
// HOARDDB_LIVE_ADDRS is unset, like ring-live.test.ts, and it needs the package built (npm run build) because an
// example imports `hoarddb`. Set HOARDDB_LIVE_ADDRS (the first address is dialled), HOARDDB_ROOT_PASSWORD, and one pin in
// HOARDDB_LIVE_FINGERPRINTS (the examples read HOARDDB_FINGERPRINT).
//
// npm run test:live runs it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const addresses = (process.env['HOARDDB_LIVE_ADDRS'] ?? '').split(',').map((address) => address.trim()).filter((address) => address !== '');
const fingerprint = (process.env['HOARDDB_LIVE_FINGERPRINTS'] ?? '').split(',').map((pin) => pin.trim()).find((pin) => pin !== '') ?? '';

const skip = addresses.length === 0 || fingerprint === ''
  ? 'HOARDDB_LIVE_ADDRS or HOARDDB_LIVE_FINGERPRINTS is not set: start a ring and set both (see ring-live.test.ts)'
  : false;

/** Examples that need only the one ring and no other setup. */
const examples = ['examples/ring/keyed-stores.mjs'];

async function runExample(file: string): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, [file], {
    env: {
      ...process.env,
      HOARDDB_ADDR: addresses[0] ?? '',
      HOARDDB_FINGERPRINT: fingerprint,
      HOARDDB_ROOT_PASSWORD: process.env['HOARDDB_ROOT_PASSWORD'] ?? '',
    },
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  clearTimeout(timer);
  return { code, output };
}

for (const file of examples) {
  test(`${file} runs to the end twice against a real ring`, { skip, timeout: 300_000 }, async () => {
    for (const attempt of [1, 2]) {
      const { code, output } = await runExample(file);
      assert.equal(code, 0, `${file} run ${attempt} exited ${String(code)}:\n${output}`);
    }
  });
}
