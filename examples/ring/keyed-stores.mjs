// SPDX-License-Identifier: Apache-2.0
//
// The stores that hold elements by key: a hashStore or btreeStore (put, putMany, inc, incAfter, take) and a
// heapStore (pushHeap, pushHeapMany, which hand out the highest priority first), with the reads of a store
// page and its maintained aggregates. An element needs the paths its field's aggregates name: here every element
// carries a number `sold` and a `category`, or the write is refused with AGGREGATE_FIELD.
import { readDocument } from 'hoarddb';
import { connectFromEnv } from './connect.mjs';

const client = await connectFromEnv();
try {
  await client.createDatabase('example_keyed', { ifNotExists: true });
  await client.createBucket('example_keyed', 'Shop', [
    { name: 'Name', type: 'string' },
    {
      name: 'Totals',
      type: 'hashStore',
      aggregates: [{ kind: 'sum', field: 'sold' }, { kind: 'sum by', field: 'sold', by: 'category' }, { kind: 'count by', by: 'category' }],
    },
    { name: 'Jobs', type: 'heapStore' },
  ]);
  const shops = client.bucket('example_keyed', 'Shop');
  const shop = shops.entity('oslo');
  await shop.upsert({ Name: 'Oslo' });

  const totals = shop.store('Totals');
  await totals.put('coffee', { sold: 0, category: 'drink' });
  await totals.inc('coffee', { sold: 3 }); // one write at the owner: two callers never lose an add
  const after = await totals.incAfter('coffee', { sold: 2 });
  console.log(readDocument(after.element).sold); // 5
  console.log(readDocument(await totals.take('coffee')).sold); // removes it

  await shop.store('Jobs').pushHeap('restock', 10, { task: 'order beans' });

  // The many-element forms write a whole list or none of it.
  await totals.putMany([
    { key: 'tea', element: { sold: 0, category: 'drink' } },
    { key: 'cake', element: { sold: 1, category: 'food' } },
  ]);
  await shop.store('Jobs').pushHeapMany([{ entryId: 'clean', priority: 3, element: { task: 'wipe the counter' } }]);

  // Reads: a page with its keys, one element by key, how many there are, and the maintained aggregates.
  const page = await totals.list({ limit: 10 });
  console.log(page.keys.join(', '), page.more);
  console.log(readDocument(await totals.get('tea')).sold);
  console.log(await totals.count());
  console.log(readDocument(await totals.describe()));
  const expandedPage = await totals.listExpanded({ limit: 10 });
  console.log(expandedPage.servedFrom ?? 'not expanded');
  const byCategory = await totals.countBy('category');
  const sums = await totals.sumBy('sold', 'category', { limit: 100 });
  console.log(await totals.sum('sold')); // the maintained sum, 0 for an empty store
  console.log(readDocument(byCategory.document), readDocument(sums.document));

  // The same reads on the bucket, which names the document and the field.
  console.log(readDocument(await shops.storeGet('oslo', 'Totals', 'tea')).sold);
  console.log((await shops.storeList('oslo', 'Totals', { limit: 10 })).keys);
  console.log((await shops.storeListExpanded('oslo', 'Totals', { limit: 10 })).expanded?.length ?? 0);
  console.log(await shops.storeCount('oslo', 'Totals'));
  console.log(await shops.sum('oslo', 'Totals', 'sold'));
  console.log(readDocument(await shops.describeStore('oslo', 'Totals')));

  // A peek reads what a pop would take, without removing it.
  const peeked = await shop.store('Jobs').peekKeyed(2);
  console.log(peeked.keys, peeked.priorities);
} finally {
  client.close();
}
