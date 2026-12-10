// SPDX-License-Identifier: Apache-2.0
//
// The five-minute path: connect, create a bucket with a store field, insert, read, and use the store.
// The README quickstart is this file.
import { RingClient, readDocument } from 'hoarddb';

const client = await RingClient.dial({
  address: process.env.HOARDDB_ADDR ?? 'localhost:7433',
  user: 'admin',
  password: process.env.HOARDDB_ROOT_PASSWORD,
  fingerprint: process.env.HOARDDB_FINGERPRINT,
});
try {
  await client.createDatabase('app', { ifNotExists: true });
  await client.createBucket('app', 'User', [
    { name: 'Name', type: 'string' },
    { name: 'Purchases', type: 'fifoStore' }, // each user's own queue
  ]);

  const ada = client.bucket('app', 'User').entity('ada');
  await ada.upsert({ Name: 'Ada' });
  const purchases = ada.store('Purchases');
  await purchases.push({ item: 'coffee' });

  const profile = readDocument(await ada.get());
  const bought = readDocument(await purchases.pop());
  console.log(`${profile.Name} bought ${bought.item}`);
} finally {
  client.close();
}
