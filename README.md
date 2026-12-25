<!-- SPDX-License-Identifier: Apache-2.0 -->
# hoarddb (Node.js driver)

The Node.js driver for hoardDB, written in TypeScript. It connects to a hoardDB ring over TLS, checks the server's key before it sends anything, and has one runtime dependency: the BSON codec.

- Version 0.1.0, pre-release: the API can still change.
- Needs Node 24.7 or later. Works from ES modules and from CommonJS.
- `RingClient` is the entry point.
- Licensed under Apache-2.0. See `LICENSE`.

## Install

```bash
npm install hoarddb
```

## Quickstart (ring cluster)

Check that you have Node 24.7 or later with `node --version`.

1. Make a project and install the package:

```bash
mkdir hello && cd hello && npm init -y
npm install hoarddb
```

2. Build `hoarddb-server` from [github.com/hoarddb/hoarddb-server](https://github.com/hoarddb/hoarddb-server) and start it with a password:

```bash
HOARDDB_ROOT_PASSWORD='choose-a-long-password' hoarddb-server
```

It logs its key fingerprint on one line.

3. In a second terminal, set the password and the fingerprint. Copy the fingerprint whole, from `SHA256:` to the last character:

```bash
export HOARDDB_ROOT_PASSWORD='choose-a-long-password'
export HOARDDB_FINGERPRINT='SHA256:8c63...2796'
```

4. Save this as `first.mjs`:

```js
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
```

5. Run it:

```bash
node first.mjs
```

It prints `Ada bought coffee`. You can run it again: `createDatabase` with `ifNotExists`, the same `createBucket` and `upsert` are all safe to repeat.

A bucket declares fields, and a field can be a store. `Purchases` is a queue (`fifoStore`) that every `User` document carries for itself, so Ada's queue and Bob's queue are separate. `ada.store('Purchases')` is a handle on Ada's queue; it sends nothing until you call a method on it.

### The calls

An entity handle (`bucket.entity(id)`) and a store handle (`entity.store(field)`) call the bucket method of the same name with the id and the field filled in. Use whichever reads better.

| Group | On the client | On a bucket | On an entity | On a store |
|---|---|---|---|---|
| Connect | `RingClient.dial`, `RingClient.connect`, `close` | | | |
| Databases and buckets | `createDatabase`, `createDatabaseWithStorage`, `createDatabaseBuffered`, `createBucket`, `createBucketExpiring`, `alterBucket`, `dropBucket`, `dropBucketExpecting`, `describeBucket`, `topology` | `info` | | |
| Administration | `showBuckets`, `showDatabases`, `describeDatabase`, `describeNode`, `alterDatabase`, `alterDatabaseDurable`, `syncDatabase`, `join`, `joinWithKey`, `promote`, `leave`, `removeNode`, `replaceNode`, `replaceNodeWithKey`, `finalize`, `seedingStatus`, `seedingRetry`, `seedingForget`, `upgradeStatus`, `caughtUp` | | | |
| Accounts | `createUser`, `alterUser`, `dropUser`, `grantRole`, `revokeRole`, `showUsers`, `describeUser`, `passwordMinLength` | | | |
| Documents | `getMany` | `get`, `getFields`, `getExpanded`, `insert`, `upsert`, `update`, `delete`, `getMany` | `get`, `getFields`, `getExpanded`, `insert`, `upsert`, `update`, `delete` | |
| Queues and stacks (fifoStore, lifoStore) | | `push`, `pushMany`, `pop`, `popN`, `claim`, `ack`, `release`, `extend`, `leaseGet` | | `push`, `pushMany`, `pop`, `popN`, `claim`, `ack`, `release`, `extend`, `leaseGet` |
| Keyed stores (hashStore, btreeStore) | | `put`, `putMany`, `inc`, `incAfter`, `take` | | `put`, `putMany`, `inc`, `incAfter`, `take` |
| Heaps (heapStore) | | `pushHeap`, `pushHeapMany` | | `pushHeap`, `pushHeapMany` |
| Reads of a store | | `peekKeyed`, `storeGet`, `storeList`, `storeListExpanded`, `storeCount` | | `peekKeyed`, `get`, `list`, `listExpanded`, `count` |
| Aggregates | | `describeStore`, `sum`, `sumBy`, `countBy` | | `describe`, `sum`, `sumBy`, `countBy` |
| Many at once | `newBatch`, then `len` and `send` on the batch | `in` | | |
| Handles | `bucket` | `entity`, `field` | `store` | |
| Retries | `nextRequestId` | | | |

Every call takes a last argument of options:

- `timeoutMs`: the call's deadline.
- `signal`: an `AbortSignal` to cancel it.
- `requestId`: retry a write under the id it had.

`get`, `getFields`, `getExpanded`, `pop`, `take`, `storeGet` and `getMany` return BSON bytes. Turn them into an object with `readDocument(bytes)`.

A store read returns a page: `elements`, the `keys` and heap `priorities` beside them, `more`, and the `cursor` for the next page.

### Leases

Lease a message instead of popping it when you must not lose it:

- `claim(count)` hands out up to `count` messages without removing them and returns `{ id, elements, result }`.
- `ack(id)` removes them once they are handled.
- `release(id)` puts them back.
- `extend(id, ms)` asks for more time, from 1000 to 3 600 000 ms.
- `leaseGet(id)` reads what a lease still holds, for a client that lost the answer to its claim.

A lease that ran out or was never issued is an answer, not an error. `release` and `extend` answer `live: false`, and `leaseGet` answers `found: false`. An `ack` always answers `live: false`, so read its `result`. A store with nothing to lease answers the all-zero id and no elements. See `examples/ring/queue.mjs`.

### Batches

`client.newBatch()` makes an empty batch. `bucket.in(batch)` is a `RingBatchBucket`: its writes queue instead of returning an answer. `batch.send()` sends them and returns one answer per operation, in the order queued. `batch.len()` says how many are queued.

- A batch is not a transaction. Each operation is applied or refused on its own; a refused one is `answers[n].error` and the rest are still answered.
- A frame carries at most 255 operations. A larger batch goes as several frames, one per owner node when the client knows the cluster layout.
- A queued write answers `void`. A queued `pop` or `take` returns its element in that operation's `answer.elements`.

See `examples/ring/batch.mjs`.

### Administration

The administration calls match the Go driver's, method for method. See `examples/ring/cluster.mjs`.

- `dropBucket(database, name, confirm)` refuses before sending anything unless `confirm` is the bucket name again. `dropBucketExpecting` also names the bucket id, so a retry never drops a bucket that was dropped and created again under the same name.
- `caughtUp(node.catchUp)` answers whether a node has nothing left to catch up. `describeNode().catchUp` is `undefined` when the server did not say, and `undefined` never counts as caught up.
- `createUser` and `alterUser` derive the password into an Argon2id credential in the driver; the password is never sent. So the server cannot check its length: compare a new password with `passwordMinLength()` first (0 when the server reported no minimum).
- `join(id, addr, witness)` registers a node, `promote(id)` makes a member a voter, `leave(id)` starts an orderly departure, `removeNode` and `replaceNode` act on a member that is down, and `finalize(to)` moves the cluster version once every member can run it. The driver sends these once and never repeats them.

Most admin commands take no `requestId`. If an answer to one is lost, read the cluster's state back before you run it again. The keyed writes and the five user changes do take a `requestId`.

### Retries

The driver resends a call by itself when that is safe, always under the same request id:

- A call refused with `NO_QUORUM`, `LEASE_LAPSED`, `DECL_UNAVAILABLE` or `STOPPING`, after a wait of 100 ms that doubles up to 5 s, with jitter.
- A call that was never sent.
- A read whose connection ended.
- A write whose connection ended after it was sent: it is resent once, at once, to the same node. The owner remembers the ids it applied, so the write is applied at most once. If that resend is lost too, the call throws `UnknownOutcomeError`, which names the request id to retry with.

Pass `noResend: true` to `dial` to send every frame once. `examples/ring/cluster.mjs` retries under a kept id.

### Examples

`examples/ring/` in the repository holds one runnable example per group of calls: `quickstart.mjs` (the program above), `documents.mjs`, `queue.mjs`, `keyed-stores.mjs`, `batch.mjs` and `cluster.mjs`. They share the connection in `connect.mjs`. The examples are not in the tarball.

Each one needs a running server. In the clone, install the dependencies and build the driver first, since the examples import the built package:

```bash
npm install
npm run build
```

Then run one from the root of the clone, after the two `export` lines of the quickstart:

```bash
node examples/ring/documents.mjs
```

## Trusting a server

The driver never talks to a server whose key it has not been told to trust, and sends nothing, your password included, before the key is checked. `RingClient.dial` checks these in order:

1. **A pinned fingerprint.** `fingerprint: 'SHA256:...'`, or a list of them for a cluster. Every node that answers must match one.
2. **The known-servers file.** With no fingerprint, `dial` reads `~/.hoarddb/known_servers`, where the `hoarddb` command-line tool records the keys you trust. Pass `knownServersPath: false` to skip it.
3. **No check, with a reason.** `insecure: { reason: 'throwaway test rig' }` accepts any key and prints the reason as a warning on every dial. Use it only for a server on your own machine.

```js
import { RingClient } from 'hoarddb';

const pinned = await RingClient.dial({
  address: 'db.example.com:7433',
  password: process.env.HOARDDB_ROOT_PASSWORD,
  fingerprint: 'SHA256:79bb6170...',
});
pinned.close();

// Local development only: no key is checked, and the reason is printed on every dial.
const local = await RingClient.dial({
  address: 'localhost:7433',
  password: process.env.HOARDDB_ROOT_PASSWORD,
  insecure: { reason: 'throwaway test rig' },
});
local.close();
```

Pin the fingerprint wherever you can: accepting a key nobody compared trusts whatever answers first. A key that changes after it was recorded always fails with `TLS_KEY_CHANGED`; the driver never asks.

`RingClient.connect` takes a trust policy of your own, for a program that keeps its own record of keys or asks a person. `acceptFirstSight` is a policy that accepts and records the first key a host shows, with a warning.

## Errors

Every refusal is a `HoardDBError` with:

- `code`: the refusal's stable name, the same in every driver (`NOT_FOUND`, `DOCUMENT_EXISTS`, `SCHEMA_NOT_CURRENT` and so on).
- `message`: the server's own text.
- `operation`, `target`, `requestId` and `retryable`.
- `writeOutcome`: `applied`, `not_applied` or `unknown`.
- `copiesConfirmed`, `replicationFactor` and `hint`, where they apply.

The driver handles `NOT_OWNER` and `STALE_EPOCH` itself: the document moved, so it resends the call to the node that holds it now. A refusal that reaches you is one the driver could not settle.

Check `err.code`, not `instanceof`. A program that loads both the ES module and the CommonJS build has two copies of every class, but the code string is the same in both.

```js
import { RingClient, isHoardDBError, readDocument } from 'hoarddb';

const client = await RingClient.dial({ password: process.env.HOARDDB_ROOT_PASSWORD });
try {
  const bytes = await client.bucket('app', 'User').get('ada');
  console.log(readDocument(bytes).Name);
} catch (err) {
  if (isHoardDBError(err) && err.code === 'NOT_FOUND') console.log('no such user');
  else throw err;
}
client.close();
```

## BSON values

| In JavaScript | On the wire |
|---|---|
| `string`, `boolean`, `null` | the same |
| `number` | int32 if whole and it fits, int64 if whole and larger (up to 2^53), else double |
| `bigint` | int32 if it fits, else int64 |
| `Date` | datetime (ms) |
| `Uint8Array`, `Buffer` | binary |
| arrays, plain objects | arrays, documents |
| no JavaScript form | `Opaque` (see below) |

- A value with no JavaScript form (an object id, a timestamp, a decimal, binary with a subtype) is read as an `Opaque` and written back exactly as it was read.
- A 64-bit integer is read by `readDocument` as a `number` when it fits exactly (up to 2^53) and as a `bigint` otherwise. There is no option to change this, so code that needs one type converts with `BigInt(value)`.
- A whole `number` past 2^53 is refused before anything is sent, because it is no longer exact: pass a `bigint`.
- A `Map`, a class instance or a function is refused before anything is sent.

**What a read followed by a write changes.** Every other value is written back as it was read:

- A stored symbol is read as a string and written back as a string.
- A regex keeps its pattern and options, but the options are stored sorted: a regex stored with options `"xi"` is written back with `"ix"`. It is the same regex.
- A stored double with a whole value (`3.0`) is read as the number 3 and written back as an int32.

**What a read refuses.** A datetime outside the range of a `Date` (±8.64e15 ms from the epoch), a BSON `undefined` and a dbPointer are refused when read, rather than returned as an `Invalid Date`, a missing field or another type. The error names the document and the field and says how to repair it. An ordinary embedded document with `$ref` and `$id` is data, not a dbPointer, and reads as a plain object.

**Limits.** A key that holds NUL, or a value nested more than 100 levels deep, is refused with `InvalidArgumentError` before anything is sent. An answer nested more than 100 levels deep is refused as undecodable.

## Things worth knowing

- **Handles are free to make.** `client.bucket(database, name)`, `bucket.entity(id)` and `entity.store(field)` hold a reference and a few strings: no socket, timer or cache entry.
- **Connections open as needed.** The client keeps up to `poolSize` connections to each member (default 8). It redials a member it cannot reach every `redialEveryMs` (default 5000) and asks for the cluster layout every `pollEveryMs` (default 120 000).
- **Changes before 1.0 are made directly** and recorded in `CHANGELOG.md`.

## Testing

```bash
npm run check
```

`npm run check` type-checks, lints, runs the package compliance checks and runs the unit tests. It needs no server and no network: the unit tests answer as a ring node from a fake. One test compares the driver's encoding with the Go codec command `ringvec`; it builds it with the Go toolchain on `PATH`, or uses the binary named by `HOARDDB_RINGVEC`.

```bash
npm run pack:check
```

`npm run pack:check` builds the tarball and checks that it installs from ES modules and CommonJS, and that the quickstart above runs from the installed package.

`npm run test:live` calls every public method once against a real three-node ring. Without these variables it skips and says why:

```bash
HOARDDB_LIVE_ADDRS=localhost:18533,localhost:18543,localhost:18553 \
HOARDDB_ROOT_PASSWORD='the ring password' \
HOARDDB_LIVE_KNOWN_SERVERS=~/.hoarddb/known_servers \
npm run test:live
```

- `HOARDDB_LIVE_KNOWN_SERVERS` is a known-servers file with one line per node address. Use it when each node has its own key.
- `HOARDDB_LIVE_FINGERPRINTS` pins one key instead, for a ring whose nodes share a key.
- `HOARDDB_LIVE_INSECURE=1` turns the check off, for a throwaway ring on a test machine.

## Contributing

Pull requests to the code are welcome. `testdata/` holds the shared test vectors every hoardDB driver is tested against; it is not edited here. If a vector looks wrong, open an issue that says what you read and what you saw.

## Licence

Apache-2.0. See `LICENSE`.
