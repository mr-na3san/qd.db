# Changelog

All notable changes to this project are documented in this file.

## 6.5.6 (current)

- **The Node floor is now 22.22.2, not 22.0.0.** `write-file-atomic` 8, a
  dependency since 6.5.0, declares `^22.22.2 || ^24.15.0 || >=26.0.0`. The
  manifest promised 22.0.0, so on 22.0.0 to 22.22.1 npm installed the dependency
  outside its own support and warned `EBADENGINE` on every install. The manifest,
  the badge and the version table now state the floor the dependency actually
  needs. No library behaviour changed.

## 6.5.5

- **The benchmark table now states how many rows each call touches**, and the row
  count it quotes follows from the rows above it, so the numbers can be checked
  against the table alone. No library behaviour changed in this release.

## 6.5.4

- **An expired cache entry was counted as neither a hit nor a miss.** A read that
  found its entry expired went to the store without touching either counter, so
  `hitRate` could read 100% while every read was going to disk. That read counts
  as a miss now, because it did not come from the cache.

## 6.5.3

- **A failed merge restore left its key list behind.** The temporary table and
  the `temp_store` setting used to report a large merge's keys were only released
  by the event walk, so a merge that failed earlier left both in place, and a
  later plain restore wrote every key it restored into the leftover table. The
  key list is released on every failure path, and a plain restore never prepares
  or touches it.

## 6.5.2

- **A merge restore could lose its change events.** The keys it wrote were read
  back from the backup file after the commit, so a failure on that second read
  dropped the events, and a large merge held the whole key list in memory. The
  keys are now collected during the restore itself and the events are read from
  the database, so a restore that commits always reports its `set` events, and a
  large merge keeps its key list on disk instead of in the heap.

## 6.5.1

- **A merge restore could report failure after its data had landed.** The keys a
  merge writes were read back from the backup file after the transaction
  committed, so a failure on that second read turned a completed restore into a
  `ReadError`. The data is committed by then, so a failure there is logged and
  the restore reports success.
- **`destroy()` could overtake a call that was already running.** An un-awaited
  `sql()` or `set()` that had passed its usability check reached a closed
  connection and failed with `TypeError: Cannot read properties of null`, or with
  that inside a `WriteError`. `destroy()` now waits for the operations already in
  flight, and anything that arrives afterwards fails with the documented
  `Database has been destroyed`.
- **A path with a space leaked its directory into an error message.** Redaction
  reduced `/tmp/a b/file.json` to `b/file.json` and could glue a directory name
  to the basename. Quoted paths are now reduced as a whole, so only the basename
  remains.

## 6.5.0

### Data correctness

- **The cache handed out live references.** `set()` kept the caller's object and
  `get()` returned that same object, so mutating either one changed what later
  reads returned and the same key could answer two different ways with no write
  in between. Values are now copied on the way into the cache, into the write
  queue, and out of both.
- **A batched write stored the value as it was when the batch flushed, not when
  `set()` was called.** The value is now snapshotted at call time.
- **Types were only preserved for the top-level value.** A `Date`, `Set`,
  `Buffer`, `RegExp`, typed array, `BigInt`, `NaN`, `±Infinity`, `Error`,
  `DataView`, `ArrayBuffer` or `undefined` nested inside an object or array was
  stored as plain JSON, and the cache hid it until a cache miss. The serializer
  now walks the whole value, and `__type` is reserved at every level.
- **A stored `Error` came back with an own enumerable `name`.** Assigning the
  name to the restored object made it show up in `JSON.stringify` where a real
  `Error` has none. The name is restored as a non-enumerable property now.

### Transactions and locking

- **A call from outside a transaction joined it.** Any `db.*` call made while a
  transaction was open was written into that transaction, so an unrelated `set()`
  could resolve and then be rolled back with it, and a read from outside could
  see uncommitted data. Calls are now tracked per async context: work from
  inside the callback joins the transaction, work from outside waits for it to
  finish. A `transaction()` started from outside queues instead of joining.
- **Two operations could open the connection twice.** `connect()` had no guard
  against concurrent callers, so a transaction and an operation starting
  together could each open their own handle to the same file and fail with
  `database is locked`. Opening is now shared.
- **`keepConnectionOpen: false` closed the connection inside a transaction.**
  Any operation the transaction called went through the per-call close, which
  pulled the connection out from under the open transaction. The connection is
  never closed while a transaction is open.
- **`destroy()` resolved while a transaction was still running or queued.** The
  transaction could commit after a "clean" shutdown, or run against a closed
  connection. `destroy()` waits for the transaction queue before it flushes and
  closes, and a transaction queued behind it cannot commit afterwards. It also
  waits for a restore that is still running, and a restore started after
  `destroy()` is refused.
- **`destroy()` called from inside a transaction deadlocked.** It throws
  `TransactionError` instead.
- **Lock contention arrived as `WriteError`.** A busy file surfaced as a write
  failure with the driver's message; it is a `TimeoutError` now, which is what
  the error table promises. `transaction()` and `restore()` report that
  `TimeoutError` unchanged instead of wrapping it in a `TransactionError` or
  `ReadError`, including on the streaming restore path.

### Restore and backups

- **A timed-out `restore()` kept running in the background with the transaction
  open.** The caller got `ReadError` while `BEGIN IMMEDIATE` stayed open, so every
  later operation ran inside the abandoned restore: `transaction()` threw
  `cannot start a transaction within a transaction`, reads saw the restore's
  uncommitted `DELETE`, and writes made in that window were discarded when the
  restore rolled back. The timeout is now a deadline the restore checks as it
  reads; passing it stops the restore, rolls it back and leaves the database
  untouched.
- **A restore was not exclusive.** It opened a transaction on the shared
  connection without taking the place `transaction()` takes, so every call made
  during a restore joined it: a `set()` resolved and then vanished with the
  rollback while the cache kept answering it, `backup()` captured uncommitted
  state and reported a verified empty backup, `getAll()` and `query()` saw that
  empty state while `get()` answered from the cache, `transaction()` threw
  `cannot start a transaction within a transaction`, and `clear()` resolved with
  no effect. A restore now takes the exclusive queue slot, every other call
  waits for it, and a failed restore clears the cache so the instance never
  answers a value the file does not have.
- **`restore()` threw a `TypeError` when `keepConnectionOpen` was off.** The
  restore closed the connection after writing, and the walk that reports the
  restore to watchers then had no connection to read from. Both the replacing
  and the merging path open a connection for that walk and close it after.
- **A large restore was slow, dropped most of its watcher events and loaded the
  whole database into memory.** The per-watcher rate limit dropped most of the
  `set` events and its window scan made the restore quadratic, and the walk
  materialised every value. A restore now walks the rows in pages of at most
  8 MB, reports each `set` without the rate limit, and memory stays proportional
  to one page plus the largest single value.
- **A merge restore reported events it had no business reporting.** It raised a
  `clear` that never happened and a `set` for every existing key, including keys
  it did not write. A merge restore now reports only a `set` for each key it took
  from the backup.
- **`backup()` could silently miss a key and still verify itself as complete.**
  The scan pinned a rowid bound and paged by rowid, and an update replaces a row
  with one at the end of the table, so a key written while the backup ran landed
  beyond the bound and never appeared in the file; the verification compared the
  file with what the scan wrote, so it passed. A backup is now a consistent
  snapshot: the scan pages by key inside a read transaction and holds every key
  that existed when it started with the value it had then. `backup()` also takes
  the exclusive queue slot, so it waits for a transaction instead of joining it,
  and `restore()` replaces everything unless `merge: true`.
- **`listBackups()` only looked at `*.json`.** A backup written as
  `nightly.bak` was invisible. Every file in the directory is examined now and
  anything that is not a backup is skipped.

### Query builder

- **`prefix()` refused keys it should have matched.** `_`, `%` and `\` are legal
  key characters, but `prefix()` threw on them while `startsWith()` matched them.
  A prefix is now escaped and matched literally on the SQL path.
- **The query builder dropped values that were not plain objects.** A stored
  `Date`, `Buffer`, `Set`, `Map`, `RegExp`, typed array or array was spread into
  nothing and came back as `{ key }`. Only a plain object is spread now; every
  other type comes back as `{ key, value }` in its real type.

### Cache and expiry

- **A value's ttl overrode `cacheTTL`.** A cache entry lived for the value's own
  ttl, so a write from another instance stayed invisible until that ttl ran out.
  An entry now lives for the shorter of `cacheTTL` and the value's remaining
  ttl, on the read path as well as the write path.
- **A value cached by a read outlived its ttl.** `get()` cached without the
  deadline, so after the ttl passed the cached copy still answered. Reads,
  `warmCache()` and values read from another process are cached with the time
  the value has left.
- **`add()` and `subtract()` cached the new number without the ttl.** The
  incrementing instance still answered after the deadline while the file and
  every other instance said `undefined`. The cached value keeps the row's expiry.
- **One oversized value evicted the whole cache.** A value larger than
  `cacheMaxMemoryMB` was inserted and then evicted everything else on its way
  out. It is no longer inserted at all.

### Derived writes and expiry

- **`add()` ignored a queued `set()` for the same key.** With batching on, the
  atomic increment read the file while the new value was still in the queue, so
  `set('n', 100)` then `add('n', 1)` answered `1` and left `100` stored. The
  queue is flushed for that key before the increment now, and `subtract()` gets
  the same treatment.
- **`add`, `subtract`, `push` and `pull` wiped a value's ttl.** They wrote through
  a path that set the expiry to `NULL`, so a value with a ttl lived forever after
  one increment. A derived write keeps the deadline of the value it changes,
  including when the write it rewrites is still queued.
- **`pull()` on a missing key threw `NotArrayError`** while `push()` created the
  key. A missing key is treated as an empty list now: `pull()` is a no-op and
  a stored non-array still throws.

### Value expiry and the file format

- **Values can expire in the file.** `set(key, value, { ttl })` stores an expiry
  next to the value, so it disappears for every reader and every process at the
  same moment: reads, `has`, `getAll`, `stream` and `query` skip it, and a read
  that meets an expired row deletes it. The cache honours the same expiry. `ttl`
  is SQLite only; the JSON backend throws rather than dropping it silently.
- **The file records its format.** `PRAGMA user_version` is 3. A file from an
  older version is migrated on open by adding what it lacks, and a file from a
  newer version is refused instead of being read as if it were this one.
- **A file left without a schema could not be opened again.** A process killed
  between creating the SQLite file and writing the schema leaves a file that
  exists and holds no table; opening it read as a foreign database and every
  call failed with `no such table: data`. A file with no tables at all now gets
  the schema on open, while a SQLite file that belongs to something else is
  still left untouched and reported as a `ReadError`.
- **The JSON backend could not open an empty file.** A zero-byte `.json` file is
  written as an empty object on open, the same way the SQLite backend heals a
  file with no schema.

### Watchers

- **A watcher never saw another process's writes.** Every change is recorded in a
  `changes` table now, and while a watcher or listener exists the instance checks
  the file's `data_version` every 250 ms and delivers the changes made elsewhere.
  The check stops when the last watcher or listener is removed, and an event from
  another process carries its event and key without values.
- **`on()` listeners received a different payload from watchers** (no `event`, no
  `timestamp`). Both receive the same object now.
- **`restore()` was invisible to watchers.** It reports a `clear` followed by a
  `set` for every key it wrote. Watchers and listeners are documented as per
  process, and the events a restore raises are not rate limited.

### Raw SQL and the statement cache

- **There was no way to run your own SQL.** `sql(query, params)` runs a statement
  on the same connection and returns `{ rows }` or `{ changes, lastInsertRowid }`.
  It joins the transaction it is called from, waits for one open elsewhere, and
  is SQLite only.
- **`sql()` left the cache answering old values.** A raw statement that changed
  rows did not touch the cache, so a following `get()` returned what was there
  before. Any statement that writes clears the cache now, whether or not it
  returns rows with `RETURNING`.
- **Every call compiled its SQL again.** Statements are prepared once and kept in
  a cache bounded to 64 entries with least-recently-used eviction, shared by the
  transaction path too, and cleared when the connection closes or a statement
  changes the schema.

### Across processes

- **`add()` and `subtract()` lost updates across processes.** The
  read-modify-write ran in JavaScript, so two processes could both read the same
  value. It now runs in one immediate transaction on the SQLite backend, which
  serialises the two. The format version is 3 because of the new table.

### Packaging, options and files

- **`import { Errors } from 'qd.db'` was undefined.** A nested object literal is
  not a named export an ES module can see, so `Errors` is assigned after
  `module.exports` now and imports like every other name.
- **The shipped declarations did not compile.** `types/index.d.ts` ended with
  `export = QuantumDB` alongside other exported declarations, which is a
  compiler error (TS2309), and the shape it declared did not match
  `module.exports`. The file now declares the named exports the package actually
  has, so `import { QuantumDB } from 'qd.db'` type-checks and runs.
- **`require('qd.db/package.json')` failed.** The `exports` map did not list the
  subpath, which breaks tooling that reads package metadata. It is exported now.
- **`maxFileSizeMb` was documented but rejected.** The constructor threw
  `Unknown options: maxFileSizeMb` for the option the README names as the JSON
  backend's size ceiling. It is accepted, validated and passed through now.
- **A filename with no extension was rejected.** The README says `.db`,
  `.sqlite` or none selects SQLite; the extension check refused `data` while
  accepting `data.db`. An extensionless filename is accepted now, and
  `:memory:` says so plainly instead of being treated as a file name.
- **Seven methods still worked after `destroy()`** (`getStats`, `resetStats`,
  `clearCache`, `flush`, `unwatch`, `on`, `off`), while the README says every
  method throws. They throw `Database has been destroyed` now.

### In-memory databases

- **`:memory:` reported that it was unsupported.** It now opens a real in-memory
  SQLite database: the connection is kept open, `destroy()` discards everything,
  each instance is its own database, and nothing is shared between processes.
  The JSON backend has no in-memory form.


## 6.4.0 (Node 22 and later)

Same source and same fixes as 6.3.0. The only difference is the dependency set
and the Node floor: `better-sqlite3 ^13.2.0`, `write-file-atomic ^8.0.0` and
`engines.node >= 22.0.0`. Install this one unless you are pinned to an older
Node.

## 6.3.0 (legacy, Node 18 and 20)

Same source and same fixes as 6.4.0. The only difference is the dependency set
and the Node floor: `better-sqlite3 ^11.9.1`, `write-file-atomic ^5.0.1` and
`engines.node >= 18.0.0`. Node 18 and 20 are end-of-life, so this build exists
only for projects that cannot move yet.

Two behaviour changes, both deliberate. Everything else in this release is a
fix, a test or a documentation correction.

### Behaviour changes

1. **`push()` on a value that is not an array throws `NotArrayError`.** Before,
   the same call threw on the batched path and silently replaced the stored
   value with a new one-element array on the non-batched path, so whether a
   caller lost data depended on an option. Both paths now throw. If a key holds
   a non-array and you want an array there, `delete()` it first.
2. **Using a database after `destroy()` throws.** Before, `destroy()` closed the
   connection and the next call quietly reopened the file, which hid shutdown
   bugs and could resurrect writes after a "clean" exit. Every method now
   rejects with `Error: Database has been destroyed`. Calling `destroy()` again
   is still a no-op.

No public method was renamed or removed, no return shape changed, and no
feature was added.

## 6.2.3

A hardening release. No public method was renamed or removed, no return shape changed, and no feature was added. Every entry below fixes behaviour that was wrong, silent, or lost data.

### Data loss and corruption

- **`clear()` and `restore()` failed on the SQLite backend.** `writeData()` ran `VACUUM` inside a transaction, which SQLite rejects, so both calls always threw `cannot VACUUM from within a transaction`. `VACUUM` now runs after the commit and is non-fatal.
- **Concurrent writes to a `.json` database silently lost entries.** Two overlapping `set()` calls both read the file, then both wrote it back. JSON writes now run one at a time.
- **`backup()` corrupted every non-JSON value.** Dates were written as strings, `Set` and `Map` as `{}`, `NaN` as `null`, and a `BigInt` aborted the backup halfway through the file. Values are now written in the same type-preserving encoding the database itself uses, so every supported type survives `backup()` and `restore()` unchanged.
- **A failed `backup()` left a truncated file at the backup path.** The backup is now written to a temporary file, read back and compared against what was written (entry count plus a SHA-256 over every key and value), and only then renamed into place. An unverified copy is deleted, never kept.
- **`restore()` could silently drop entries.** The large-file path parsed the backup line by line and only warned on a line it could not read. It now uses an incremental JSON parser and rejects the file instead of losing data, and the whole restore runs in one transaction so a bad entry leaves the database untouched.
- **A key named `__proto__` was stored but could never be read back**, and `get('constructor')` returned a function from the JSON backend. Such keys are now rejected, and every internal map has a null prototype.
- **`push()` on a non-array value wiped the value** on the non-batched path while the batched path threw `NotArrayError`. Both paths now throw `NotArrayError`.
- **`push()`, `pull()`, `add()` and `subtract()` lost concurrent updates.** Two un-awaited `add('c', 1)` calls left `1` instead of `2`. Read-modify-write sequences for one key are now serialised.
- **A queued write could overwrite a later bulk write or resurrect a deleted key.** `set()` followed by `bulkSet()` or `delete()` now flushes the queue first, so the last call wins.

### Silent failures and swallowed errors

- **Key and value validation was skipped entirely when batching was enabled** (the default). `set('bad"key;drop', 1)` was accepted. Validation now happens before a write is queued.
- **A throwing event listener broke the write that triggered it.** `db.on('set', () => { throw ... })` made `set()` reject even though the write had succeeded. Listener exceptions are now contained.
- **`destroy({ flush: false })` left pending `set()` promises unresolved forever.** They are now rejected with a clear error.
- **A corrupt row was returned as a raw string** instead of raising an error. Malformed stored values now raise `ReadError` naming the key.
- **A plain object that happened to contain a `__type` property came back as a `Date` or `Buffer`.** Plain objects are now marked explicitly and survive being stored unchanged.
- **`getStats().errors` was always `0`**, and the `performance` timings were always `0`. Both are now recorded.
- **A shared child object was rejected as a circular reference.** `set('k', { x: shared, y: shared })` threw. Only a reference back to an ancestor counts as circular now.

### Transactions

- **A transaction started inside a transaction threw a raw SQLite error** and left the outer transaction unusable. A nested `transaction()` now joins the active one.
- **A failing rollback replaced the original error.** The rollback is now best-effort and the original error is always the one reported.
- **The cache kept writes that were rolled back.** `db.add()` inside a transaction that later threw left the cache ahead of the database. Operations on `db` during a transaction now go through the transaction, and the cache is restored on failure.
- **Watchers were never notified of transactional changes.** Events raised inside a transaction are now emitted after the commit, and dropped on rollback.
- **`tx.get()` accepted an invalid key** and returned `undefined` instead of throwing.

### Query builder

- **`select()` and `offset()` were ignored on the SQL-optimised path**, so `select(['name'])` returned every field and `offset(2)` returned the first rows.
- **`sort('someField')` was silently ignored on the SQL path**, returning unsorted results.
- **`prefix()` matched case-insensitively on SQLite** (`prefix('user:')` matched `User:1`) while the streaming path matched case-sensitively.
- **Stored strings were parsed as JSON a second time**, so `'123'` came back as the number `123` from `query()` but as a string from `get()`.
- **A global RegExp in `keyMatches()` skipped every other key.**
- **`contains`/`startsWith`/`endsWith` matched a missing field** because `String(undefined)` is `"undefined"`.
- **Field paths could walk the prototype chain** (`where('constructor.prototype.x', ...)`).
- **`where('x', 'in', 'not-an-array')` returned an empty result set** instead of rejecting the call.
- **`first()` left `limit` set to 1 if the query threw.**

### Backup, restore and files

- **`restore()` left a 5-minute timer running** after every call, keeping the event loop alive.
- **`listBackups()` loaded every backup file into memory**, including multi-gigabyte ones. Only the header is read now.
- **`restore()` accepted keys the API itself refuses** (quotes, slashes, `__proto__`), producing a database that could not be reached through the public API.
- **`database.JSON` was opened as SQLite** while the extension check accepted it. The extension is now matched case-insensitively for both.
- **Error messages carried absolute paths** (`Invalid JSON format in /home/user/.../n.json`). Paths are reduced to a basename.
- **`destroy()` deleted the `-wal` and `-shm` files** of the database, which discards committed transactions still needed by another open connection. It now checkpoints and closes.
- **A filename containing `:` was rejected on POSIX** even though it is a legal character.

### Streaming and connections

- **`for await (const { key, value } of db.stream()) { await db.set(...) }` threw** `This database connection is busy executing a query` — the pattern the README documents. Rows are now read in pages.
- **A timed-out operation closed the connection underneath itself.** The connection is now left alone and `TimeoutError` is raised.
- **`get('constructor')` on the JSON backend returned `Object`**, and a JSON file containing an array or a scalar was accepted as a database. Both are rejected now.
- **A watcher's error bookkeeping was never released** when the watcher was removed, so the map grew for the life of the process.

### Packaging

- `files` was added so `npm pack` ships `src/`, `types/`, `LICENSE`, `README.md` and `CHANGELOG.md` only. Tests and benchmarks stay out of the tarball.
- The error classes declared in `types/index.d.ts` (`InvalidKey`, `ReadError`, `TransactionError`, …) are now exported at runtime as well; importing them used to yield `undefined`.
- `walMode` was accepted by the constructor but missing from the type definitions; it is now declared.
