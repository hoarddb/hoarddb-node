// SPDX-License-Identifier: Apache-2.0
//
// The five-minute test, from the tarball: npm pack, install the packed file into an empty folder, and run
// the README quickstart there against the one-node fake ring. A real server is not needed: the rig runs the
// login and the handful of requests the quickstart sends (test/helpers/quickstart-rig.ts). Run after
// npm run build and npm run build:test (npm run pack:check does both). Exits 1 on the first failure.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(tmpdir(), 'hoarddb-node-quickstart-'));

function fail(message) {
  process.stderr.write(`pack-quickstart FAILED: ${message}\n`);
  rmSync(scratch, { recursive: true, force: true });
  process.exit(1);
}

function run(command, args, cwd, label) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) fail(`${label} failed (exit ${String(result.status)}):\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

const helpers = join(packageRoot, 'build', 'test', 'helpers', 'quickstart-run.js');
let quickstart;
try {
  quickstart = await import(pathToFileURL(helpers).href);
} catch (error) {
  fail(`${helpers} is missing: run npm run build:test first (${error.message})`);
}

const packed = run('npm', ['pack', '--json', '--silent', '--pack-destination', scratch], packageRoot, 'npm pack');
const tarball = join(scratch, JSON.parse(packed.slice(packed.search(/^\[/m)))[0].filename);
const project = join(scratch, 'hello');
run('mkdir', [project], scratch, 'mkdir');
run('npm', ['init', '-y'], project, 'npm init');
run('npm', ['install', tarball, '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], project, 'npm install of the tarball');

// The exports map: the one name a user imports resolves both ways and carries the ring client.
for (const check of [
  ['--input-type=module', '-e', "import { RingClient, RingBucket, RingEntity, RingStore, readDocument } from 'hoarddb'; if (![RingClient, RingBucket, RingEntity, RingStore, readDocument].every((x) => typeof x === 'function')) process.exit(1)"],
  ['-e', "const m = require('hoarddb'); if (typeof m.RingClient?.dial !== 'function' || typeof m.RingBucket !== 'function') process.exit(1)"],
]) {
  run(process.execPath, check, project, `loading the ring client (${check[0]})`);
}

const run1 = await quickstart.runQuickstart(quickstart.quickstartOf(readFileSync(join(packageRoot, 'README.md'), 'utf8')), project);
if (run1.code !== 0) fail(`the README quickstart exited ${String(run1.code)} in the installed package:\n${run1.stdout}${run1.stderr}`);
if (run1.stdout !== 'Ada bought coffee\n') fail(`the README quickstart printed ${JSON.stringify(run1.stdout)}, not "Ada bought coffee"`);

rmSync(scratch, { recursive: true, force: true });
process.stdout.write('pack-quickstart: the packed file installs into an empty folder and the README quickstart runs there\n');
