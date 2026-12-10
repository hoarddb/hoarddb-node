// SPDX-License-Identifier: Apache-2.0
//
// A batch: write operations on any buckets, queued on handles made with in(batch) and sent in one call.
// A frame carries at most 255 operations, so a larger batch is cut into frames of 255 and sent together,
// one frame per owner when the client holds a view of the cluster. Each answer comes back in queue order.
import { readDocument } from 'hoarddb';
import { connectFromEnv } from './connect.mjs';

const client = await connectFromEnv();
try {
  await client.createDatabase('example_batch', { ifNotExists: true });
  await client.createBucket('example_batch', 'Order', [
    { name: 'Total', type: 'int' },
    { name: 'Lines', type: 'fifoStore' },
  ]);
  const orders = client.bucket('example_batch', 'Order');

  const batch = client.newBatch();
  const queued = orders.in(batch); // a RingBatchBucket: its writes queue and answer nothing; the real answers come from send()
  await queued.upsert('o-1', { Total: 12 });
  await queued.push('o-1', 'Lines', { sku: 'coffee', qty: 1 });
  await queued.pushMany('o-1', 'Lines', [{ sku: 'tea', qty: 2 }, { sku: 'cake', qty: 1 }]);
  console.log(batch.len()); // 3

  const result = await batch.send({ writeDeadlineMs: 2000 });
  console.log(result.outcome); // ok
  for (const answer of result.answers) if (answer.error !== undefined) console.log(answer.error.message);

  console.log(readDocument(await orders.get('o-1')).Total); // 12
} finally {
  client.close();
}
