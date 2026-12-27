<p align="center">
  <img src="https://i.imgur.com/lWWDq2M.png" alt="QuantumDB Logo" width="350">
</p>

<h1 align="center">QuantumDB 6.5.x</h1>

[![npm version](https://img.shields.io/npm/v/qd.db.svg)](https://www.npmjs.com/package/qd.db)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22.22.2-brightgreen)](https://nodejs.org/)

A key-value store for Node.js with two backends: a JSON file for small data and
SQLite for everything else. It adds a cache, write batching, transactions, a
query builder, watchers, and backup/restore on top of that store.

## Two builds, same code

| Version | Install | better-sqlite3 | write-file-atomic | Node |
| --- | --- | --- | --- | --- |
| 6.5.x (this release) | `npm install qd.db` | `^13.2.0` | `^8.0.0` | `>= 22.22.2` |
| 6.3.x (legacy) | `npm install qd.db@legacy` | `^11.9.1` | `^5.0.1` | `>= 18` |

The Node floor for 6.5.x is 22.22.2, not 22.0.0, because `write-file-atomic` 8
declares `^22.22.2 || ^24.15.0 || >=26.0.0`: on an older 22.x npm installs it
outside its own range. Node 23 and 24 before 24.15 are outside that range too.

The 6.3.x build is the previous line, published for projects that cannot move to
Node 22 yet. It has the same core API on older dependencies, without `sql()`,
without cross-process watchers and without `:memory:`; nothing from
`CHANGELOG.md` 6.5.0 is in it. It accepts a `{ ttl }` option on `set()` and
ignores it, so a value written there never expires. Node 18 and 20 are
end-of-life.

---

## Install

```bash
npm install qd.db
```

```js
const { QuantumDB } = require('qd.db');
```

The same names work from an ES module, including `Errors`:

```js
import { QuantumDB, InvalidKey, Errors } from 'qd.db';
```

---

## Quick start

```js
const { QuantumDB } = require('qd.db');

async function main() {
  const db = new QuantumDB('./quick-start.sqlite');

  await db.set('user:1', { name: 'Ahmed', age: 25, city: 'Cairo' });
  console.log(await db.get('user:1'));

  await db.push('todos', 'Buy milk');
  await db.add('visits', 1);
  console.log(await db.get('todos'), await db.get('visits'));

  await db.transaction(async (tx) => {
    const balance = await tx.get('balance');
    tx.set('balance', (balance || 0) + 100);
  });
  console.log(await db.get('balance'));

  const adults = await db.query().prefix('user:').where('age', '>=', 18).get();
  console.log(adults);

  await db.destroy();
}

main();
```

Real output of that sample:

```text
{ name: 'Ahmed', age: 25, city: 'Cairo' }
[ 'Buy milk' ] 1
100
[ { key: 'user:1', name: 'Ahmed', age: 25, city: 'Cairo' } ]
```

---

## Storage formats

### SQLite backend (`*.db`, `*.sqlite`, any extension except `.json`)

One table, created on first open:

```sql
CREATE TABLE IF NOT EXISTS data (key TEXT PRIMARY KEY, value TEXT, expires INTEGER);
CREATE INDEX IF NOT EXISTS idx_key ON data(key);
```

`expires` is the moment a value stops existing, in epoch milliseconds, or `NULL`
for a value that never expires. A second table records recent changes so a
watcher in another process can see them:

```sql
CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, event TEXT NOT NULL, ts INTEGER NOT NULL);
```

The file records its own format in `PRAGMA user_version` (3 in this release): a
file written by an older version is migrated on open by adding what it lacks, and
a file written by a newer version is refused with an error instead of being read
as if it were this one. A file that exists but holds no table at all, which is
what a process killed while creating it leaves behind, gets the schema written on
open; a SQLite file that belongs to something else is left alone and its missing
`data` table is reported as a `ReadError`.

`value` is a JSON document produced by the type-preserving serializer, so
`Date`, `RegExp`, `Set`, `Map`, `Buffer`, `DataView`, typed arrays, `BigInt`,
`NaN`, `±Infinity`, `Error`, `undefined` and `null` all come back as the same
type, at any depth: `{ when: new Date() }` keeps its `Date` just as a stored
`Date` does. A plain object that carries its own `__type` key is wrapped, so it
is never mistaken for one of those markers. WAL journaling is on by default.

### JSON backend (`*.json`)

A single JSON object of key to value, written atomically through a temporary
file. Values are stored as plain JSON, exactly as you passed them: a `Date`
becomes an ISO string, a `Set` becomes `{}`. Use the SQLite backend if you need
types back. The whole file is read on every operation, so this backend is for
small data only; the default ceiling is 1024 MB (`maxFileSizeMb`).

Writes to the JSON backend are serialised inside a process, so two overlapping
`set()` calls cannot lose one another. A zero-byte file, which is what a process
killed while creating it leaves behind, is written as an empty object on open.

### Backup format

```json
{
  "version": "6.5.5",
  "timestamp": "2026-01-01T00:00:00.000Z",
  "data": { "key": <value> },
  "entries": 1
}
```

Values use the same type-preserving encoding as the SQLite backend, so a backup
restores into either backend with its types intact. Every backup is read back
and compared against what was written (entry count plus a SHA-256 over every key
and value) before it is renamed into place; a backup that fails the check is
deleted rather than left behind.

---

## Constructor

```text
new QuantumDB(filename, options)
```

`filename` defaults to `quantum.sqlite`. It must be a non-empty string of at most
255 characters with no null byte. A `.json` extension (any case) selects the JSON
backend; `.db`, `.sqlite`, or no extension at all selects SQLite. Any other
extension throws.

`':memory:'` opens an in-memory SQLite database: nothing is written to disk, and
the data lives as long as the instance's connection, so `keepConnectionOpen` is
forced on and `destroy()` discards everything. It is always SQLite; the JSON
backend has no in-memory form. Each instance is its own database and nothing is
shared between instances or processes, which is what a memory database cannot do.

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `cache` | boolean | `true` | Enable the in-memory cache |
| `cacheSize` | integer ≥ 1 | `1000` | Maximum cached entries |
| `cacheTTL` | integer ≥ 0 | `0` | Cache entry lifetime in ms (`0` = no expiry) |
| `cacheMaxMemoryMB` | number > 0 | `100` | Cache memory budget |
| `batch` | boolean | `true` | Queue writes and flush them in groups |
| `batchSize` | integer ≥ 1 | `100` | Writes per flush |
| `batchDelay` | number ≥ 0 | `50` | Longest a queued write waits, in ms |
| `operationTimeout` | integer ≥ 1 | `30000` | A batch flush slower than this logs a warning, in ms |
| `keepConnectionOpen` | boolean | `true` | Keep the SQLite handle open between calls |
| `timeout` | integer ≥ 1 | `5000` | How long an operation waits for exclusive access to the file, in ms |
| `maxFileSizeMb` | number > 0 | `1024` | Largest JSON file the JSON backend will read, in MB |
| `walMode` | boolean | `true` | Use WAL journaling |

Unknown options throw, so a typo in an option name is not silently ignored.

```js
const { QuantumDB } = require('qd.db');

async function main() {
  const db = new QuantumDB('./options.sqlite', {
    cacheSize: 5000,
    cacheTTL: 60000,
    cacheMaxMemoryMB: 200,
    batchSize: 200,
    batchDelay: 20
  });
  await db.set('k', 'v');
  console.log(await db.get('k'));
  await db.destroy();
}

main();
```

---

## Methods

### Reads and writes

| Method | Returns | Notes |
| --- | --- | --- |
| `get(key, defaultValue?)` | the value, or `defaultValue` | `undefined` when missing and no default |
| `set(key, value, options?)` | `undefined` | Validates before the write is queued; `{ ttl }` gives the value a lifetime |
| `delete(key)` | `undefined` | Deleting a missing key is not an error |
| `has(key)` | `boolean` | Sees queued writes |
| `getAll()` | `{ key, value }[]` | Flushes the queue first |
| `clear()` | `undefined` | Empties the store and the cache |
| `push(key, value)` | `undefined` | Appends to an array; `NotArrayError` if the key holds a non-array |
| `pull(key, value)` | `undefined` | Removes every strictly-equal match; a missing key is not an error |
| `add(key, amount = 1)` | the new number | Creates the key at `0` when missing; atomic across processes |
| `subtract(key, amount = 1)` | the new number | Same rules as `add` |
| `bulkSet(entries)` | `undefined` | `[{ key, value }]`, all or nothing |
| `bulkDelete(keys)` | `undefined` | `string[]` |
| `findKeys(pattern)` | `string[]` | Takes a `RegExp`; `InvalidValue` for anything else |
| `startsWith(prefix)` | `string[]` | Prefix match |
| `stream()` | async iterator | `{ key, value }`, paged, safe to write while reading |
| `flush()` | `undefined` | Writes anything queued |
| `warmCache(patterns?)` | `undefined` | Preloads the cache; a string prefix, a `*` pattern, a `RegExp`, an array of those, or nothing for every key |

```js
const { QuantumDB } = require('qd.db');

async function main() {
  const db = new QuantumDB('./methods.sqlite', { batch: false });

  await db.set('user:1', { name: 'Ahmed' });
  console.log(await db.get('user:1'));
  console.log(await db.get('user:2', 'missing'));

  await db.set('todos', ['milk']);
  await db.push('todos', 'eggs');
  console.log(await db.get('todos'));
  await db.pull('todos', 'milk');
  console.log(await db.get('todos'));

  await db.set('visits', 0);
  console.log(await db.add('visits', 5), await db.subtract('visits', 2));

  await db.bulkSet([{ key: 'a', value: 1 }, { key: 'b', value: 2 }]);
  console.log(await db.findKeys(/^[ab]$/));
  console.log(await db.startsWith('user:'));
  console.log(await db.getAll());

  for await (const entry of db.stream()) console.log('stream', entry.key);

  await db.bulkDelete(['a', 'b']);
  console.log(await db.has('a'));

  await db.destroy();
}

main();
```

### Raw SQL

`sql(query, params?)` runs a statement the caller wrote on the same connection.
A statement that returns rows answers `{ rows }`; anything else answers
`{ changes, lastInsertRowid }`. Errors come from SQLite itself, so the message
and `code` are the driver's, except a statement that cannot get the file within
`timeout`, which is a `TimeoutError`.

```js
const { QuantumDB } = require('qd.db');

async function main() {
  const db = new QuantumDB('./sql.sqlite', { batch: false });
  await db.sql('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
  await db.sql('INSERT INTO notes (body) VALUES (?)', ['hello']);
  console.log(await db.sql('SELECT id, body FROM notes'));
  await db.destroy();
}

main();
```

A statement runs in the transaction it is called from, and waits for one that is
open elsewhere, like every other call. `sql()` is SQLite only.

Statements are prepared once and kept in a cache bounded to 64 entries, with the
least recently used one dropped first, so repeated calls do not compile the same
SQL again. The cache is cleared when the connection closes and after any statement
that writes, including one that returns rows with `RETURNING`.

### Value expiry

`set(key, value, { ttl })` gives a value a lifetime in milliseconds. The expiry is
written into the file, so the value disappears for every reader and every process
at the same moment: `get`, `has`, `getAll`, `stream` and `query` skip an expired
value, and a read that meets one deletes its row. `ttl` must be a positive number
of milliseconds and is only supported by the SQLite backend; the JSON backend
throws instead of silently dropping it.

A backup is a consistent snapshot: it holds every key that existed when it
started, with the value that key had then, even while other processes are
writing, and it restores those values without a ttl. `add`, `subtract`, `push`
and `pull` keep the ttl of the value they rewrite, including when the write they
rewrite is still queued in the batch.

### Cache and statistics

| Method | Returns | Notes |
| --- | --- | --- |
| `getStats()` | object | Counters, cache stats, queue size, watcher count, timings; `cache` is `null` when the cache is off |
| `resetStats()` | `undefined` | Zeroes the counters |
| `clearCache()` | `undefined` | Empties the cache, keeps the data |

`getStats()` shape:

```json
{
  "reads": 2, "writes": 1, "deletes": 0, "errors": 0, "uptime": "0s",
  "cache": { "size": 1, "maxSize": 1000, "memoryMB": "0.00", "maxMemoryMB": "100.00",
             "hits": 1, "misses": 0, "evictions": 0, "expirations": 0, "hitRate": "100.00%" },
  "batchQueue": 0, "watchers": 0,
  "performance": { "avgReadTimeMs": 0.01, "avgWriteTimeMs": 0.03, "avgDeleteTimeMs": 0,
                   "totalReadTimeMs": 0.02, "totalWriteTimeMs": 0.03, "totalDeleteTimeMs": 0 },
  "throughput": { "bytesRead": 0, "bytesWritten": 0, "readsPerSecond": "0.05", "writesPerSecond": "0.02" }
}
```

`bytesRead` and `bytesWritten` are always `0`; they are kept for compatibility.

### Shutdown

`destroy({ flush = true })` waits for a transaction or a restore that is still
running, including a restore that is itself waiting for a transaction or for the
queued writes, then
flushes, closes and clears everything. Calling it twice is a no-op, and calling it
from inside a transaction throws `TransactionError` rather than deadlocking. Every other method throws `Database has been destroyed` after
it, which is a change from 6.2.x where the next call quietly reopened the file.

---

## Cache

The cache is per `QuantumDB` instance and in memory only. Two instances on the
same file do not share it, so a write through one is not visible in the other's
cache until the entry expires or is evicted.

The cache keeps its own copy: a value is copied on the way in and on the way
out, so mutating an object you passed to `set()`, or one you got back from
`get()`, changes neither the cache nor the file.

- **Eviction** is least-recently-used, bounded by `cacheSize` entries and
  `cacheMaxMemoryMB` bytes at the same time.
- **TTL** applies to cache entries only. An expired entry is re-read from the
  store. `0` means "no expiry". A cached entry never outlives the stored value's
  remaining `ttl` or `cacheTTL`, whichever is shorter, so a write from another
  instance is picked up within `cacheTTL`.
- An entry larger than the whole memory budget is not cached at all.
- `cacheTTL` is checked on read and swept in the background.

```js
const { QuantumDB } = require('qd.db');

async function main() {
  const db = new QuantumDB('./cache.sqlite', { batch: false, cacheTTL: 30 });
  await db.set('k', 'value');

  console.log(await db.get('k'));
  console.log(db.getStats().cache.hits);

  await new Promise(resolve => setTimeout(resolve, 60));
  console.log(db.getStats().cache.expirations);
  console.log(await db.get('k'));

  await db.destroy();
}

main();
```

---

## Batching

With `batch: true` (the default), `set`, `push`, `pull`, `add` and `subtract`
queue their write and return when the batch containing them has been written.
A queued write is visible to `get`, `has` and `add` immediately, so a caller
always sees its own writes. `delete`, `bulkSet`, `bulkDelete`, `clear`, `getAll`,
`findKeys`, `startsWith`, `stream`, `query`, `transaction`, `backup` and
`restore` flush the queue first, so the last call wins.

A write that cannot get exclusive access to the file within `timeout` fails with
`TimeoutError` before it starts, so a rejected write never lands. A write that
has started always finishes and reports its real outcome. `transaction()` and
`restore()` report that `TimeoutError` unchanged instead of wrapping it in a
`TransactionError` or `ReadError`.

Read-modify-write helpers (`add`, `subtract`, `push`, `pull`) serialise per key,
so `Promise.all([db.add('n', 1), db.add('n', 1)])` really adds two.

```js
const { QuantumDB } = require('qd.db');

async function main() {
  const db = new QuantumDB('./batch.sqlite', { batchSize: 100, batchDelay: 10 });

  await Promise.all([db.add('n', 1), db.add('n', 1), db.add('n', 1)]);
  console.log(await db.get('n'));

  db.set('later', 'queued');
  console.log(await db.has('later'));
  await db.flush();
  console.log(await db.get('later'));

  await db.destroy();
}

main();
```

---

## Transactions

SQLite only. The callback receives a `tx` object with `get`, `set` and `delete`;
calling `db.*` inside the callback joins the same transaction. A throw rolls
everything back, restores the cache to its pre-transaction state and emits no
watcher events. `transaction()` answers whatever the callback returned. A `transaction()` started inside another one joins it. A `db.*` call made from
outside the callback waits for the transaction to finish instead of joining it,
so unrelated work is never committed or rolled back with it, and a read from
outside never sees uncommitted data.

```js
const { QuantumDB } = require('qd.db');

async function main() {
  const db = new QuantumDB('./transaction.sqlite', { batch: false });
  await db.set('account:1', 100);
  await db.set('account:2', 50);

  await db.transaction(async (tx) => {
    const from = await tx.get('account:1');
    const to = await tx.get('account:2');
    tx.set('account:1', from - 30);
    tx.set('account:2', to + 30);
  });
  console.log(await db.get('account:1'), await db.get('account:2'));

  try {
    await db.transaction(async (tx) => {
      tx.set('account:1', 0);
      throw new Error('transfer rejected');
    });
  } catch (error) {
    console.log(error.name, error.message);
  }
  console.log(await db.get('account:1'));

  await db.destroy();
}

main();
```

---

## Watchers and events

`watch(pattern, callback)` takes an exact key, a `*` wildcard or a `RegExp`, and
returns an id for `unwatch(id)`, which answers `true` when that watcher existed. `on(event, callback)` listens to every event of
one type; `off(event, callback)` removes it.

Event types: `set`, `delete`, `push`, `pull`, `add`, `subtract`, `clear`.

A watcher also sees writes made by another process on the same file. Every change
is recorded in the `changes` table, and while at least one watcher or listener
exists the instance checks the file's `data_version` every 250 ms; a change made
elsewhere is then delivered with its event and key. An event that came from
another process carries no `value` or `oldValue`, and the check costs one pragma
per interval, so it stops as soon as the last watcher or listener is removed.

Every write records a row in `changes`, which is how another process finds it, so
a write costs one extra insert; the table keeps the last 1000 changes.

- Watchers and `on()` listeners receive the same `{ event, key, value, oldValue, timestamp }`.
- A callback that throws is reported and counted; after 10 errors the watcher is
  disabled. A throwing callback never fails the write that triggered it.
- Up to 1000 watchers per instance; each is rate limited to 1000 calls per
  second.
- Events raised inside a transaction are emitted after the commit.
- A `RegExp` with the `g` or `y` flag is handled as if it had neither, so it
  matches every key.

```js
const { QuantumDB } = require('qd.db');

async function main() {
  const db = new QuantumDB('./watch.sqlite', { batch: false });

  const id = db.watch('user:*', (event) => {
    console.log(event.event, event.key, event.value);
  });
  db.on('delete', (event) => console.log('deleted', event.key));

  await db.set('user:1', { name: 'Ahmed' });
  await db.set('other:1', 1);
  await db.delete('user:1');

  db.unwatch(id);
  console.log(db.getStats().watchers);

  await db.destroy();
}

main();
```

---

## Query builder

```text
db.query()
  .prefix('user:')          // key prefix, case sensitive, taken literally
  .keyMatches(/^user:\d+$/) // key RegExp
  .where('age', '>=', 18)   // field filter, dot paths allowed
  .sort('age', 'desc')      // 'asc' (default) or 'desc'
  .offset(10)
  .limit(10)
  .select(['name', 'age'])
  .whereMultiple([{ field: 'age', operator: '>=', value: 18 }])
  .get();                   // also: count(), first(), exists(), pluck(field)
```

`get()` answers `{ key, value }` rows, `count()` a number, `first()` the first row
or `null`, `exists()` a boolean and `pluck(field)` the values of one field.
`whereMultiple(conditions)` adds several `{ field, operator, value }` filters at
once and validates each one the same way `where()` does.

Operators: `=`, `==`, `!=`, `>`, `>=`, `<`, `<=`, `contains`, `startsWith`,
`endsWith`, `in`, `notIn`. `in` and `notIn` require an array.

Results: a plain object is spread as `{ key, ...value }`, so a stored field named
`key` replaces the row key. Every other storable type comes back as
`{ key, value }` with the value in its real type: an array, `Date`, `Buffer`,
`Set`, `Map`, `RegExp`, typed array, `BigInt`, `Error`, `null` and the primitives
all keep their type and are never spread.

`where` runs on the stored value, so it needs an object. A missing field never
matches `contains`, `startsWith` or `endsWith`. Field paths cannot walk into
`__proto__`, `constructor` or `prototype`.

When a query has a prefix and no field filters, the SQLite backend answers it
with SQL; anything else streams. Both paths give the same results.

```js
const { QuantumDB } = require('qd.db');

async function main() {
  const db = new QuantumDB('./query.sqlite', { batch: false });
  await db.bulkSet([
    { key: 'user:1', value: { name: 'Ahmed', age: 30, city: 'Cairo' } },
    { key: 'user:2', value: { name: 'Sara', age: 22, city: 'Giza' } },
    { key: 'user:3', value: { name: 'Omar', age: 17, city: 'Cairo' } }
  ]);

  console.log(await db.query().prefix('user:').where('age', '>=', 18).get());
  console.log(await db.query().prefix('user:').sort('age', 'desc').pluck('name'));
  console.log(await db.query().prefix('user:').select(['name']).get());
  console.log(await db.query().prefix('user:').count(), await db.query().prefix('user:').exists());
  console.log(await db.query().prefix('user:').sort('age').first());

  await db.destroy();
}

main();
```

---

## Backup and restore

| Method | Returns |
| --- | --- |
| `backup(path)` | `{ path, entries, timestamp, size }` |
| `restore(path, { merge, timeout })` | `{ entries, backupVersion, backupTimestamp, merged }` |
| `listBackups(dir)` | `[{ file, path, version, timestamp, entries, size }]` |

`backup()` creates missing directories, refuses to overwrite the database file
itself, and verifies its own output before renaming it into place.

`restore()` is exclusive: it takes the same place in the queue as `transaction()`,
so every other call waits for it instead of running inside the transaction it
opens, and a restore that fails leaves both the file and the cache as they were.
It replaces everything unless `merge: true`, and reports it to watchers
as a `clear` followed by a `set` for every key it wrote. A merge restore writes
without clearing, so it reports only a `set` for each key it took from the
backup, and nothing for the keys it left alone; those events come from the keys
the restore itself wrote, so they are reported whether or not the backup file is
still readable afterwards. Restore events are not rate limited, so a watcher on
`*` sees every key of a large restore. The backup is validated
first: version, timestamp, entry count, and every key against the same rules as
`set()`. A malformed backup leaves the database untouched. Files over 100 MB are
parsed incrementally inside one transaction, and both the parse and the walk that
reports the restore to watchers work in pages of at most 8 MB, or one value when
a single value is larger than that, so memory there stays proportional to one
page plus the largest single value. A file of 100 MB or less is read whole, so
memory for it is proportional to the file.

`timeout` (300000 ms by default) is a deadline the restore checks as it reads.
A restore that runs past it stops, rolls back and leaves the database exactly as
it was; nothing is restored in the background and the connection is left clean.

`listBackups()` reads only the header of each file and skips anything that is not
a backup.

```js
const { QuantumDB } = require('qd.db');

async function main() {
  const db = new QuantumDB('./backup.sqlite', { batch: false });
  await db.set('user:1', { name: 'Ahmed', born: new Date('2000-01-01T00:00:00.000Z') });

  const made = await db.backup('./backup.json');
  console.log(made.entries, made.path.endsWith('backup.json'));

  await db.clear();
  const restored = await db.restore('./backup.json');
  console.log(restored.entries, (await db.get('user:1')).born instanceof Date);

  console.log((await db.listBackups('.')).length);

  await db.destroy();
}

main();
```

---

## Errors

Every error is an `Error` with a stable `name`. They are exported by name and
under `Errors`.

| Name | Thrown when |
| --- | --- |
| `InvalidKey` | Empty key, key over 256 characters, reserved name, quotes, slashes, `;`, control characters, unpaired surrogate, non-character code points, non-NFC text |
| `InvalidValue` | `undefined`, a function or a symbol |
| `ReadError` | A read failed, a stored row is not valid, or a backup is malformed |
| `WriteError` | A write failed, a value could not be encoded, or a backup could not be written |
| `NotArrayError` | `push` or `pull` on a value that is not an array |
| `InvalidNumberError` | `add` or `subtract` on a non-number, or a non-finite amount |
| `TransactionError` | Transactions on the JSON backend, the callback threw (the original error is kept as `cause`), or `restore()`/`destroy()` was called inside a transaction |
| `TimeoutError` | An operation could not get exclusive access to the file within `timeout` |

Messages never contain an absolute path: they are reduced to a basename.

```js
const { QuantumDB, InvalidKey, Errors } = require('qd.db');

async function main() {
  const db = new QuantumDB('./errors.sqlite', { batch: false });

  try {
    await db.set('', 'value');
  } catch (error) {
    console.log(error.name, error.message);
    console.log(error instanceof InvalidKey, error instanceof Errors.InvalidKey);
  }

  await db.set('k', 'text');
  try {
    await db.add('k', 1);
  } catch (error) {
    console.log(error.name);
  }

  await db.destroy();
}

main();
```

---

## Limits

| Limit | Value |
| --- | --- |
| Key length | 256 characters |
| Key characters | No `"`, `'`, `;`, `\`, `/`, control characters, unpaired surrogates, or non-characters (`U+FDD0`–`U+FDEF`, `U+FFFE`, `U+FFFF`) |
| Reserved keys | `__proto__`, `constructor`, `prototype` |
| JSON file size | 1024 MB by default |
| Watchers | 1000 per instance |
| Watcher calls | 1000 per second each |
| Watcher errors | 10, then the watcher is disabled |
| Cache | 1000 entries and 100 MB by default |
| Batch queue | 100 × `batchSize` pending writes |
| Statement cache | 64 prepared statements |
| Change log | The 1000 most recent changes |

---

## Benchmarks

Measured on Node 22.23.5, Linux x64, every file on a local disk, one instance
opened with `batch: false` and `cacheSize: 5000`, over 5000 keys. "Rows" is how
many rows one call reads or writes. The file holds 17050 rows by the time the
stream, backup and restore rows run, and that is the sum of the rows above them:
5000 from the first row, 50 distinct keys from the `add` row, 10000 from
`bulkSet` and 2000 from the transaction.

| Benchmark | Calls | Rows | ms | ms/call |
| --- | --- | --- | --- | --- |
| set (sequential) | 5000 | 5000 | 164.91 | 0.033 |
| get (cache hit) | 20000 | 20000 | 24.20 | 0.001 |
| get (cold cache) | 20000 | 20000 | 90.82 | 0.005 |
| query (prefix + where, limit 20) | 200 | 20 | 22.24 | 0.111 |
| query (prefix only, SQL path, limit 20) | 200 | 20 | 14.91 | 0.075 |
| query (prefix + where, all matches) | 20 | 3750 | 199.51 | 9.976 |
| query (count, prefix only) | 200 | 5000 | 1492.21 | 7.461 |
| add (read-modify-write, 50 keys) | 2000 | 2000 | 63.70 | 0.032 |
| bulkSet (1000 per call) | 10 | 10000 | 137.10 | 13.710 |
| transaction (100 writes) | 20 | 2000 | 27.79 | 1.389 |
| stream (read all) | 5 | 17050 | 201.45 | 40.291 |
| backup | 3 | 17050 | 426.16 | 142.054 |
| restore | 3 | 17050 | 382.05 | 127.351 |

A query with a `limit` stops as soon as it has that many rows, which is why the
two `limit 20` rows cost 0.1 ms while the same filter over all 3750 matches costs
about 10 ms, and why `count()` costs about 7.5 ms: it reads every row.

The cost of a write is per call, and it depends on the filesystem the database
sits on. The same protocol, 5000 awaited calls, on two volumes of one machine:

| Path | Local disk (ms/call) | Network volume (ms/call) | Volume multiplier |
| --- | --- | --- | --- |
| raw better-sqlite3, autocommit insert | 0.0059 | 0.1481 | 25.1x |
| the same insert through `sql()` | 0.0185 | 0.2390 | 12.9x |
| `set()` | 0.0300 | 0.4260 | 14.2x |

The volume moves every one of them, the raw driver included, by 25.1, 12.9 and
14.2 times. Over the raw driver, the package's own path costs 3.1 times for
`sql()` and 5.1 times for `set()` on a local disk, and 1.6 times and 2.9 times on
the network volume. That path is argument validation, the serializer, the
prepared-statement cache, the cache update and, for `set()`, the change-log insert
that lets another process see the write, with a transaction around each call.
Batching is what removes the per-call cost: with `batch: false` an awaited `set()`
is one transaction per key, while the default `batch: true` groups writes and
waits up to `batchDelay` for the group to fill.

## Migration from 6.4.x

Behaviour changes in 6.5.0:

1. **Values are copied, not shared.** `set()` snapshots the value it is given and
   `get()` returns a copy, so mutating either one no longer changes what the
   cache or the file holds. Before, the same instance could answer the same key
   two different ways, and a batched write could store a value that had been
   changed after `set()` was called.
2. **A transaction no longer absorbs unrelated work.** A call made from outside
   the callback waits for the transaction to finish instead of joining it, so it
   can no longer be rolled back with it, and a read from outside cannot see
   uncommitted data. A `transaction()` started from outside also queues instead
   of joining.
3. **`restore()` honours its timeout by stopping, not by giving up on it.** The
   restore now checks its deadline as it reads, rolls back and leaves the
   database untouched. Before, a timed-out restore kept running in the
   background with the transaction open, and every later write joined it.
4. **`timeout` bounds waiting, not working.** It is how long an operation waits
   for exclusive access to the file; a write that has started is never reported
   as failed while it lands. `operationTimeout` now logs a slow batch flush
   instead of rejecting writes that were already committed.
5. **A query prefix is literal.** `prefix()` accepts `_`, `%` and `\` and matches
   them as characters instead of refusing the prefix.
6. **Values can expire.** `set(key, value, { ttl })` writes an expiry into the
   file, so every reader and every process stops seeing the value at the same
   moment. The SQLite file gains an `expires` column.
7. **The file records its format.** `PRAGMA user_version` is 3. An older file is
   migrated on open; a newer one is refused instead of being misread.
8. **There is a raw SQL escape hatch and a statement cache.** `sql(query, params)`
   runs your own statement on the same connection, and statements are prepared
   once and kept in a bounded cache instead of being compiled on every call.
9. **Watchers see other processes.** A change made by another process on the
   same file is delivered to a local watcher, and `add()`/`subtract()` run inside
   an immediate transaction so two processes cannot lose an increment.
10. **A nested value keeps its type.** Types are preserved at any depth, not only
   when the whole value is a `Date`, `Set` or `Buffer`. A nested `undefined` now
   survives being stored instead of being dropped, a nested `BigInt` is stored
   instead of failing, and `__type` is reserved at every level. Backups written
   by 6.4.x still restore: values with no markers read back unchanged.

## Migration from 6.2.x

The data files are unchanged: no migration step, and a database written by 6.2.x
opens as is.

Two behaviour changes:

1. `push()` on a value that is not an array throws `NotArrayError` on both the
   batched and the non-batched path. Before, it threw on one path and silently
   replaced the stored value on the other.
2. Using a database after `destroy()` throws instead of quietly reopening it.

Everything else is a fix. See `CHANGELOG.md` for the full list.

---

## License

MIT. See `LICENSE`.

---

<p align="center">
  <strong>Built with ❤️ by Quantum Developers</strong>
</p>
