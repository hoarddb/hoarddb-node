// SPDX-License-Identifier: Apache-2.0
//
// The five-minute test (unit 13): the README quickstart runs as written, every public method of the ring
// client appears in a README block or an example, and the examples only import names the package exports.
// The packed-install variant of the first test is scripts/pack-quickstart.mjs (npm run pack:check).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { readDocument } from '../../src/ring/read-document.js';
import { publicMethodsOf } from '../helpers/public-methods.js';
import { fencedBlocks, quickstartOf, runQuickstart } from '../helpers/quickstart-run.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const README = readFileSync(join(ROOT, 'README.md'), 'utf8');
const EXAMPLES = join(ROOT, 'examples', 'ring');
const exampleFiles = (): string[] => readdirSync(EXAMPLES).filter((name) => name.endsWith('.mjs')).sort();

/** A project folder whose `hoarddb` is the compiled sources, so the test needs no packed install. */
function projectOfSources(): string {
  const project = mkdtempSync(join(tmpdir(), 'hoarddb-readme-'));
  const package_ = join(project, 'node_modules', 'hoarddb');
  mkdirSync(package_, { recursive: true });
  writeFileSync(join(package_, 'package.json'), JSON.stringify({ name: 'hoarddb', type: 'module', exports: './index.js' }));
  writeFileSync(join(package_, 'index.js'), `export * from ${JSON.stringify(pathToFileURL(join(ROOT, 'build', 'src', 'index.js')).href)};\n`);
  return project;
}

const withoutHeader = (source: string): string => source.replace(/^(\/\/.*\n)+\n?/, '');

test('the README quickstart runs as written against a one-node fake ring and prints what it says it prints', async () => {
  const project = projectOfSources();
  try {
    const run = await runQuickstart(quickstartOf(README), project);
    assert.equal(run.code, 0, `exit ${String(run.code)}\n${run.stderr}`);
    assert.equal(run.stdout, 'Ada bought coffee\n');
    assert.deepEqual(run.seen, ['create_database app', 'create_bucket User', 'upsert', 'push Purchases', 'get', 'pop Purchases']);
    assert.match(README, /It prints `Ada bought coffee`/, 'the README says the same output');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('the quickstart in the README is the quickstart example, and the README says Node 24.7 and shows every command it needs', () => {
  assert.equal(quickstartOf(README), withoutHeader(readFileSync(join(EXAMPLES, 'quickstart.mjs'), 'utf8')));
  const quick = README.slice(README.indexOf('## Quickstart (ring cluster)'), README.indexOf('### The calls'));
  assert.ok(quick.length > 500, 'the section exists');
  assert.match(quick, /Node 24\.7/);
  const commands = fencedBlocks(quick).filter((block) => block.lang === 'bash').map((block) => block.text.trim());
  assert.ok(commands.some((text) => text.includes('npm install')), 'install');
  assert.ok(commands.some((text) => text.includes('hoarddb-server')), 'start a server');
  assert.ok(commands.some((text) => text.includes('HOARDDB_FINGERPRINT')), 'the fingerprint');
  assert.ok(commands.some((text) => text === 'node first.mjs'), 'run it');
});

test('a second run of the quickstart is a second run of the same program: it needs nothing the first did not leave', () => {
  const code = quickstartOf(README);
  assert.match(code, /createDatabase\('app', \{ ifNotExists: true \}\)/);
  assert.match(code, /upsert\(/, 'an insert would fail the second time');
  assert.doesNotMatch(code, /\.insert\(/);
});

test('every public method appears in a README block or an example', () => {
  const text = [...fencedBlocks(README).filter((block) => ['js', 'ts', 'cjs'].includes(block.lang)).map((block) => block.text), ...exampleFiles().map((name) => readFileSync(join(EXAMPLES, name), 'utf8'))].join('\n');
  const missing: string[] = [];
  for (const file of ['client.ts', 'bucket.ts', 'entity.ts']) {
    const methods = publicMethodsOf(file).map((method) => method.name);
    assert.ok(methods.length >= 3, `${file} was read: ${methods.join(', ')}`);
    for (const name of methods) if (!new RegExp(`[.\\s]${name}\\(`).test(text)) missing.push(`${file}: ${name}`);
  }
  assert.deepEqual(missing, [], 'add a line that calls each of these to an example or the quickstart');
});

test('every example is a module that parses, and imports only names the package exports', async () => {
  const exported = new Set(Object.keys(await import(pathToFileURL(join(ROOT, 'build', 'src', 'index.js')).href)));
  assert.ok(exported.has('RingClient') && exported.has('RingBucket') && exported.has('readDocument'));
  assert.deepEqual(exampleFiles(), ['batch.mjs', 'cluster.mjs', 'connect.mjs', 'documents.mjs', 'keyed-stores.mjs', 'queue.mjs', 'quickstart.mjs']);
  for (const name of exampleFiles()) {
    const source = readFileSync(join(EXAMPLES, name), 'utf8');
    const check = spawnSync(process.execPath, ['--check', join(EXAMPLES, name)], { encoding: 'utf8' });
    assert.equal(check.status, 0, `${name} does not parse: ${check.stderr}`);
    assert.match(source, /^\/\/ SPDX-License-Identifier: Apache-2.0/);
    for (const match of source.matchAll(/import \{([^}]*)\} from 'hoarddb'/g)) {
      for (const word of (match[1] as string).split(',').map((part) => part.trim()).filter(Boolean)) assert.ok(exported.has(word), `${name} imports ${word}, which the package does not export`);
    }
  }
});

test('the README states the integer rules the driver has: no int64 option, and a whole value is int32 when it fits', () => {
  // readDocument takes the bytes and nothing else, so an option the README names cannot be set.
  assert.equal(readDocument.length, 1);
  assert.doesNotMatch(README, /int64: '/, 'the README names no int64 option');
  // A bigint and a whole number are written by one rule (int32 when the value fits, else int64); a reader
  // who stores 5n and declared the field int64 must not be told the wire type is int64.
  assert.match(README, /\| `bigint` \| int32 if it fits, else int64 \|/);
  assert.match(README, /\| `number` \| int32 if whole and it fits, int64 if whole and larger \(up to 2\^53\), else double \|/);
});

test('the workflows run the Node major the package requires', () => {
  // A workflow on an older major passes or fails for reasons a user of the supported version never sees.
  const engines = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { engines: { node: string } }).engines.node;
  const major = /^>=(\d+)\./.exec(engines)?.[1];
  assert.ok(major, `engines.node is ${engines}`);
  for (const workflow of ['ci.yml', 'release.yml']) {
    const text = readFileSync(join(ROOT, '.github', 'workflows', workflow), 'utf8');
    const versions = [...text.matchAll(/node-version: '(\d+)'/g)].map((match) => match[1]);
    assert.ok(versions.length > 0, `${workflow} sets a Node version`);
    for (const version of versions) assert.equal(version, major, `${workflow} runs Node ${major}`);
  }
});
