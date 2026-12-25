# Changelog

Every user-visible change to the driver is recorded here. Before 1.0, a change is made directly, with no alias.

The driver speaks the ring protocol only, and `RingClient` is the entry point. Some entries below describe
`connect()`, the six typed buckets, the cursor, `consume` and the earlier lease verbs: those belong to the earlier
single-store client, which "Removed" deletes. They are kept as a record and describe no code in this package.

## Unreleased

### Fixed

- The README's BSON table says what the driver writes: a `bigint` or a whole `number` is int32 when it fits and
  int64 when it does not. It no longer describes an `int64: 'bigint'` read option, which never existed.
- `UnknownOutcomeError` is exported by the package. A write whose outcome is unknown throws it and the README
  names it, and `import { UnknownOutcomeError } from 'hoarddb'` gave `undefined`.
- A connection error raised for a socket failure carries the socket's own error as `err.cause` (its `code`,
  `errno`, `syscall` and `address`). It was dropped, and only the code appeared in the message.
- The error for a stored value the driver cannot read back (a datetime out of range, a BSON undefined, a
  dbPointer) advises calls the ring bucket has: `bucket.getFields(key, [...])` to read the other fields, and
  `bucket.update(key, { unset: [...] })` or `{ set: {...} }` to repair the field. It named `bucket.find`, a
  projection and `$unset`, which do not exist. A value inside a document or an array is repaired as the whole
  top-level field.
- A connection whose `hostIndex` has no fingerprint of its own, when several fingerprints are given, is refused with
  an error that says so.
- Reading and writing a document keeps every stored field as an ordinary field of the returned object, whatever the
  field is called.
- `RingClient.dial` takes a list of fingerprints, as the README says: `fingerprint: ['SHA256:...', 'SHA256:...']`
  pins a cluster whose members each have a key of their own, and a member may present any one of them. The
  list was refused with "2 fingerprints were given for 1 hosts", so such a cluster could only be dialled with
  one fingerprint, every other member failed the pin and all traffic went through the dialled node. The
  `HOARDDB_MEMBER_NOT_PINNED` warning now names the option that fixes it. One fingerprint still pins every
  member.
- A write whose connection ended after it was sent says so: the error's `writeOutcome` is `unknown`. This
  covers the admin changes (`createBucket`, `alterBucket`, the drops, user commands), a batch of one frame,
  and a batch sent as several frames, whose `AggregateError` now carries `writeOutcome: 'unknown'` when a
  frame was sent and lost. They threw a connection error with no `writeOutcome`, which reads as safe to send
  again.
- A decimal, object id, uuid, timestamp, regex or binary subtype read with `readDocument()` and passed to a write
  (`insert`, `upsert`, `update`, `push`, `put`) is stored as the type it was read as. It was stored as an embedded
  document `{ bsonType, bytes }`. A field declared with the matching type word takes the value as read.

### Added

- **The admin commands of the Go driver, method for method.** `createDatabaseWithStorage` and `createDatabaseBuffered`
  choose a database's storage and its buffered durability; `createBucketExpiring` declares a document expiry and a
  queue field's element expiry; `alterBucket`, `dropBucket` and `dropBucketExpecting` change and remove a bucket
  (a drop takes the name again as `confirm`, and the `Expecting` form names the id it means); `showBuckets`,
  `showDatabases`, `describeDatabase` and `describeNode` read the cluster, with `caughtUp(node.catchUp)` for the
  node's catch-up state; `alterDatabase`, `alterDatabaseDurable` and `syncDatabase` change a factor and make a
  buffered database's writes durable; `joinWithKey`, `removeNode`, `replaceNode` and `replaceNodeWithKey` change the
  membership; `seedingStatus`, `seedingRetry` and `seedingForget` read and retry slot pulls; `upgradeStatus` reports
  what every member can run; and `createUser`, `alterUser`, `dropUser`, `grantRole`, `revokeRole`, `showUsers` and
  `describeUser` are the user store, with the password derived into an Argon2id credential on this side and never
  sent. The repeat table is the Go driver's: reads, the two creates and `sync_database` are sent again on a refusal
  that passes by itself, every other command is sent once, and an answered UNAVAILABLE that ends an admin change is
  declared an unknown outcome. `examples/ring/cluster.mjs` shows the calls.

- **`join`, `promote`, `leave` and `finalize`, and the shortest password the server accepts.** `join(id, addr, witness)`
  registers a node the way the Go driver's `Join` does, and `joinWithKey` is the same call holding the join to a key
  id; `promote(id)` makes a member a voter; `leave(id)` starts an orderly departure; `finalize(to)` moves the cluster
  version, sent once and never repeated, with its target checked against 1 to 255 before a byte goes out.
  `passwordMinLength()` is the shortest new password the login reported (0 when the server reported none): the
  server never receives a password, so a caller checks one here before `createUser` or `alterUser`. A lost answer
  to an admin command now says to read the cluster's state back instead of offering a request id those commands do
  not take; the five user changes keep the request id advice, because they can be repeated under it. The membership
  request checks are the wire's too: a node id of 1 to 256 printable bytes, a join or replace with a host:port, and
  no address on the verbs that take none.

- **Batches: `client.newBatch()`, `bucket.in(batch)` and `batch.send()`.** A batch queues write operations on
  any buckets and sends them in one call, one frame per owner when the client holds a view of the cluster and
  frames of at most 255 operations, each under its own request id so a lost answer is de-duplicated on the
  retry. `send` answers every operation in the order queued; a refused operation is `answers[n].error` and
  does not stop the others. `batch.len()` says how many are queued. A frame the node refuses as a whole
  with `UNAVAILABLE not_applied` is sent again with the backoff of a lone write; `noResend` turns that off.
  `bucket.in(batch)` is a `RingBatchBucket`: its queuing writes answer `void` (the zero result of the Go
  driver), and every other method answers what `RingBucket` answers. `examples/ring/batch.mjs` shows a batch.
  This is the Go driver's `Batch`, rule for rule.

- **The store reads and the aggregates of a bucket and a store handle:** `peekKeyed`, `storeGet`,
  `storeList`, `storeListExpanded` and `storeCount` on the bucket (`peekKeyed`, `get`, `list`,
  `listExpanded` and `count` on a store handle), and `sum`, `sumBy`, `countBy` and `describeStore` (`describe` on
  the handle) for the aggregates a store field keeps. A page carries its `elements`, the `keys` and heap
  `priorities`, `more`, the `cursor`, and for an expanded page the far documents and which copy answered.

- **The many-element store writes: `pushMany`, `pushHeapMany` and `putMany`**, on the bucket and the store
  handle. One call takes 1 to 1000 elements in an argument of at most 1 MiB and writes all of them or none;
  more, or none, is refused before anything is sent.

- **`getFields` and `getExpanded`**, on the bucket and the entity handle: only the named scalar fields, then
  the whole document with the documents its fields point at, in one call.
- **The lease verbs of a queue: `claim`, `ack`, `release`, `extend` and `leaseGet`**, on `RingBucket` and on the
  store handle (`entity.store('Purchases').claim(2)`). A claim leases up to 65535 messages of a fifoStore or
  lifoStore without removing them; `ack` removes them, `release` puts them back, `extend` moves the deadline
  and `leaseGet` reads what a lease still holds. A lease that ran out or is unknown is `live: false` (or
  `found: false`), as in the Go driver, not an error. A claim is sent again by itself once after a refusal made
  before it took effect; the other three are sent again until the call's deadline. `examples/ring/queue.mjs`
  has a consumer loop.

### Removed

- **The earlier single-store client is removed: the package is the ring driver only.** `connect()` is gone; the
  entry point is `RingClient` (`RingClient.dial` takes an address, a password and a fingerprint), as the README
  quickstart shows. Gone with it: `Client`, `Database`, `ConnectOptions`, `TrustOptions`, `PoolOptions`, `Logger`,
  `WriteConcern`, the typed bucket handles (`HashBucket`, `BTreeBucket`, `FifoBucket`, `LifoBucket`, `HeapBucket`,
  `BlobBucket`, `AnyBucket`, `OpenedBucket`, `FieldStore`) and their options, `Cursor`, `find`, `range`, `search`,
  `list`, `count`, `peek`, `alterBucket`, `defaultDatabase`, `defaultBucket`, `poolStats`, `consume`, the lease
  verbs (`claim`, `ack`, `release`, `extend`, `deadList`, `requeue`, `discard`) and their result types, and the
  public types of that API (`Doc`, `Stored`, `Opaque`, `StoreType`, `StoreSpec`, `IndexSpec`, `FieldSpec`,
  `WriteResult`, `BatchResult`, `BucketInfo`, `Health`, `PoolStats` and the rest). The modules that spoke the
  earlier wire are deleted, not deprecated, so `import { connect } from 'hoarddb'` fails when
  the module loads and there is no alias, no subpath to reach the old client and no version stamp to select it.
  The ring calls that replace each of them are in the README's "The calls" table.
- The examples of that client (`examples/*.mjs` and their `examples/golden/` outputs) are gone; `examples/ring/`
  holds one runnable example per group of ring calls. `npm run test:server`, the live-server tests it ran, and
  their helpers (`scripts/fetch-server.sh`, `scripts/build-server.sh`, `scripts/expect-tests.mjs`,
  `testing/server.json`) are gone too: the unit tests answer the frames of a ring node from a fake and need no
  server binary. `readDocument`, `acceptFirstSight`, `isHoardDBError` and the error classes stay.
- The README documents the ring client only: its "earlier single-store client" section, its store-type reference
  for the typed buckets, and the `connect()` examples are removed with the API they described.

### Changed

- **The refusal of a key the client has not been told to trust names the ring fixes.** It said to pin the key in
  a `hoarddb://` URI and to pass `tls: { onUnknownServer }`; it now says to dial with `fingerprint: 'SHA256:...'`,
  to record the key in `~/.hoarddb/known_servers` with the command-line tool, or to dial with
  `insecure: { reason }`. The same goes for the refusal of an `insecure` that gave no reason, which named a `tls`
  option no ring call takes.

- **The driver requires Node 24.7 or later** (`engines` says `>=24.7`). The ring login derives its key with the
  Argon2id of `node:crypto`, and the hand-written Argon2id and BLAKE2b (and their fallback for older Node) are
  deleted. On an older Node the login fails with a message that says to install Node 24 LTS.

- The package's own copies of the test vectors and the handbook are gone: the tests read the shared `testdata/`
  corpus, and `npm test` fails if a copy comes back. The shared corpus holds the ring wire only, so the 232 tests that replayed rows of the earlier
  engine's wire moved to `test/held/`, which `npm test` ran nothing of; they are deleted with that wire ("Removed").

- **`put`, `upsert` and `putBlob` refuse a key that is not a non-empty string** (`undefined`, `null`, a number, an
  object, `''`) with `InvalidArgumentError` before anything is sent. The server reads a missing or empty key as
  "assign one", so such a call stored a new document under a key nobody chose, a new one on every call; a number
  or an object came back as the server's `INTERNAL` and cost the connection. `put('', doc)` used to act as
  `insert(doc)`: call `insert`. The read verbs, `update`, `delete` and the store-field verbs are unchanged: the
  server refuses a missing key on each of them and nothing is written.
- **On a hash or btree bucket, `put` of a key that already holds a document is `DocumentExistsError`** (`code` `DOCUMENT_EXISTS`, wire code
  `0x12`), with `writeOutcome: 'not_applied'` and a `hint` that names `upsert(key, doc)` and `update(key, ops)`. It
  was reported as `InternalError` with `code` `UNKNOWN(18)` and the hint to upgrade the driver, and it cost the
  connection. On those two types the server's `put` inserts and never replaces; `insert` and `insertMany` are
  refused the same way for an `_id_` that is already held, and `insertMany` is refused whole. A program that
  relied on `put` to overwrite calls `upsert`. Matches the Go driver's `ErrDocumentExists`. The other types do
  not refuse: a fifo or lifo bucket adds another entry with the same `_id_`, and a heap bucket replaces the
  entry that holds the `_id_` at the same priority.
- The README's quick starts and its hash, btree, update and store-field blocks store their sample documents with
  `upsert`, so each runs any number of times; the clone line uses `https`.
- `handbook/operations.md` said `put` replaces and that a `put` to a blob bucket stores the document. On a hash or
  btree `put` never replaces, the handbook now says what a fifo, a lifo and a heap do with a held `_id_`, and a
  blob bucket refuses `put` and `insert`: write a blob with `putBlob`.
- `testdata/driver-vectors/v1.json` is the current shared file again (it was a copy from before `put` stopped
  replacing), and `test/unit/vectors-drift.test.ts` fails when a file under `testdata/` differs from the shared
  shared original.

- **A key holding NUL is an `InvalidArgumentError`**, not an `InternalError` ("put failed"), and a value nested past
  100 levels is an `InvalidArgumentError` before anything is sent (it overflowed the stack beyond a few thousand
  levels). An answer nested past 100 levels is refused as undecodable, as the server does. The shared BSON corpus
  is replayed by `test/unit/bson-corpus.test.ts`, and each vector that differs is listed with its reason in
  `test/unit/bson-known-differences.json`.
- **`ClaimEntryTooLargeError.code` is `INVALID_ARGUMENT`**, the wire code, not `CLAIM_ENTRY_TOO_LARGE` (the
  code alone does not tell this refusal apart; the class does, as the Go driver's `ErrClaimEntryTooLarge` does). It is still an `InvalidArgumentError`; match it with `instanceof`.
- Connection-string parse errors no longer repeat the connection string. They say what is wrong (for example
  "the port in the connection string is not a number") without quoting the text, and a connection string with an
  `@` after its first `/` or `?` is refused with the fix: percent-encode `/` and `?` in the user name and password.
  A bad percent-escape in the path or query is now a `ConfigError` (`INVALID_URI`) instead of a bare `URIError`.
  Query names and values, host text, ports and the scheme are not repeated either (a name from the accepted or
  refused parameter sets is still named), and a string with more than one `@` before its query is refused the same way.

### Fixed

- The tests and `npm run gen:ring-constants` find the shared vectors in the package's own `testdata/` or the one beside it, so `npm test` passes in the published repository, where the vectors sit at the root.
- **A seeding row in state `retiring` is read, not refused.** `seedingStatus` refused the row the server sends
  for a slot whose range delete has started and cannot be stopped, with `ProtocolError: a seeding row has state
  "retiring"`, so one such row hid the whole page. `RingSeedingRow.state` is now the server's six states:
  `placing`, `seeding`, `stalled`, `ready`, `retired` and `retiring`; a driver shows `retiring` as waiting and
  offers neither retry nor forget.
- **A claim refused `NOT_OWNER` by an old view is sent once more to the owner.** A node that does not own the slot
  refuses a claim instead of forwarding it, so the first claim on a database the client's view did not list yet (the
  usual create-the-database-then-claim flow) failed with `NOT_OWNER`. On `NOT_OWNER` or `STALE_EPOCH` for a claim the
  driver now fetches the view at once and sends the claim once more, under the same request id, to the owner the
  view names. A second refusal is returned. Not with `noResend`. Every other keyed call is unchanged.

### Added (earlier single-store client)

- **`upsert(key, doc)`** on hash and btree buckets and on an untyped handle (`UPSERT`, `0x16`, answered by
  `UPSERT_OK`, `0x17`): it replaces the document under the key, or creates it. A field the new document lacks is
  gone, and the document's store fields are kept. A fifo, lifo, heap or blob bucket refuses it with
  `InvalidArgumentError`; an empty key is refused before anything is sent. It is never resent after a lost answer.
  Matches the Go driver's `Bucket.Upsert`. `examples/hash.mjs` is the runnable example. A store field's
  `put(element, doc)` already replaces its element and is unchanged.
- `database.alterBucket(name, { replicationFactor })` changes how many copies of a bucket a cluster keeps
  (`ALTER_BUCKET`, `0x8E`) and resolves to `{ message, replicationFactor, previousFactor, pending?, releasing? }`:
  the members an increase newly places, and the members a decrease un-places. It needs the `bucket_rf`
  capability (`UnsupportedFeatureError`, nothing sent, without it) and a whole number of at least 1. A refusal an
  operator must act on is `InvalidArgumentError` with the server's sentence and is sent once; a refusal a retry
  clears is `UnavailableError` with `writeOutcome: 'not_applied'` and `retryable: true`, resent with backoff until
  the call's deadline. The vectors carry eight `alter bucket` rows; `examples/alter.mjs` is the runnable example.
  Matches the Go driver's `Database.AlterBucket`.
- **The owner's view of a bucket's copies** on `listBuckets()`, `bucket.info()` and `bucket.stats()`: `inSync`, `state`,
  `notInSync` and `pendingCopies`, absent from a server that does not send
  them. `stats()` carries the same four, and the rest in `raw`.

- Error code `0x11` (`17`) is `BATCH_TOO_LARGE`, surfaced as `BatchTooLargeError` with the server's `write_outcome`
  carried as given (`not_applied` on a standalone node, `unknown` on a cluster owner's refusal). It is never retried
  as sent, and the connection survives the refusal. On a standalone node (`not_applied`) `insertMany` halves the batch
  and resends each half automatically, as it always has for the old in-band refusal; a cluster owner's `unknown`
  refusal is never split and goes to the caller, who reads back first.
- `client.defaultDatabase()` returns the database handle the URI path (`hoarddb://host/<database>`) or the
  `database` option names, with no I/O; with none it throws `ConfigError` (`INVALID_OPTIONS`) saying where the
  segment goes. Matches the Go driver's `Client.DefaultDatabase()`.
- **Leases and the dead list, matching the Go driver**, on fifo,
  lifo and heap buckets (and `defaultBucket()`): `claim({ limit, lease })`, `ack(leaseId, { itemIds })`,
  `release(leaseId)`, `extend(leaseId, ms)` (resolves to the length the server GRANTED), `consume(handler,
  { limit, lease, signal })`, `deadList({ limit, after })`, `requeue(selector)` and `discard(selector)`, with
  the Go driver's ranges (limit 1 to 100, lease 1000 to 3600000 ms, 100 item ids, dead limit 1 to 1000) and
  defaults (`consume`: limit 10, lease 30000 ms). New errors `LeaseUnknownError` (`LEASE_UNKNOWN`),
  `LeaseExpiredError` (`LEASE_EXPIRED`), `ClaimEntryTooLargeError` (code `INVALID_ARGUMENT` as on the wire; the class is the sentinel, as
  the Go driver's `ErrClaimEntryTooLarge`) and `DeadMoveRefusedError` (an `InvalidArgumentError` carrying `result`). Empty results
  are empty lists, never errors: `claim` of nothing is `{ items: [] }` and an empty dead list an empty page.
  The writes are never resent after a lost answer; `deadList` is a retried read. `consume` follows the Go
  loop exactly (see the README). Example: `examples/consume.mjs`.

### Changed, breaking (earlier single-store client)

- **A single-value miss throws `NotFoundError` instead of resolving `null`**. A verb that returns one value now throws `NotFoundError` (`err.code === 'NOT_FOUND'`) when
  there is nothing: `get` (hash and btree), `findOne`, `update` of a missing key, btree `first` and `last` of an
  empty tree, `getBlob`, and a store field's `get` and `getBlob`. Their types are `Promise<T>`, no longer
  `Promise<T | null>`, so a miss and a stored `null` are never confused. A verb that returns a list (`pop`,
  `peek`, and a field's) still answers `[]` on an empty result and never throws for emptiness (the driver has
  no `claim` or dead-list verb yet; they will follow the same rule). `delete` of nothing stays `false`.
  Migrate `if (doc === null)` to `try { const doc = await bucket.get(key); ... } catch (err) { if (err.code === 'NOT_FOUND') { ... } else throw err; }`
  (`err instanceof NotFoundError` also works within one copy of the package; `err.code` works across the ES and
  CommonJS builds). `cursor.next()` still returns `null` at the end of a cursor: it is an iterator, not a verb.
  The examples `blob`, `hash` and `fields` print `NOT_FOUND` for their miss; their golden outputs changed.
- **`pop()` returns a list and takes `limit`.** Every `pop` (fifo, lifo, heap buckets, and a store field's `pop`)
  now returns `Promise<Stored<T>[]>` (a field: `Promise<FieldEntry<E>[]>`), in pop order, and `[]` when nothing
  was removed; it used to return one document or `null`. `pop({ limit: n })` removes up to `n` entries
  (1 to 100, default 1) in one request; a `limit` outside that range is refused before anything is sent.
  Migrate `const job = await q.pop()` to `const [job] = await q.pop()` (`job` is `undefined` when empty), and
  `(await q.pop()) === null` to `(await q.pop()).length === 0`. Matches the Go driver's
  `Pop(ctx, WithLimit(n))` and the server's pop-n wire (`items` on the answer).
- A lost pop (the answer never arrived) says `outcome unknown: the pop may have removed up to N entries; run
  peek to see what is left`, N being the `limit` (1 when none), and is never retried.
