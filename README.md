<p align="center">
  <img src="https://i.imgur.com/lWWDq2M.png" alt="QuantumDB Logo" width="350">
</p>

<h1 align="center">QuantumDB 6.4.x</h1>

[![npm version](https://img.shields.io/npm/v/qd.db.svg)](https://www.npmjs.com/package/qd.db)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen)](https://nodejs.org/)

A key-value store for Node.js with two backends: a JSON file for small data and
SQLite for everything else. It adds a cache, write batching, transactions, a
query builder, watchers, and backup/restore on top of that store.

Every example on this page is executed against the package as part of the build;
the output shown is real.

---

## Two builds, same code

| Version | Install | better-sqlite3 | write-file-atomic | Node |
| --- | --- | --- | --- | --- |
| 6.4.x (current) | `npm install qd.db` | `^13.2.0` | `^8.0.0` | `>= 22` |
| 6.3.x (legacy) | `npm install qd.db@legacy` | `^11.9.1` | `^5.0.1` | `>= 18` |

The source, the API and the fixes are identical. Only the dependency set and the
Node floor differ. Node 18 and 20 are end-of-life; the legacy build exists for
projects that cannot move yet.

---

## Install

```bash
npm install qd.db
```

```js
const { QuantumDB } = require('qd.db');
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
(no output)
```

---

## Storage formats

### SQLite backend (`*.db`, `*.sqlite`, any extension except `.json`)

One table, created on first open:

```sql
CREATE TABLE IF NOT EXISTS data (key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX IF NOT EXISTS idx_key ON data(key);
```

`value` is a JSON document produced by the type-preserving serializer, so
`Date`, `RegExp`, `Set`, `Map`, `Buffer`, `DataView`, typed arrays, `BigInt`,
`NaN`, `±Infinity`, `Error` and `null` all come back as the same type.
WAL journaling is on by default.

### JSON backend (`*.json`)

A single JSON object of key to value, written atomically through a temporary
file. Values are stored as plain JSON, exactly as you passed them: a `Date`
becomes an ISO string, a `Set` becomes `{}`. Use the SQLite backend if you need
types back. The whole file is read on every operation, so this backend is for
small data only; the default ceiling is 1024 MB (`maxFileSizeMb`).

Writes to the JSON backend are serialised inside a process, so two overlapping
`set()` calls cannot lose one another.

### Backup format

```json
{
  "version": "6.4.0",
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
backend; every other allowed extension (`.db`, `.sqlite`, or none) selects
SQLite. Any other extension throws.

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `cache` | boolean | `true` | Enable the in-memory cache |
| `cacheSize` | integer ≥ 1 | `1000` | Maximum cached entries |
| `cacheTTL` | integer ≥ 0 | `0` | Cache entry lifetime in ms (`0` = no expiry) |
| `cacheMaxMemoryMB` | number > 0 | `100` | Cache memory budget |
| `batch` | boolean | `true` | Queue writes and flush them in groups |
| `batchSize` | integer ≥ 1 | `100` | Writes per flush |
| `batchDelay` | number ≥ 0 | `50` | Longest a queued write waits, in ms |
| `operationTimeout` | integer ≥ 1 | `30000` | Timeout for one batch flush, in ms |
| `keepConnectionOpen` | boolean | `true` | Keep the SQLite handle open between calls |
| `timeout` | integer ≥ 1 | `5000` | Timeout for one storage operation, in ms |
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
| `set(key, value)` | `undefined` | Validates before the write is queued |
| `delete(key)` | `undefined` | Deleting a missing key is not an error |
| `has(key)` | `boolean` | Sees queued writes |
| `getAll()` | `{ key, value }[]` | Flushes the queue first |
| `clear()` | `undefined` | Empties the store and the cache |
| `push(key, value)` | `undefined` | Appends to an array; `NotArrayError` if the key holds a non-array |
| `pull(key, value)` | `undefined` | Removes every strictly-equal match |
| `add(key, amount = 1)` | the new number | Creates the key at `0` when missing |
| `subtract(key, amount = 1)` | the new number | Same rules as `add` |
| `bulkSet(entries)` | `undefined` | `[{ key, value }]`, all or nothing |
| `bulkDelete(keys)` | `undefined` | `string[]` |
| `findKeys(pattern)` | `string[]` | Takes a `RegExp` |
| `startsWith(prefix)` | `string[]` | Prefix match |
| `stream()` | async iterator | `{ key, value }`, paged, safe to write while reading |
| `flush()` | `undefined` | Writes anything queued |
| `warmCache(patterns?)` | `undefined` | Preloads the cache |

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

### Cache and statistics

| Method | Returns | Notes |
| --- | --- | --- |
| `getStats()` | object | Counters, cache stats, queue size, watcher count, timings |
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

`destroy({ flush = true })` flushes, closes and clears everything. Calling it
twice is a no-op. Every other method throws `Database has been destroyed` after
it, which is a change from 6.2.x where the next call quietly reopened the file.

---

## Cache

The cache is per `QuantumDB` instance and in memory only. Two instances on the
same file do not share it, so a write through one is not visible in the other's
cache until the entry expires or is evicted.

- **Eviction** is least-recently-used, bounded by `cacheSize` entries and
  `cacheMaxMemoryMB` bytes at the same time.
- **TTL** applies to cache entries only. An expired entry is re-read from the
  store; the stored value never expires. `0` means "no expiry".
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
watcher events. A `transaction()` started inside another one joins it.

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
returns an id for `unwatch(id)`. `on(event, callback)` listens to every event of
one type; `off(event, callback)` removes it.

Event types: `set`, `delete`, `push`, `pull`, `add`, `subtract`, `clear`.

- Callbacks receive `{ event, key, value, oldValue, timestamp }`.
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
  .prefix('user:')          // key prefix, case sensitive
  .keyMatches(/^user:\d+$/) // key RegExp
  .where('age', '>=', 18)   // field filter, dot paths allowed
  .sort('age', 'desc')      // 'asc' (default) or 'desc'
  .offset(10)
  .limit(10)
  .select(['name', 'age'])
  .get();                   // also: count(), first(), exists(), pluck(field)
```

Operators: `=`, `==`, `!=`, `>`, `>=`, `<`, `<=`, `contains`, `startsWith`,
`endsWith`, `in`, `notIn`. `in` and `notIn` require an array.

Results: an object value is spread as `{ key, ...value }`; a primitive or array
becomes `{ key, value }`. Because of the spread, a stored field named `key`
replaces the row key.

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

`restore()` replaces everything unless `merge: true`. The backup is validated
first: version, timestamp, entry count, and every key against the same rules as
`set()`. A malformed backup leaves the database untouched. Files over 100 MB are
parsed incrementally inside one transaction, so memory stays proportional to the
largest single value rather than the whole file. `timeout` defaults to 300000 ms.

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
| `InvalidKey` | Empty key, key over 256 characters, reserved name, quotes, slashes, `;`, control characters, unpaired surrogate, non-NFC text |
| `InvalidValue` | `undefined`, a function or a symbol |
| `ReadError` | A read failed, a stored row is not valid, or a backup is malformed |
| `WriteError` | A write failed, a value could not be encoded, or a backup could not be written |
| `NotArrayError` | `push` or `pull` on a value that is not an array |
| `InvalidNumberError` | `add` or `subtract` on a non-number, or a non-finite amount |
| `TransactionError` | Transactions on the JSON backend, or the callback threw (the original error is kept as `cause`) |
| `TimeoutError` | One storage operation exceeded `timeout` |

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
| Key characters | No `"`, `'`, `;`, `\`, `/`, control characters, or unpaired surrogates |
| Reserved keys | `__proto__`, `constructor`, `prototype` |
| JSON file size | 1024 MB by default |
| Watchers | 1000 per instance |
| Watcher calls | 1000 per second each |
| Watcher errors | 10, then the watcher is disabled |
| Cache | 1000 entries and 100 MB by default |
| Batch queue | 100 × `batchSize` pending writes |

---

## Benchmarks

Measured with `bench/bench.js` on Node 22.23.5, Linux x64, 5000 keys, 20000 reads,
200 queries, cache size 5000. Numbers from one machine; run `npm run bench` to
measure yours.

| Benchmark | Ops | ms | ops/sec |
| --- | --- | --- | --- |
| set (sequential) | 5000 | 356.14 | 14,039 |
| get (cache miss then hit) | 20000 | 41.5 | 481,939 |
| get (cold cache) | 20000 | 599.77 | 33,346 |
| query (prefix + where) | 200 | 37.25 | 5,370 |
| query (prefix only, SQL path) | 200 | 25.08 | 7,974 |
| query (count) | 200 | 2297.13 | 87 |
| add (read-modify-write) | 2000 | 102.21 | 19,568 |
| bulkSet (1000 entries per call) | 10 | 77.05 | 130 |
| transaction (100 writes) | 20 | 11.58 | 1,727 |
| stream (read all) | 5 | 202.71 | 25 |
| backup | 3 | 461.46 | 7 |
| restore | 3 | 311.07 | 10 |

---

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

## Testing

```bash
npm test              # 222 tests
npm run adversarial   # 511 hostile attempts, writes adversarial/attempts.log
npm run bench         # throughput table
```

Round two adds a differential run against a plain-JS model, crash consistency
(SIGKILL at random moments), multi-process concurrency, databases with foreign
schemas, mutation testing of the suite and a one-million-operation soak. Those
live in `round2/` and run with `node round2/run.js`.

---

## License

MIT. See `LICENSE`.

---

<p align="center">
  <strong>Built with ❤️ by Quantum Developers</strong>
</p>
