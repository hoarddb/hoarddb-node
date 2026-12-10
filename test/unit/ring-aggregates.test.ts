// SPDX-License-Identifier: Apache-2.0
//
// The maintained aggregates of a store field: sum, sumBy, countBy and describeStore. Each sends the aggregate
// read of its corpus row, and a reply with no aggregate document is refused naming the field. The Go
// driver's aggregate.go is the reference.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidArgumentError, ProtocolError } from '../../src/errors.js';
import { bytesToHex, hexToBytes, loadDriverVectors } from '../helpers/vectors.js';
import { loadRingInputs } from '../helpers/ring-vectors.js';
import { document, element, stringElement } from '../helpers/raw-bson.js';
import { answering, describing, useDocScenes, type FieldSpec } from '../helpers/ring-doc-scene.js';
import { RING_REPLY } from '../helpers/ring-server.js';

const scene = useDocScenes();
const inputs = loadRingInputs();

function rowBody(name: string): string {
  const row = inputs.rows.find((candidate) => candidate.row === name);
  assert.ok(row !== undefined, `the vector row "${name}" exists`);
  return row.payload_hex.slice(40);
}

const refusedWith = (pattern: RegExp) => (error: unknown): boolean => error instanceof InvalidArgumentError && pattern.test(error.message);

const TOTALS: FieldSpec[] = [{ id: 1, name: '_id_', type: 'any' }, { id: 2, name: 'Name', type: 'string' }, { id: 3, name: 'Totals', type: 'hashStore' }];
const TOTALS_BUCKET = '1f4a2c9b7de30016';
const sumDocument = document(element(0x12, 'sum', Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 0)));
const valuesDocument = document(elementsOfValues());

/** The eight bytes of a little-endian int64. */
function int64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, value, true);
  return out;
}

/** The eight bytes of a little-endian double. */
function double(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value, true);
  return out;
}

/** `{values: [{by: "EUR"}]}`, the shape a sum by answers. */
function elementsOfValues(): Uint8Array {
  return element(0x04, 'values', document(stringElement('by', 'EUR')));
}

test('sum sends the frame of the row "sum" and reads the number of its frozen reply', async () => {
  const row = loadDriverVectors().vectors.find((candidate) => candidate['name'] === 'ring store: sum');
  assert.ok(row !== undefined, 'the vector row "ring store: sum" exists');
  const reply = hexToBytes((row['response'] as { payload_hex: string }).payload_hex);
  const { bucket, bodies } = await scene({
    fields: TOTALS,
    bucketId: TOTALS_BUCKET,
    keyed: [(frame, on) => on.reply(RING_REPLY, frame.requestId, reply)],
  });
  assert.equal(Number(await bucket.sum('p1', 'Totals', 'Amount')), 175, 'the frozen reply sums to 175');
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: sum'));
});

test('a sum after a double was added answers that double, and a whole sum too large for a number answers a bigint', async () => {
  const asDouble = document(element(0x01, 'sum', double(2.5)));
  const tooWide = document(element(0x12, 'sum', int64(9223372036854775807n)));
  const { bucket } = await scene({ fields: TOTALS, bucketId: TOTALS_BUCKET, keyed: [answering({ aggregate: asDouble }), answering({ aggregate: tooWide })] });
  assert.equal(await bucket.sum('p1', 'Totals', 'Amount'), 2.5);
  assert.equal(await bucket.sum('p1', 'Totals', 'Amount'), 9223372036854775807n);
});

test('a sum answer with no number is refused naming the field', async () => {
  const noSum = document(stringElement('note', 'none'));
  const { bucket } = await scene({ fields: TOTALS, bucketId: TOTALS_BUCKET, keyed: [answering({ aggregate: noSum })] });
  await assert.rejects(bucket.sum('p1', 'Totals', 'Amount'), (error: unknown) => error instanceof ProtocolError && /sum/.test(error.message) && /Totals/.test(error.message));
});

test('sumBy sends the frame of the row "sum by"', async () => {
  const { bucket, bodies } = await scene({ fields: TOTALS, bucketId: TOTALS_BUCKET, keyed: [answering({ aggregate: valuesDocument })] });
  await bucket.sumBy('p1', 'Totals', 'Amount', 'Currency', { limit: 100 });
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: sum by'));
});

test('countBy sends the frame of the row "count by"', async () => {
  const { bucket, bodies } = await scene({ fields: TOTALS, bucketId: TOTALS_BUCKET, keyed: [answering({ aggregate: valuesDocument })] });
  await bucket.countBy('p1', 'Totals', 'Category');
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: count by'));
});

test('describeStore sends the frame of the row "describe aggregates"', async () => {
  const { bucket, bodies } = await scene({ fields: TOTALS, bucketId: TOTALS_BUCKET, keyed: [answering({ aggregate: sumDocument })] });
  const described = await bucket.describeStore('p1', 'Totals');
  assert.equal(bytesToHex(bodies()[0] as Uint8Array), rowBody('ring store: describe aggregates'));
  assert.deepEqual(Array.from(described), Array.from(sumDocument));
});

test('a by page carries its document, the cursor and whether more values follow', async () => {
  const cursor = Uint8Array.of(1, 2);
  const { bucket } = await scene({ fields: TOTALS, bucketId: TOTALS_BUCKET, keyed: [answering({ aggregate: valuesDocument, more: true, cursor })] });
  const page = await bucket.countBy('p1', 'Totals', 'Category');
  assert.deepEqual(Array.from(page.document), Array.from(valuesDocument));
  assert.equal(page.more, true);
  assert.deepEqual(page.cursor, cursor);
});

test('the store handle sends the same frames as the bucket', async () => {
  const { bucket, bodies } = await scene({
    fields: TOTALS,
    bucketId: TOTALS_BUCKET,
    keyed: [answering({ aggregate: sumDocument }), answering({ aggregate: valuesDocument }), answering({ aggregate: valuesDocument }), answering({ aggregate: sumDocument })],
  });
  const totals = bucket.field('p1', 'Totals');
  await totals.sum('Amount');
  await totals.sumBy('Amount', 'Currency', { limit: 100 });
  await totals.countBy('Category');
  await totals.describe();
  const bodies_ = bodies();
  assert.equal(bytesToHex(bodies_[0] as Uint8Array), rowBody('ring store: sum'));
  assert.equal(bytesToHex(bodies_[1] as Uint8Array), rowBody('ring store: sum by'));
  assert.equal(bytesToHex(bodies_[2] as Uint8Array), rowBody('ring store: count by'));
  assert.equal(bytesToHex(bodies_[3] as Uint8Array), rowBody('ring store: describe aggregates'));
});

test('an aggregate page is a limit of 0 (the default 100) to 10000', async () => {
  const { bucket, keyed } = await scene({ fields: TOTALS, bucketId: TOTALS_BUCKET });
  await assert.rejects(bucket.countBy('p1', 'Totals', 'Category', { limit: -1 }), refusedWith(/limit/));
  await assert.rejects(bucket.countBy('p1', 'Totals', 'Category', { limit: 10_001 }), refusedWith(/10000/));
  await assert.rejects(bucket.countBy('p1', 'Totals', 'Category', { limit: 1.5 }), refusedWith(/ask for limit|0 \(the default 100\) to 10000/));
  assert.equal(keyed().length, 0);
});

test('an aggregate read of a field the bucket does not declare is refused naming the stores the bucket has', async () => {
  const { bucket, describes } = await scene({ fields: TOTALS, bucketId: TOTALS_BUCKET, admin: [describing(TOTALS, TOTALS_BUCKET)] });
  await assert.rejects(bucket.countBy('p1', 'Ghost', 'Category'), (error: unknown) => error instanceof Error && /Ghost/.test(error.message) && /Totals/.test(error.message));
  assert.equal(describes(), 2);
});

test('a reply with no aggregate document is refused naming the field', async () => {
  const { bucket } = await scene({ fields: TOTALS, bucketId: TOTALS_BUCKET, keyed: [answering({})] });
  await assert.rejects(bucket.countBy('p1', 'Totals', 'Category'), (error: unknown) => error instanceof Error && /without a document|without an aggregate/.test(error.message));
});
