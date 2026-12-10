// SPDX-License-Identifier: Apache-2.0
//
// A user's own queue (fifoStore): push, pop, popN, and a consumer that leases its messages with claim and
// removes them with ack once they are handled. A lifoStore is the same calls and hands out the newest first.
import { readDocument } from 'hoarddb';
import { connectFromEnv } from './connect.mjs';

const client = await connectFromEnv();
try {
  await client.createDatabase('example_queue', { ifNotExists: true });
  await client.createBucket('example_queue', 'User', [
    { name: 'Name', type: 'string' },
    { name: 'Purchases', type: 'fifoStore' },
  ]);
  const ada = client.bucket('example_queue', 'User').entity('ada');
  await ada.upsert({ Name: 'Ada' });

  const purchases = ada.store('Purchases'); // client.bucket(...).field('ada', 'Purchases') is the same handle in one call
  for (const item of ['coffee', 'tea', 'cake']) await purchases.push({ item });
  console.log(readDocument(await purchases.pop()).item); // coffee, the oldest
  const rest = await purchases.popN(5); // up to 5; an empty store gives an empty list
  console.log(rest.map((element) => readDocument(element).item).join(', '));

  // A consumer that must not lose a message: claim leases them without removing them, ack removes them once
  // they are handled, release puts them back, and a lease that runs out puts them back by itself.
  for (const item of ['mug', 'plate', 'bowl']) await purchases.push({ item });
  for (;;) {
    const lease = await purchases.claim(2); // up to 2 messages; the lease has the server's default time
    if (lease.elements.length === 0) break; // nothing left to lease (the lease id is all zeros)
    try {
      await purchases.extend(lease.id, 60_000); // a long job asks for more time: 1000 to 3 600 000 ms
      const held = await purchases.leaseGet(lease.id); // what the lease still holds, e.g. after a lost reply
      for (const element of held.found ? held.elements : lease.elements) console.log('handling', readDocument(element).item);
      await purchases.ack(lease.id); // handled: removed for good
    } catch (error) {
      await purchases.release(lease.id); // not handled: the messages go back for the next claim
      throw error;
    }
  }
} finally {
  client.close();
}
