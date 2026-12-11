'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { withSQLite, withJSON, rejects, makeDir, rm, QuantumDB } = require('./helpers');
const BackupManager = require('../src/core/backup.js');

async function seed(db) {
  await db.bulkSet([
    { key: 'user:1', value: { name: 'Ahmed', age: 25 } },
    { key: 'user:2', value: { name: 'Sara', age: 30 } },
    { key: 'count', value: 7 },
    { key: 'flag', value: true },
    { key: 'nothing', value: null }
  ]);
}

describe('backup and restore', () => {
  test('a backup reports the documented metadata', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      await seed(db);
      const result = await db.backup(path.join(files.dir, 'out.json'));

      assert.strictEqual(path.isAbsolute(result.path), true);
      assert.strictEqual(result.entries, 5);
      assert.strictEqual(typeof result.timestamp, 'string');
      assert.strictEqual(isNaN(Date.parse(result.timestamp)), false);
      assert.strictEqual(result.size, fs.statSync(result.path).size);
      assert.ok(result.size > 0);
    });
  });

  test('a backup is valid JSON with version, timestamp, data and entries', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      await seed(db);
      const target = path.join(files.dir, 'meta.json');
      await db.backup(target);

      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      assert.strictEqual(typeof parsed.version, 'string');
      assert.match(parsed.version, /^\d+\.\d+\.\d+/);
      assert.strictEqual(parsed.entries, 5);
      assert.strictEqual(Object.keys(parsed.data).length, 5);
    });
  });

  test('the backup file is created with owner-only permissions', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      await db.set('k', 1);
      const target = path.join(files.dir, 'perms.json');
      await db.backup(target);
      if (process.platform !== 'win32') {
        assert.strictEqual(fs.statSync(target).mode & 0o777, 0o600);
      }
    });
  });

  test('backup then restore round-trips every supported type', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      const target = path.join(files.dir, 'types.json');
      await db.set('date', new Date('2022-02-03T04:05:06.789Z'));
      await db.set('set', new Set([1, 2]));
      await db.set('map', new Map([['a', 1]]));
      await db.set('buffer', Buffer.from('bytes'));
      await db.set('big', 123456789012345678901n);
      await db.set('nan', NaN);
      await db.set('inf', Infinity);
      await db.set('regex', /x/g);
      await db.set('typed', new Int32Array([4, 5]));
      await db.set('obj', { nested: { deep: [1, { two: 2 }] } });

      await db.backup(target);
      await db.clear();
      const result = await db.restore(target);
      assert.strictEqual(result.entries, 10);
      assert.strictEqual(result.merged, false);

      assert.strictEqual((await db.get('date')).toISOString(), '2022-02-03T04:05:06.789Z');
      assert.deepStrictEqual([...(await db.get('set'))], [1, 2]);
      assert.deepStrictEqual([...(await db.get('map')).entries()], [['a', 1]]);
      assert.strictEqual((await db.get('buffer')).toString(), 'bytes');
      assert.strictEqual(await db.get('big'), 123456789012345678901n);
      assert.ok(Number.isNaN(await db.get('nan')));
      assert.strictEqual(await db.get('inf'), Infinity);
      assert.strictEqual((await db.get('regex')).source, 'x');
      assert.deepStrictEqual([...(await db.get('typed'))], [4, 5]);
      assert.deepStrictEqual(await db.get('obj'), { nested: { deep: [1, { two: 2 }] } });
    });
  });

  test('a plain object that looks like a type marker survives a backup', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      const target = path.join(files.dir, 'marker.json');
      const value = { __type: 'Date', value: 'not a date' };
      await db.set('k', value);
      await db.backup(target);
      await db.clear();
      await db.restore(target);
      assert.deepStrictEqual(await db.get('k'), value);
    });
  });

  test('restore replaces everything by default and merges on request', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      const target = path.join(files.dir, 'merge.json');
      await db.set('a', 1);
      await db.set('b', 2);
      await db.backup(target);

      await db.set('c', 3);
      await db.set('a', 99);

      const replaced = await db.restore(target);
      assert.strictEqual(replaced.merged, false);
      assert.strictEqual(await db.get('a'), 1);
      assert.strictEqual(await db.get('c'), undefined);

      await db.set('c', 3);
      const merged = await db.restore(target, { merge: true });
      assert.strictEqual(merged.merged, true);
      assert.strictEqual(await db.get('a'), 1);
      assert.strictEqual(await db.get('c'), 3);
    });
  });

  test('restore clears the cache so reads are fresh', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      const target = path.join(files.dir, 'cache.json');
      await db.set('k', 'backup-value');
      await db.backup(target);
      await db.set('k', 'current-value');
      assert.strictEqual(await db.get('k'), 'current-value');

      await db.restore(target);
      assert.strictEqual(await db.get('k'), 'backup-value');
    });
  });

  test('the JSON backend backs up and restores', async () => {
    await withJSON({ batch: false }, async (db, files) => {
      const target = path.join(files.dir, 'json-backup.json');
      await db.set('a', { x: 1 });
      await db.set('b', [1, 2]);
      await db.backup(target);
      await db.clear();
      assert.deepStrictEqual(await db.getAll(), []);
      await db.restore(target);
      assert.deepStrictEqual(await db.get('a'), { x: 1 });
      assert.deepStrictEqual(await db.get('b'), [1, 2]);
    });
  });

  test('a backup of an empty database is still valid', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      const target = path.join(files.dir, 'empty.json');
      const result = await db.backup(target);
      assert.strictEqual(result.entries, 0);
      await db.set('after', 1);
      await db.restore(target);
      assert.deepStrictEqual(await db.getAll(), []);
    });
  });

  test('backup creates missing directories', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      await db.set('k', 1);
      const target = path.join(files.dir, 'a', 'b', 'c', 'nested.json');
      const result = await db.backup(target);
      assert.ok(fs.existsSync(result.path));
    });
  });

  test('queued writes are included in a backup', async () => {
    await withSQLite({}, async (db, files) => {
      const target = path.join(files.dir, 'queued.json');
      const pending = db.set('k', 'queued');
      const backupPromise = db.backup(target);
      await Promise.all([pending, backupPromise]);
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      assert.strictEqual(parsed.data.k, 'queued');
    });
  });

  test('a failed backup leaves no file at the target path', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      const target = path.join(files.dir, 'missing-dir-file.json');
      // The target is an existing directory, so the write cannot succeed.
      fs.mkdirSync(target);
      await rejects(db.backup(target), 'WriteError');
      assert.strictEqual(fs.statSync(target).isDirectory(), true);
      const leftovers = fs.readdirSync(files.dir).filter(name => name.includes('.tmp'));
      assert.deepStrictEqual(leftovers, []);
    });
  });

  test('backup rejects an unusable path', async () => {
    await withSQLite({ batch: false }, async db => {
      await rejects(db.backup(''), 'WriteError');
      await rejects(db.backup(null), 'WriteError');
      await rejects(db.backup(42), 'WriteError');
    });
  });

  test('restore rejects a missing or unusable file', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      await rejects(db.restore(path.join(files.dir, 'nope.json')), 'ReadError');
      await rejects(db.restore(files.dir), 'ReadError');
      await rejects(db.restore(''), 'ReadError');

      const empty = path.join(files.dir, 'empty-file.json');
      fs.writeFileSync(empty, '');
      await rejects(db.restore(empty), 'ReadError');
    });
  });

  test('restore rejects malformed backups without touching the data', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      await db.set('keep', 'me');

      const cases = {
        'not-json.json': 'this is not json',
        'no-version.json': JSON.stringify({ timestamp: new Date().toISOString(), data: {} }),
        'bad-version.json': JSON.stringify({ version: 'banana', timestamp: new Date().toISOString(), data: {} }),
        'no-timestamp.json': JSON.stringify({ version: '6.2.3', data: {} }),
        'bad-timestamp.json': JSON.stringify({ version: '6.2.3', timestamp: 'never', data: {} }),
        'array-data.json': JSON.stringify({ version: '6.2.3', timestamp: new Date().toISOString(), data: [] }),
        'entries-mismatch.json': JSON.stringify({ version: '6.2.3', timestamp: new Date().toISOString(), data: { a: 1 }, entries: 5 }),
        'top-level-array.json': JSON.stringify([1, 2, 3]),
        'bad-key.json': JSON.stringify({ version: '6.2.3', timestamp: new Date().toISOString(), data: { 'a"b': 1 }, entries: 1 }),
        'proto-key.json': JSON.stringify({ version: '6.2.3', timestamp: new Date().toISOString(), data: { ['__proto__']: { polluted: true } }, entries: 1 }),
        'constructor-key.json': JSON.stringify({ version: '6.2.3', timestamp: new Date().toISOString(), data: { constructor: 1 }, entries: 1 })
      };

      for (const [name, content] of Object.entries(cases)) {
        const file = path.join(files.dir, name);
        fs.writeFileSync(file, content);
        await rejects(db.restore(file), 'ReadError');
        assert.strictEqual(await db.get('keep'), 'me', `${name} must not change the data`);
      }

      assert.strictEqual({}.polluted, undefined);
    });
  });

  test('listBackups describes the directory and skips junk', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      await db.set('k', 1);
      await db.backup(path.join(files.dir, 'one.json'));
      await new Promise(resolve => setTimeout(resolve, 5));
      await db.backup(path.join(files.dir, 'two.json'));
      fs.writeFileSync(path.join(files.dir, 'junk.json'), 'not a backup');
      fs.writeFileSync(path.join(files.dir, 'notes.txt'), 'ignore me');

      const backups = await db.listBackups(files.dir);
      assert.strictEqual(backups.length, 2);
      assert.deepStrictEqual(backups.map(b => b.file).sort(), ['one.json', 'two.json']);
      for (const backup of backups) {
        assert.strictEqual(backup.entries, 1);
        assert.strictEqual(typeof backup.size, 'number');
        assert.strictEqual(path.isAbsolute(backup.path), true);
      }
      // Newest first
      assert.ok(Date.parse(backups[0].timestamp) >= Date.parse(backups[1].timestamp));
    });
  });

  test('listBackups reports an unusable directory', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      await rejects(db.listBackups(path.join(files.dir, 'missing')), 'ReadError');
      await rejects(db.listBackups(''), 'ReadError');
    });
  });

  test('restore does not leave a timer behind', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      const target = path.join(files.dir, 'timer.json');
      await db.set('k', 1);
      await db.backup(target);
      const before = process.getActiveResourcesInfo().filter(r => r === 'Timeout').length;
      await db.restore(target);
      const after = process.getActiveResourcesInfo().filter(r => r === 'Timeout').length;
      assert.ok(after <= before, 'restore must not keep a timeout alive');
    });
  });

  test('restore honours its own timeout option', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      const target = path.join(files.dir, 'slow.json');
      await db.set('k', 1);
      await db.backup(target);
      const manager = new BackupManager(db.db);
      const original = manager.performRestore.bind(manager);
      manager.performRestore = () => new Promise(() => {});
      await rejects(manager.restore(target, { timeout: 20 }), 'ReadError');
      assert.strictEqual(typeof original, 'function');
    });
  });

  test('the streaming restore path handles a large file', async () => {
    const dir = makeDir();
    try {
      const db = new QuantumDB(path.join(dir, 'stream.sqlite'), { batch: false, timeout: 60000 });
      await db.set('a', { x: 1 });
      await db.set('b', 'line1\nline2');
      await db.set('c', [1, 2, 3]);
      await db.set('d', new Date('2020-01-01T00:00:00.000Z'));
      const target = path.join(dir, 'big.json');
      await db.backup(target);

      const manager = new BackupManager(db.db);
      const result = await manager.restoreStreaming(target, {});
      assert.strictEqual(result.entries, 4);
      assert.strictEqual(result.merged, false);

      assert.deepStrictEqual(await db.get('a'), { x: 1 });
      assert.strictEqual(await db.get('b'), 'line1\nline2');
      assert.deepStrictEqual(await db.get('c'), [1, 2, 3]);
      assert.ok((await db.get('d')) instanceof Date);
      await db.destroy();
    } finally {
      rm(dir);
    }
  });

  test('the streaming restore path rejects a corrupt file and rolls back', async () => {
    const dir = makeDir();
    try {
      const db = new QuantumDB(path.join(dir, 'stream2.sqlite'), { batch: false });
      await db.set('keep', 'me');
      const target = path.join(dir, 'corrupt.json');
      fs.writeFileSync(target, '{"version":"6.2.3","timestamp":"2020-01-01T00:00:00.000Z","data":{"a":1,"b":}}');

      const manager = new BackupManager(db.db);
      await rejects(manager.restoreStreaming(target, {}), 'ReadError');
      assert.strictEqual(await db.get('keep'), 'me');
      await db.destroy();
    } finally {
      rm(dir);
    }
  });

  test('the streaming restore path checks the entry count', async () => {
    const dir = makeDir();
    try {
      const db = new QuantumDB(path.join(dir, 'stream3.sqlite'), { batch: false });
      const target = path.join(dir, 'count.json');
      fs.writeFileSync(target, '{"version":"6.2.3","timestamp":"2020-01-01T00:00:00.000Z","data":{"a":1,"b":2},"entries":5}');
      const manager = new BackupManager(db.db);
      await rejects(manager.restoreStreaming(target, {}), 'ReadError');
      assert.deepStrictEqual(await db.getAll(), []);
      await db.destroy();
    } finally {
      rm(dir);
    }
  });

  test('the streaming restore path merges on request', async () => {
    const dir = makeDir();
    try {
      const db = new QuantumDB(path.join(dir, 'stream4.sqlite'), { batch: false });
      await db.set('existing', 1);
      const target = path.join(dir, 'merge.json');
      fs.writeFileSync(target, '{"version":"6.2.3","timestamp":"2020-01-01T00:00:00.000Z","data":{"added":2},"entries":1}');
      const manager = new BackupManager(db.db);
      const result = await manager.restoreStreaming(target, { merge: true });
      assert.strictEqual(result.entries, 2);
      assert.strictEqual(result.merged, true);
      assert.strictEqual(await db.get('existing'), 1);
      assert.strictEqual(await db.get('added'), 2);
      await db.destroy();
    } finally {
      rm(dir);
    }
  });

  test('a backup verifies its own copy', async () => {
    await withSQLite({ batch: false }, async (db, files) => {
      const target = path.join(files.dir, 'verify.json');
      await db.set('k', 1);

      const original = db.backupManager.verifyBackup.bind(db.backupManager);
      db.backupManager.verifyBackup = async () => {
        throw new Error('Backup verification failed: simulated');
      };

      await rejects(db.backup(target), 'WriteError');
      assert.strictEqual(fs.existsSync(target), false, 'an unverified backup must not exist');
      assert.strictEqual(typeof original, 'function');
    });
  });

  test('backup and restore work with a large number of entries', async () => {
    await withSQLite({ batch: false, timeout: 60000 }, async (db, files) => {
      const entries = [];
      for (let i = 0; i < 2000; i++) {
        entries.push({ key: `row:${i}`, value: { index: i, text: `value ${i}` } });
      }
      await db.bulkSet(entries);
      const target = path.join(files.dir, 'bulk.json');
      const result = await db.backup(target);
      assert.strictEqual(result.entries, 2000);

      await db.clear();
      await db.restore(target);
      assert.strictEqual((await db.getAll()).length, 2000);
      assert.deepStrictEqual(await db.get('row:1999'), { index: 1999, text: 'value 1999' });
    });
  });
});
