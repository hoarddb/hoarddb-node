// SPDX-License-Identifier: Apache-2.0
//
// Entity and store handles (unit 13): an entity or store call sends the same frame as the flat bucket call,
// and returns the same answer or the same error. The table below is the whole list of methods; a method added
// to the bucket without a handle, or a handle without a bucket call, fails the last two tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { RingBucket } from '../../src/ring/bucket.js';
import { RingEntity, RingStore } from '../../src/ring/entity.js';
import { NotFoundError } from '../../src/errors.js';
import { RingError } from '../../src/ring/errors.js';
import { document, element as bsonElement, stringElement } from '../helpers/raw-bson.js';
import { answering, refusing, useDocScenes } from '../helpers/ring-doc-scene.js';
import { bytesToHex } from '../helpers/vectors.js';

const scene = useDocScenes();

/** One method: how the flat call and the handle call make it, with the same arguments. */
const element = { Item: 'book', Qty: 1 };
const LEASE = new Uint8Array(16).fill(0x5c);
const METHODS: { name: string; flat: (b: RingBucket) => Promise<unknown>; handle: (b: RingBucket) => Promise<unknown>; answer?: Record<string, unknown> }[] = [
  { name: 'entity.insert', flat: (b) => b.insert('ada', { Name: 'Ada', Age: 36 }), handle: (b) => b.entity('ada').insert({ Name: 'Ada', Age: 36 }) },
  { name: 'entity.upsert', flat: (b) => b.upsert('ada', { Name: 'Ada' }), handle: (b) => b.entity('ada').upsert({ Name: 'Ada' }) },
  { name: 'entity.update', flat: (b) => b.update('ada', { inc: { Age: 1 } }), handle: (b) => b.entity('ada').update({ inc: { Age: 1 } }) },
  { name: 'entity.delete', flat: (b) => b.delete('ada', { if: { Name: 'Ada' } }), handle: (b) => b.entity('ada').delete({ if: { Name: 'Ada' } }) },
  { name: 'entity.get', flat: (b) => b.get('ada'), handle: (b) => b.entity('ada').get(), answer: { found: true, elements: [document(stringElement('Name', 'Ada'))] } },
  { name: 'entity.getFields', flat: (b) => b.getFields('ada', ['Name']), handle: (b) => b.entity('ada').getFields(['Name']), answer: { found: true, elements: [document(stringElement('Name', 'Ada'))] } },
  { name: 'entity.getExpanded', flat: (b) => b.getExpanded('ada', { fields: ['Name'] }), handle: (b) => b.entity('ada').getExpanded({ fields: ['Name'] }), answer: { found: true, elements: [document(stringElement('Name', 'Ada'))], expanded: [document(stringElement('Name', 'Ada'))] } },
  { name: 'store.push', flat: (b) => b.push('ada', 'Purchases', element), handle: (b) => b.entity('ada').store('Purchases').push(element) },
  { name: 'store.pushHeap', flat: (b) => b.pushHeap('ada', 'Jobs', 'job-1', 7, { Task: 'send' }), handle: (b) => b.field('ada', 'Jobs').pushHeap('job-1', 7, { Task: 'send' }) },
  { name: 'store.pushMany', flat: (b) => b.pushMany('ada', 'Purchases', [element]), handle: (b) => b.entity('ada').store('Purchases').pushMany([element]) },
  { name: 'store.pushHeapMany', flat: (b) => b.pushHeapMany('ada', 'Jobs', [{ entryId: 'job-1', priority: 7, element }]), handle: (b) => b.field('ada', 'Jobs').pushHeapMany([{ entryId: 'job-1', priority: 7, element }]) },
  { name: 'store.putMany', flat: (b) => b.putMany('ada', 'Friends', [{ key: 'grace', element }]), handle: (b) => b.field('ada', 'Friends').putMany([{ key: 'grace', element }]) },
  { name: 'store.put', flat: (b) => b.put('ada', 'Friends', 'grace', { Name: 'Grace' }), handle: (b) => b.field('ada', 'Friends').put('grace', { Name: 'Grace' }) },
  { name: 'store.inc', flat: (b) => b.inc('ada', 'Friends', 'grace', { Hits: 2 }), handle: (b) => b.field('ada', 'Friends').inc('grace', { Hits: 2 }) },
  { name: 'store.incAfter', flat: (b) => b.incAfter('ada', 'Friends', 'grace', { Hits: 2 }), handle: (b) => b.field('ada', 'Friends').incAfter('grace', { Hits: 2 }), answer: { write_outcome: 'applied', elements: [document(stringElement('Name', 'Grace'))] } },
  { name: 'store.pop', flat: (b) => b.pop('ada', 'Purchases'), handle: (b) => b.entity('ada').store('Purchases').pop(), answer: { write_outcome: 'applied', found: true, elements: [document(stringElement('Item', 'book'))] } },
  { name: 'store.popN', flat: (b) => b.popN('ada', 'Purchases', 3), handle: (b) => b.field('ada', 'Purchases').popN(3), answer: { write_outcome: 'applied', elements: [document(stringElement('Item', 'book'))] } },
  { name: 'store.take', flat: (b) => b.take('ada', 'Friends', 'grace'), handle: (b) => b.field('ada', 'Friends').take('grace'), answer: { write_outcome: 'applied', found: true, elements: [document(stringElement('Name', 'Grace'))] } },
  { name: 'store.claim', flat: (b) => b.claim('ada', 'Purchases', 2), handle: (b) => b.entity('ada').store('Purchases').claim(2), answer: { write_outcome: 'applied', elements: [document(stringElement('Item', 'book'))], lease: LEASE } },
  { name: 'store.ack', flat: (b) => b.ack('ada', 'Purchases', LEASE), handle: (b) => b.field('ada', 'Purchases').ack(LEASE) },
  { name: 'store.release', flat: (b) => b.release('ada', 'Purchases', LEASE), handle: (b) => b.field('ada', 'Purchases').release(LEASE), answer: { write_outcome: 'applied', found: true } },
  { name: 'store.extend', flat: (b) => b.extend('ada', 'Purchases', LEASE, 30000), handle: (b) => b.field('ada', 'Purchases').extend(LEASE, 30000), answer: { write_outcome: 'applied', found: true } },
  { name: 'store.leaseGet', flat: (b) => b.leaseGet('ada', 'Purchases', LEASE), handle: (b) => b.field('ada', 'Purchases').leaseGet(LEASE), answer: { found: true, elements: [document(stringElement('Item', 'book'))], lease: LEASE } },
  { name: 'store.peekKeyed', flat: (b) => b.peekKeyed('ada', 'Jobs', 2), handle: (b) => b.field('ada', 'Jobs').peekKeyed(2), answer: { elements: [document(stringElement('Item', 'book'))], keys: ['job-1'], priorities: [7] } },
  { name: 'store.get', flat: (b) => b.storeGet('ada', 'Friends', 'grace'), handle: (b) => b.field('ada', 'Friends').get('grace'), answer: { found: true, elements: [document(stringElement('Name', 'Grace'))] } },
  { name: 'store.list', flat: (b) => b.storeList('ada', 'Friends', { limit: 2 }), handle: (b) => b.field('ada', 'Friends').list({ limit: 2 }), answer: { elements: [document(stringElement('Name', 'Grace'))], keys: ['grace'] } },
  { name: 'store.listExpanded', flat: (b) => b.storeListExpanded('ada', 'Friends', { limit: 2 }), handle: (b) => b.field('ada', 'Friends').listExpanded({ limit: 2 }), answer: { elements: [document(stringElement('Name', 'Grace'))], keys: ['grace'] } },
  { name: 'store.count', flat: (b) => b.storeCount('ada', 'Purchases'), handle: (b) => b.field('ada', 'Purchases').count(), answer: { count: 2 } },
  { name: 'store.describe', flat: (b) => b.describeStore('ada', 'Friends'), handle: (b) => b.field('ada', 'Friends').describe(), answer: { aggregate: document(bsonElement(0x0a, 'describe', new Uint8Array(0))) } },
  { name: 'store.sum', flat: (b) => b.sum('ada', 'Friends', 'Amount'), handle: (b) => b.field('ada', 'Friends').sum('Amount'), answer: { aggregate: document(bsonElement(0x12, 'sum', Uint8Array.of(7, 0, 0, 0, 0, 0, 0, 0))) } },
  { name: 'store.sumBy', flat: (b) => b.sumBy('ada', 'Friends', 'Amount', 'Currency'), handle: (b) => b.field('ada', 'Friends').sumBy('Amount', 'Currency'), answer: { aggregate: document(bsonElement(0x0a, 'values', new Uint8Array(0))) } },
  { name: 'store.countBy', flat: (b) => b.countBy('ada', 'Friends', 'Category'), handle: (b) => b.field('ada', 'Friends').countBy('Category'), answer: { aggregate: document(bsonElement(0x0a, 'values', new Uint8Array(0))) } },
];

for (const method of METHODS) {
  test(`an entity or store call sends the same frame as the flat call: ${method.name}`, async () => {
    const flat = await scene({ keyed: [answering(method.answer)] });
    const flatAnswer = await method.flat(flat.bucket);
    const handled = await scene({ keyed: [answering(method.answer)] });
    const handledAnswer = await method.handle(handled.bucket);
    const sent = (frames: { opcode: number; payload: Uint8Array }[]): string[] => frames.filter((frame) => frame.opcode === 220).map((frame) => bytesToHex(frame.payload));
    assert.equal(sent(flat.frames).length, 1, 'the flat call sent one keyed frame');
    assert.deepEqual(sent(handled.frames), sent(flat.frames), 'the handle sent the same bytes');
    assert.deepEqual(handledAnswer, flatAnswer, 'and returned the same answer');
  });
}

test('a handle sends nothing until a method is called, and holds no connection of its own', async () => {
  const { bucket, frames } = await scene();
  const entity = bucket.entity('ada');
  const store = entity.store('Purchases');
  const same = bucket.field('ada', 'Purchases');
  assert.ok(entity instanceof RingEntity && store instanceof RingStore && same instanceof RingStore);
  assert.deepEqual([store.id, store.field, same.id, same.field], ['ada', 'Purchases', 'ada', 'Purchases']);
  assert.equal(entity.bucket, bucket);
  assert.equal(frames.length, 0);
});

test('a handle returns the errors of the flat call unchanged', async () => {
  const flat = await scene({ keyed: [refusing('PERMISSION_DENIED', 'no role')] });
  const flatError = await flat.bucket.insert('ada', { Name: 'Ada' }).then(() => undefined, (error: unknown) => error);
  const handled = await scene({ keyed: [refusing('PERMISSION_DENIED', 'no role')] });
  const handledError = await handled.bucket.entity('ada').insert({ Name: 'Ada' }).then(() => undefined, (error: unknown) => error);
  assert.ok(flatError instanceof RingError && handledError instanceof RingError);
  assert.equal((handledError as RingError).code, (flatError as RingError).code);
  assert.equal((handledError as RingError).message, (flatError as RingError).message);

  const empty = await scene({ keyed: [answering({ write_outcome: 'applied', found: false })] });
  await assert.rejects(empty.bucket.field('ada', 'Purchases').pop(), NotFoundError);
});

/** The own methods of a class, without its constructor and the handles that reach another handle. */
const methodsOf = (type: { prototype: object }): string[] => Object.getOwnPropertyNames(type.prototype).filter((name) => name !== 'constructor' && typeof Object.getOwnPropertyDescriptor(type.prototype, name)?.value === 'function');

const DOCUMENT_METHODS = ['delete', 'get', 'getExpanded', 'getFields', 'insert', 'update', 'upsert'];
const BUCKET_STORE_METHODS = [
  'push', 'pushHeap', 'pushMany', 'pushHeapMany', 'put', 'putMany', 'inc', 'incAfter', 'pop', 'popN', 'take', 'claim', 'ack', 'release', 'extend', 'leaseGet',
  'peekKeyed', 'storeGet', 'storeList', 'storeListExpanded', 'storeCount', 'describeStore', 'sum', 'sumBy', 'countBy',
];
/** The store handle's names: five are the bucket call without the word Store. */
const STORE_HANDLE_METHODS = [
  'push', 'pushHeap', 'pushMany', 'pushHeapMany', 'put', 'putMany', 'inc', 'incAfter', 'pop', 'popN', 'take', 'claim', 'ack', 'release', 'extend', 'leaseGet',
  'peekKeyed', 'get', 'list', 'listExpanded', 'count', 'describe', 'sum', 'sumBy', 'countBy',
];

test('every document method of the bucket has an entity method, and every store method a store method, and the handles have no other', () => {
  const bucket = methodsOf(RingBucket);
  const NOT_PER_ID = ['info', 'getMany', 'entity', 'field', 'keyed', 'in'];
  assert.deepEqual(bucket.filter((name) => !NOT_PER_ID.includes(name) && !BUCKET_STORE_METHODS.includes(name)).sort(), DOCUMENT_METHODS);
  assert.ok(bucket.includes('in') && bucket.includes('getMany'), 'the bucket still holds the handles and the get-many');
  assert.deepEqual(methodsOf(RingEntity).filter((name) => name !== 'store').sort(), DOCUMENT_METHODS);
  assert.deepEqual(methodsOf(RingStore).sort(), STORE_HANDLE_METHODS.slice().sort());
  assert.deepEqual(METHODS.map((method) => method.name.split('.')[1]).filter((name, at, all) => all.indexOf(name) === at).sort(), Array.from(new Set([...DOCUMENT_METHODS, ...STORE_HANDLE_METHODS])).sort(), 'the table above lists every one');
});
