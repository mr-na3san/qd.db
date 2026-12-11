# Changelog

All notable changes to this project are documented in this file.

## 6.4.0 (current, Node 22 and later)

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
- **`backup()` corrupted every non-JSON value.** Dates were written as strings, `Set` and `Map` as `{}`, `NaN` as `null`, and a `BigInt` aborted the backup halfway through the file. Values are now written in the same type-preserving encoding the database itself uses, so `backup()` → `restore()` round-trips every supported type.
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
- **A plain object that happened to contain a `__type` property came back as a `Date` or `Buffer`.** Plain objects are now marked explicitly and survive a round trip unchanged.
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

- `files` was added so `npm pack` ships `src/`, `types/`, `LICENSE`, `README.md` and `CHANGELOG.md` only. Tests, benchmarks and the adversarial log stay out of the tarball.
- The error classes declared in `types/index.d.ts` (`InvalidKey`, `ReadError`, `TransactionError`, …) are now exported at runtime as well; importing them used to yield `undefined`.
- `walMode` was accepted by the constructor but missing from the type definitions; it is now declared.
