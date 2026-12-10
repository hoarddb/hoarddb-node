// SPDX-License-Identifier: Apache-2.0
//
// Documents: insert, upsert, update, get, getMany and delete, on the bucket and on an entity handle. An
// entity handle sends the frame the bucket call sends; it only has the id already filled in.
import { readDocument } from 'hoarddb';
import { connectFromEnv } from './connect.mjs';

const client = await connectFromEnv();
try {
  await client.createDatabase('example_documents', { ifNotExists: true });
  await client.createBucket('example_documents', 'Person', [
    { name: 'Name', type: 'string' },
    { name: 'Age', type: 'int' },
  ]);
  const people = client.bucket('example_documents', 'Person');

  await people.upsert('ada', { Name: 'Ada', Age: 36 }); // creates it, or replaces its scalar fields
  await people.insert('linus', { Name: 'Linus', Age: 55 }); // creates it, and refuses when it is already there
  await people.upsert('grace', { Name: 'Grace', Age: 85 });
  await people.entity('ada').update({ inc: { Age: 1 } }); // the same as people.update('ada', ...)

  const ada = readDocument(await people.get('ada'));
  console.log(ada.Name, ada.Age);

  // Only the fields you name, then the whole document with a field that points at another one.
  console.log(readDocument(await people.getFields('ada', ['Name'])).Name);
  const expanded = await people.getExpanded('ada', { fields: ['Name'], local: true });
  console.log(readDocument(expanded.document).Name, expanded.expanded === undefined ? 'no expansion' : 'expanded');

  for (const result of await people.getMany(['ada', 'grace', 'nobody'])) {
    if ('error' in result) console.log('refused:', result.error.message);
    else console.log(result.found ? readDocument(result.document).Name : 'not there');
  }

  await people.delete('grace', { if: { Name: 'Grace' } }); // only while the guard holds
  console.log((await people.info()).fields.map((field) => field.name).join(', '));
} finally {
  client.close();
}
