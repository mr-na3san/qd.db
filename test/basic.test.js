'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { QuantumDB } = require('../src/index.js');
const { withSQLite, withJSON, rejects, makeDir, rm } = require('./helpers');

describe('basic operations', () => {
  test('set/get round-trips primitives, objects and arrays', async () => {
    await withSQLite({ batch: false }, async db => {
      const samples = {
        'k:string': 'hello',
        'k:number': 42,
        'k:float': 1.5,
        'k:true': true,
        'k:false': false,
        'k:null': null,
        'k:object': { a: 1, b: { c: [1, 2, 3] } },
        'k:array': [1, 'two', { three: 3 }],
        'k:empty-object': {},
        'k:empty-array': [],
        'k:unicode': 'مرحبا بالعالم 🚀',
        'k:long': 'x'.repeat(10000)
      };

      for (const [key, value] of Object.entries(samples)) {
        await db.set(key, value);
      }

      for (const [key, value] of Object.entries(samples)) {
        assert.deepStrictEqual(await db.get(key), value, `round trip for ${key}`);
      }
    });
  });

  test('set/get round-trips every supported special type', async () => {
    await withSQLite({ batch: false }, async db => {
      const date = new Date('2021-05-06T07:08:09.123Z');
      const regex = /ab+c/gi;
      const set = new Set(['a', 'b']);
      const map = new Map([['k', { nested: true }]]);
      const buffer = Buffer.from('binary data');
      const typed = new Uint16Array([1, 2, 3]);
      const view = new DataView(new ArrayBuffer(4));
      const big = 9007199254740993n;
      const error = new Error('boom');

      await db.set('date', date);
      await db.set('regex', regex);
      await db.set('set', set);
      await db.set('map', map);
      await db.set('buffer', buffer);
      await db.set('typed', typed);
      await db.set('view', view);
      await db.set('big', big);
      await db.set('nan', NaN);
      await db.set('inf', Infinity);
      await db.set('-inf', -Infinity);
      await db.set('error', error);

      assert.ok((await db.get('date')) instanceof Date);
      assert.strictEqual((await db.get('date')).toISOString(), date.toISOString());
      assert.ok((await db.get('regex')) instanceof RegExp);
      assert.strictEqual((await db.get('regex')).source, 'ab+c');
      assert.deepStrictEqual([...(await db.get('set'))], ['a', 'b']);
      assert.deepStrictEqual([...(await db.get('map')).entries()], [['k', { nested: true }]]);
      assert.ok(Buffer.isBuffer(await db.get('buffer')));
      assert.strictEqual((await db.get('buffer')).toString(), 'binary data');
      assert.ok((await db.get('typed')) instanceof Uint16Array);
      assert.deepStrictEqual([...(await db.get('typed'))], [1, 2, 3]);
      assert.ok((await db.get('view')) instanceof DataView);
      assert.strictEqual(await db.get('big'), big);
      assert.ok(Number.isNaN(await db.get('nan')));
      assert.strictEqual(await db.get('inf'), Infinity);
      assert.strictEqual(await db.get('-inf'), -Infinity);
      assert.strictEqual((await db.get('error')).message, 'boom');
    });
  });

  test('get returns the default value for a missing key', async () => {
    await withSQLite({ batch: false }, async db => {
      assert.strictEqual(await db.get('missing'), undefined);
      assert.strictEqual(await db.get('missing', 0), 0);
      assert.deepStrictEqual(await db.get('missing', { a: 1 }), { a: 1 });
      await db.set('present', null);
      assert.strictEqual(await db.get('present', 'fallback'), null);
    });
  });

  test('has, delete and clear behave', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a', 1);
      assert.strictEqual(await db.has('a'), true);
      assert.strictEqual(await db.has('b'), false);

      await db.delete('a');
      assert.strictEqual(await db.has('a'), false);
      assert.strictEqual(await db.get('a'), undefined);

      await db.set('a', 1);
      await db.set('b', 2);
      await db.clear();
      assert.deepStrictEqual(await db.getAll(), []);
      assert.strictEqual(await db.has('a'), false);
    });
  });

  test('delete of a missing key is not an error', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.delete('never-existed');
      assert.strictEqual(await db.get('never-existed'), undefined);
    });
  });

  test('getAll returns every entry with its key', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('one', 1);
      await db.set('two', { a: 2 });
      const all = await db.getAll();
      assert.strictEqual(all.length, 2);
      const map = new Map(all.map(entry => [entry.key, entry.value]));
      assert.strictEqual(map.get('one'), 1);
      assert.deepStrictEqual(map.get('two'), { a: 2 });
    });
  });

  test('bulkSet and bulkDelete', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.bulkSet([
        { key: 'user:1', value: { name: 'A' } },
        { key: 'user:2', value: { name: 'B' } },
        { key: 'user:3', value: { name: 'C' } }
      ]);
      assert.deepStrictEqual(await db.get('user:2'), { name: 'B' });

      await db.bulkDelete(['user:1', 'user:2']);
      assert.strictEqual(await db.has('user:1'), false);
      assert.strictEqual(await db.has('user:3'), true);
    });
  });

  test('bulkSet replaces entries that already exist', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('k', 'old');
      await db.bulkSet([{ key: 'k', value: 'new' }]);
      assert.strictEqual(await db.get('k'), 'new');
    });
  });

  test('findKeys and startsWith', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('user:1', 1);
      await db.set('user:2', 2);
      await db.set('config:1', 3);

      assert.deepStrictEqual((await db.findKeys(/^user:/)).sort(), ['user:1', 'user:2']);
      assert.deepStrictEqual((await db.startsWith('user:')).sort(), ['user:1', 'user:2']);
      assert.deepStrictEqual(await db.startsWith('nope:'), []);
    });
  });

  test('a global RegExp does not skip matches', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a:1', 1);
      await db.set('a:2', 2);
      await db.set('a:3', 3);
      assert.strictEqual((await db.findKeys(/^a:/g)).length, 3);
    });
  });

  test('stream yields every entry and tolerates writes inside the loop', async () => {
    await withSQLite({ batch: false }, async db => {
      for (let i = 0; i < 20; i++) {
        await db.set(`k${i}`, i);
      }

      const seen = [];
      for await (const { key, value } of db.stream()) {
        seen.push(key);
        await db.set(key, value + 1);
      }

      assert.strictEqual(seen.length, 20);
      assert.strictEqual(await db.get('k0'), 1);
      assert.strictEqual(await db.get('k19'), 20);
    });
  });

  test('stream reads more rows than one page', async () => {
    await withSQLite({ batch: false }, async db => {
      const entries = [];
      for (let i = 0; i < 1200; i++) {
        entries.push({ key: `key:${String(i).padStart(5, '0')}`, value: i });
      }
      await db.bulkSet(entries);

      let count = 0;
      let sum = 0;
      for await (const { value } of db.stream()) {
        count++;
        sum += value;
      }
      assert.strictEqual(count, 1200);
      assert.strictEqual(sum, (1199 * 1200) / 2);
    });
  });

  test('array operations', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.push('todos', 'milk');
      await db.push('todos', 'eggs');
      assert.deepStrictEqual(await db.get('todos'), ['milk', 'eggs']);

      await db.pull('todos', 'milk');
      assert.deepStrictEqual(await db.get('todos'), ['eggs']);
    });
  });

  test('number operations', async () => {
    await withSQLite({ batch: false }, async db => {
      assert.strictEqual(await db.add('counter'), 1);
      assert.strictEqual(await db.add('counter', 5), 6);
      assert.strictEqual(await db.subtract('counter', 2), 4);
      assert.strictEqual(await db.get('counter'), 4);
      assert.strictEqual(await db.add('negative', -3), -3);
    });
  });

  test('JSON backend supports the same basic API', async () => {
    await withJSON({ batch: false }, async db => {
      await db.set('user', { name: 'Ahmed', age: 25 });
      assert.deepStrictEqual(await db.get('user'), { name: 'Ahmed', age: 25 });

      await db.push('list', 1);
      await db.push('list', 2);
      assert.deepStrictEqual(await db.get('list'), [1, 2]);

      assert.strictEqual(await db.add('n', 2), 2);
      assert.strictEqual((await db.getAll()).length, 3);

      await db.delete('user');
      assert.strictEqual(await db.has('user'), false);
    });
  });

  test('JSON backend keeps the file human readable', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'readable.json');
      const db = new QuantumDB(file, { batch: false });
      await db.set('user:1', { name: 'A' });
      await db.destroy();

      const raw = fs.readFileSync(file, 'utf8');
      assert.ok(raw.includes('"user:1"'));
      assert.ok(raw.includes('\n'));
      JSON.parse(raw);
    } finally {
      rm(dir);
    }
  });

  test('the file is created with owner-only permissions', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'perms.sqlite');
      const db = new QuantumDB(file, { batch: false });
      await db.set('k', 1);
      await db.destroy();

      if (process.platform !== 'win32') {
        const mode = fs.statSync(file).mode & 0o777;
        assert.strictEqual(mode, 0o600);
      }
    } finally {
      rm(dir);
    }
  });

  test('data survives reopening the database', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'persist.sqlite');
      const first = new QuantumDB(file, { batch: false });
      await first.set('k', { v: 1 });
      await first.destroy();

      const second = new QuantumDB(file, { batch: false });
      assert.deepStrictEqual(await second.get('k'), { v: 1 });
      await second.destroy();
    } finally {
      rm(dir);
    }
  });

  test('the extension decides the backend, case-insensitively', async () => {
    const dir = makeDir();
    try {
      for (const name of ['a.JSON', 'b.Json']) {
        const db = new QuantumDB(path.join(dir, name), { batch: false });
        assert.strictEqual(db.db.isJSON, true, `${name} should use the JSON backend`);
        await db.set('k', 1);
        await db.destroy();
        const raw = fs.readFileSync(path.join(dir, name), 'utf8');
        assert.ok(raw.trim().startsWith('{'), `${name} should contain JSON`);
      }
    } finally {
      rm(dir);
    }
  });

  test('a filename containing a colon is accepted on POSIX', async () => {
    if (process.platform === 'win32') return;
    const dir = makeDir();
    try {
      const db = new QuantumDB(path.join(dir, 'data:1.sqlite'), { batch: false });
      await db.set('k', 1);
      assert.strictEqual(await db.get('k'), 1);
      await db.destroy();
    } finally {
      rm(dir);
    }
  });

  test('getStats reports counters and the documented shape', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a', 1);
      await db.get('a');
      await db.delete('a');

      const stats = db.getStats();
      assert.strictEqual(typeof stats.reads, 'number');
      assert.strictEqual(typeof stats.writes, 'number');
      assert.strictEqual(typeof stats.deletes, 'number');
      assert.strictEqual(stats.reads > 0, true);
      assert.strictEqual(stats.writes > 0, true);
      assert.strictEqual(stats.deletes > 0, true);
      assert.match(stats.uptime, /^\d+s$/);
      assert.strictEqual(typeof stats.cache.hitRate, 'string');
      assert.strictEqual(typeof stats.performance.avgReadTimeMs, 'number');
      assert.strictEqual(typeof stats.throughput.readsPerSecond, 'string');
      assert.strictEqual(stats.batchQueue, 0);
      assert.strictEqual(stats.watchers, 0);
    });
  });

  test('getStats counts errors that actually happened', async () => {
    await withSQLite({ batch: false }, async db => {
      assert.strictEqual(db.getStats().errors, 0);
      await rejects(db.set('', 1), 'InvalidKey');
      // Validation errors happen before the storage layer, so they are not
      // storage failures; the counter tracks storage errors only.
      assert.strictEqual(db.getStats().errors, 0);
    });
  });

  test('resetStats clears the counters', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a', 1);
      await db.get('a');
      db.resetStats();
      const stats = db.getStats();
      assert.strictEqual(stats.reads, 0);
      assert.strictEqual(stats.writes, 0);
      assert.strictEqual(stats.cache.hits, 0);
    });
  });

  test('clearCache keeps the data', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a', 1);
      db.clearCache();
      assert.strictEqual(await db.get('a'), 1);
      assert.strictEqual(db.getStats().cache.size, 1);
    });
  });

  test('destroy is idempotent and refuses further work', async () => {
    const dir = makeDir();
    try {
      const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batch: false });
      await db.set('k', 1);
      await db.destroy();
      await db.destroy();
      await assert.rejects(() => db.get('k'), /destroyed/);
      await assert.rejects(() => db.set('k', 2), /destroyed/);
      assert.throws(() => db.query(), /destroyed/);
    } finally {
      rm(dir);
    }
  });

  test('the constructor rejects unusable arguments', async () => {
    assert.throws(() => new QuantumDB(''), TypeError);
    assert.throws(() => new QuantumDB('   '), TypeError);
    assert.throws(() => new QuantumDB(42), TypeError);
    assert.throws(() => new QuantumDB('x'.repeat(256)), /255/);
    assert.throws(() => new QuantumDB('bad\u0000name.db'), /invalid characters/);
    assert.throws(() => new QuantumDB('data.txt'), /Unsupported file extension/);
    assert.throws(() => new QuantumDB('a.sqlite', null), TypeError);
    assert.throws(() => new QuantumDB('a.sqlite', { nope: 1 }), /Unknown options/);
    assert.throws(() => new QuantumDB('a.sqlite', { cacheSize: 0 }), TypeError);
    assert.throws(() => new QuantumDB('a.sqlite', { cacheTTL: -1 }), TypeError);
    assert.throws(() => new QuantumDB('a.sqlite', { batchSize: 1.5 }), TypeError);
    assert.throws(() => new QuantumDB('a.sqlite', { timeout: 0 }), TypeError);
    assert.throws(() => new QuantumDB('a.sqlite', { walMode: 'yes' }), TypeError);
  });

  test('options can be omitted entirely', async () => {
    const dir = makeDir();
    try {
      const db = new QuantumDB(path.join(dir, 'defaults.sqlite'));
      await db.set('k', 'v');
      assert.strictEqual(await db.get('k'), 'v');
      await db.destroy();
    } finally {
      rm(dir);
    }
  });
});

describe('batching', () => {
  test('queued writes are visible to a following read', async () => {
    await withSQLite({}, async db => {
      const pending = db.set('k', 1);
      assert.strictEqual(await db.has('k'), true);
      assert.strictEqual(await db.get('k'), 1);
      await pending;
      assert.strictEqual(await db.get('k'), 1);
    });
  });

  test('batched writes all land', async () => {
    await withSQLite({ batchSize: 10, batchDelay: 5 }, async db => {
      const writes = [];
      for (let i = 0; i < 250; i++) {
        writes.push(db.set(`k${i}`, i));
      }
      await Promise.all(writes);
      await db.flush();
      assert.strictEqual((await db.getAll()).length, 250);
      assert.strictEqual(await db.get('k249'), 249);
    });
  });

  test('flush persists without waiting for the delay', async () => {
    await withSQLite({ batchDelay: 60000 }, async db => {
      const pending = db.set('k', 'v');
      await db.flush();
      await pending;
      const other = new QuantumDB(db.db.filePath, { batch: false });
      assert.strictEqual(await other.get('k'), 'v');
      await other.destroy();
    });
  });

  test('a queued set cannot win over a later delete', async () => {
    await withSQLite({}, async db => {
      const setPromise = db.set('k', 'v');
      const deletePromise = db.delete('k');
      await Promise.all([setPromise, deletePromise]);
      await db.flush();
      assert.strictEqual(await db.get('k'), undefined);
    });
  });

  test('a queued set cannot win over a later bulkSet', async () => {
    await withSQLite({}, async db => {
      const setPromise = db.set('k', 'from-set');
      const bulkPromise = db.bulkSet([{ key: 'k', value: 'from-bulk' }]);
      await Promise.all([setPromise, bulkPromise]);
      await db.flush();
      assert.strictEqual(await db.get('k'), 'from-bulk');
    });
  });

  test('a queued set cannot win over a later clear', async () => {
    await withSQLite({}, async db => {
      const setPromise = db.set('k', 'v');
      const clearPromise = db.clear();
      await Promise.all([setPromise, clearPromise]);
      assert.deepStrictEqual(await db.getAll(), []);
    });
  });

  test('concurrent read-modify-write on one key does not lose updates', async () => {
    await withSQLite({}, async db => {
      await Promise.all([db.add('counter', 1), db.add('counter', 1), db.add('counter', 1)]);
      assert.strictEqual(await db.get('counter'), 3);

      await db.set('list', []);
      await Promise.all([db.push('list', 'a'), db.push('list', 'b'), db.push('list', 'c')]);
      assert.deepStrictEqual((await db.get('list')).sort(), ['a', 'b', 'c']);
    });
  });

  test('destroy without flushing rejects pending writes instead of hanging', async () => {
    const dir = makeDir();
    try {
      const db = new QuantumDB(path.join(dir, 'x.sqlite'), { batchDelay: 60000 });
      let outcome = 'pending';
      const promise = db.set('k', 1).then(
        () => { outcome = 'resolved'; },
        () => { outcome = 'rejected'; }
      );
      await new Promise(resolve => setTimeout(resolve, 10));
      await db.destroy({ flush: false });
      await promise;
      assert.strictEqual(outcome, 'rejected');
    } finally {
      rm(dir);
    }
  });

  test('batch validation runs before the write is queued', async () => {
    await withSQLite({}, async db => {
      await rejects(db.set('bad"key', 1), 'InvalidKey');
      await rejects(db.set('ok', undefined), 'InvalidValue');
      await rejects(db.set('ok', () => {}), 'InvalidValue');
      await rejects(db.set('', 1), 'InvalidKey');
      assert.deepStrictEqual(await db.getAll(), []);
    });
  });
});
