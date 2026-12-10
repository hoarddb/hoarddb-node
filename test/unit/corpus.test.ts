// SPDX-License-Identifier: Apache-2.0
//
// One corpus. The frozen vectors every driver is tested against live in clients/testdata/ in the
// monorepo and in testdata/ at the repository root in the exported repository, where this package is
// the root. This package keeps no second copy of them, nor of the handbook beside them: a copy falls
// behind the original and hides every change the server made since (it did: the drift test that stood
// here failed). testdataPath() reads the one that is there.
// The second test holds the corpus to a rule: every row is either run by a replay test of this
// package or held for a stated reason, so a row added to the corpus fails here until someone says
// which.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadDriverVectors } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { KEYED_CLASSES_OF_UNIT_3 } from '../helpers/ring-keyed-rows.js';
import { testdataPath } from '../helpers/testdata.js';

test('the corpus is read in place: the package testdata/, or the one beside it', () => {
  const loaded = testdataPath('driver-vectors/v1.json');
  assert.ok(existsSync(loaded), `${loaded} is not readable`);
  const sharedTree = resolve(process.cwd(), '..', 'testdata');
  if (existsSync(sharedTree)) {
    const packageTree = resolve(process.cwd(), 'testdata');
    assert.ok(
      !existsSync(packageTree),
      `${packageTree} exists: the shared original is ${sharedTree}, and a second copy drifts from it. Delete this one.`,
    );
  }
  const handbook = resolve(process.cwd(), 'handbook');
  assert.ok(
    !existsSync(handbook),
    `${handbook} exists: the shared original is ${resolve(process.cwd(), '..', 'handbook')}, and a second copy drifts from it. Delete this one.`,
  );
});

test('a corpus file is found in the package first, then beside it', () => {
  const root = mkdtempSync(join(tmpdir(), 'hoarddb-node-corpus-'));
  try {
    const packageRoot = join(root, 'hoarddb-node');
    mkdirSync(join(packageRoot, 'testdata', 'driver-vectors'), { recursive: true });
    mkdirSync(join(root, 'testdata', 'bson-vectors'), { recursive: true });
    writeFileSync(join(packageRoot, 'testdata', 'driver-vectors', 'v1.json'), '{}');
    writeFileSync(join(root, 'testdata', 'bson-vectors', 'v1.json'), '{}');
    assert.equal(
      testdataPath('driver-vectors/v1.json', packageRoot),
      join(packageRoot, 'testdata', 'driver-vectors', 'v1.json'),
    );
    assert.equal(
      testdataPath('bson-vectors/v1.json', packageRoot),
      join(root, 'testdata', 'bson-vectors', 'v1.json'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a corpus file that is nowhere names both places it looked', () => {
  const root = mkdtempSync(join(tmpdir(), 'hoarddb-node-corpus-'));
  try {
    assert.throws(
      () => testdataPath('trust-vectors/v1.json', root),
      (error: Error) => {
        assert.ok(error.message.includes(join(root, 'testdata', 'trust-vectors', 'v1.json')), error.message);
        assert.ok(
          error.message.includes(join(resolve(root, '..'), 'testdata', 'trust-vectors', 'v1.json')),
          error.message,
        );
        return true;
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** What happens to a row: run by a named replay test, or held with the reason and where it is lifted. */
type Disposition = { run: string } | { held: string };

const RING_HELD = {
  held: 'ring wire: a row no named ring test replays yet',
};

/** The topology rows of unit 4: the request and reply codec, the member blobs and the slot table. */
const RING_TOPOLOGY: Disposition = { run: 'test/unit/ring-topology.test.ts' };

/** The get-many rows of unit 4: the frame and its reply. */
const RING_GET_MANY: Disposition = { run: 'test/unit/ring-get-many.test.ts' };

/** The one topology reply a hand-written reader does not refuse: an integer written wider is read on purpose, as the Go decoder reads it. */
const WIDENED_INTEGER: Disposition = {
  held: 'topology-widened-integer: the node refuses a reply whose rf is not an int32, and this reader takes any integer width so a server one version ahead can widen one (the test of ring-topology.test.ts reads this row through)',
};

/** The ring rows the value codec of unit 2 makes pass: the canonical documents of RING_LIST, RING_COUNT and the reply. */
const RING_CANONICAL: Disposition = { run: 'test/unit/ring-canonical.test.ts' };

/** The keyed request refusals the keyed codec of unit 3 decides on the bytes (and, for three, on the intent a typed call could form). */
const RING_KEYED: Disposition = { run: 'test/unit/ring-keyed.test.ts' };

/** The one reply row a canonical reader does not refuse: P17, a member the table does not know is skipped. */
const LENIENT_UNKNOWN_MEMBER: Disposition = {
  held: 'lenient-unknown-member: a reply member the reader does not know is skipped (the test of ring-canonical.test.ts reads this row through); no ring decoder refuses it',
};

interface CorpusRow {
  group: string;
  kind: string;
  name: string;
  request?: { opcode?: number; payload_hex?: string };
  response?: { opcode?: number };
  refuse?: { direction?: string };
}

/** The ring rows a codec of this package decides on its own bytes: refusals of a list, count or keyed request, and of a reply. */
function ringCanonicalRule(row: CorpusRow): Disposition | undefined {
  if (row.kind !== 'refuse') return undefined;
  const direction = row.refuse?.direction;
  if (direction === 'request' && (row.request?.opcode === 218 || row.request?.opcode === 219)) return RING_CANONICAL;
  if (direction === 'request' && row.request?.opcode === 220) return RING_KEYED;
  if (direction === 'reply' && row.name === 'ring reply refused: an extra member') return LENIENT_UNKNOWN_MEMBER;
  if (direction === 'reply' && row.name.startsWith('ring reply refused:')) return RING_CANONICAL;
  return undefined;
}

/** The reply and error decoders of unit 3 (the replies of a list, a count and a keyed request). */
const RING_EXCHANGE: Disposition = { run: 'test/unit/ring-reply.test.ts and test/unit/ring-errors.test.ts, with the request of the row written by ring-canonical.test.ts or ring-keyed.test.ts' };

/** The class of every RING_KEYED request of ring-inputs.json, by its bytes; a request with no input row is not one a typed call forms. */
const KEYED_CLASS_OF_REQUEST = new Map<string, number>(
  loadRingInputs()
    .rows.filter((input) => input.opcode === 220)
    .map((input) => [input.payload_hex, (input.input['write'] ?? input.input['read'])['class'] as number]),
);
const LIST_OR_COUNT_REQUESTS = new Set(
  loadRingInputs()
    .rows.filter((input) => input.opcode === 218 || input.opcode === 219)
    .map((input) => input.payload_hex),
);

/** An exchange of a list, a count or a keyed request that this package writes and whose answer it decodes. */
function ringExchangeRule(row: CorpusRow): Disposition | undefined {
  const opcode = row.request?.opcode;
  const answer = row.response?.opcode;
  const payload = row.request?.payload_hex ?? '';
  if (row.kind !== 'exchange' || (answer !== 223 && answer !== 162)) return undefined;
  if ((opcode === 218 || opcode === 219) && LIST_OR_COUNT_REQUESTS.has(payload)) return RING_EXCHANGE;
  const klass = KEYED_CLASS_OF_REQUEST.get(payload);
  if (opcode === 220 && klass !== undefined && KEYED_CLASSES_OF_UNIT_3.includes(klass)) return RING_EXCHANGE;
  if (opcode === 224) return { run: 'test/unit/ring-batch.test.ts' };
  return undefined;
}

/** The topology and get-many rows, and the one keyed refusal of a many-element verb, which unit 4 decides on the bytes or on the reply. */
function ringUnit4Rule(row: CorpusRow): Disposition | undefined {
  const opcode = row.request?.opcode;
  if (row.kind === 'refuse' && row.refuse?.direction === 'request') {
    if (opcode === 222) return RING_TOPOLOGY;
    if (opcode === 225) return RING_GET_MANY;
  }
  if (row.kind === 'refuse' && row.refuse?.direction === 'reply' && row.name.startsWith('ring topology reply refused:')) {
    return row.name === 'ring topology reply refused: a widened integer' ? WIDENED_INTEGER : RING_TOPOLOGY;
  }
  if (row.kind === 'exchange') {
    if (opcode === 222) return RING_TOPOLOGY;
    if (opcode === 225) return RING_GET_MANY;
    if (row.name === 'ring store: push many refused, more than 1000 elements') return { run: 'test/unit/ring-verb-arg.test.ts' };
  }
  return undefined;
}

/** The rule for one row. The order matters: the first match wins. */
function ruleFor(row: CorpusRow): Disposition | undefined {
  if (row.group === 'ring') return ringCanonicalRule(row) ?? ringExchangeRule(row) ?? ringUnit4Rule(row) ?? RING_HELD;
  if (row.group === 'frame') return { run: 'test/unit/frame.test.ts' };
  if (row.group === 'decode') return { run: 'test/unit/frame.test.ts (every decode vector\'s frame parses)' };
  if (row.group === 'trust') return { run: 'test/unit/trust.test.ts' };
  if (row.group === 'auth' || row.group === 'session') return { run: 'test/unit/ring-auth-rows.test.ts' };
  return undefined;
}

test('every row of the corpus is run or held by a rule', () => {
  const rows = loadDriverVectors().vectors as unknown as CorpusRow[];
  assert.ok(rows.length >= 300, `expected the whole corpus, read ${rows.length} rows`);
  const unruled = rows.filter((row) => ruleFor(row) === undefined).map((row) => `${row.group}/${row.name}`);
  assert.deepEqual(unruled, [], 'rows with no rule: add the group to ruleFor() as run or held, with the reason');
  const held = rows.filter((row) => 'held' in (ruleFor(row) as Disposition)).length;
  const run = rows.length - held;
  assert.ok(run > 0, 'no row is run: the package replays none of the corpus');
});

test('the ring rows run are the 44 refusals and the 101 exchanges of the codecs, the batch and the routing, and the rest are held for the live units', () => {
  const rows = (loadDriverVectors().vectors as unknown as CorpusRow[]).filter((row) => row.group === 'ring');
  const run = rows.filter((row) => 'run' in (ruleFor(row) as Disposition));
  assert.equal(run.length, 145, `ring rows run: ${run.map((row) => row.name).join('; ')}`);
  const refusals = run.filter((row) => row.kind === 'refuse');
  assert.equal(refusals.length, 44);
  assert.equal(refusals.filter((row) => row.refuse?.direction === 'request').length, 30, 'list, count, keyed, topology and get-many requests');
  assert.equal(refusals.filter((row) => row.refuse?.direction === 'request' && row.request?.opcode === 220).length, 8, 'keyed requests');
  assert.equal(refusals.filter((row) => row.refuse?.direction === 'request' && row.request?.opcode === 222).length, 4, 'topology requests');
  assert.equal(refusals.filter((row) => row.refuse?.direction === 'request' && row.request?.opcode === 225).length, 5, 'get-many requests');
  assert.equal(refusals.filter((row) => row.refuse?.direction === 'reply').length, 14, 'replies: four of a list, count or keyed request and ten of a topology');
  const exchanges = run.filter((row) => row.kind === 'exchange');
  assert.equal(exchanges.length, 101, 'exchanges whose request this driver writes or refuses and whose reply or error it decodes');
  assert.equal(exchanges.filter((row) => row.response?.opcode === 162).length, 35, 'of them answered with an error frame');
  assert.equal(exchanges.filter((row) => row.request?.opcode === 222).length, 5, 'topology');
  assert.equal(exchanges.filter((row) => row.request?.opcode === 225).length, 11, 'get-many');
  assert.equal(exchanges.filter((row) => row.request?.opcode === 224).length, 8, 'batch');
});

test('the auth and session rows are run by the ring login and connection: ten exchanges and one ping', () => {
  const rows = (loadDriverVectors().vectors as unknown as CorpusRow[]).filter((row) => row.group === 'auth' || row.group === 'session');
  assert.equal(rows.length, 11);
  const held = rows.filter((row) => 'held' in (ruleFor(row) as Disposition)).map((row) => row.name);
  assert.deepEqual(held, [], 'every auth and session row is run now that the ring connection logs in');
  assert.ok(existsSync(resolve(process.cwd(), 'test/unit/ring-auth-rows.test.ts')), 'the replay test the rule names exists');
});
