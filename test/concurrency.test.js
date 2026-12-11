'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { QuantumDB } = require('../src/index.js');
const { withSQLite, withJSON, makeDir, rm } = require('./helpers');

describe('concurrency', () => {
  test('concurrent JSON writes do not lose entries', async () => {
    await withJSON({ batch: false }, async db => {
      await Promise.all(Array.from({ length: 50 }, (_, i) => db.set(`k${i}`, i)));
      assert.strictEqual((await db.getAll()).length, 50);
      for (let i = 0; i < 50; i++) {
        assert.strictEqual(await db.get(`k${i}`), i);
      }
    });
  });

  test('concurrent JSON deletes do not lose entries', async () => {
    await withJSON({ batch: false }, async db => {
      await Promise.all(Array.from({ length: 20 }, (_, i) => db.set(`k${i}`, i)));
      await Promise.all(Array.from({ length: 10 }, (_, i) => db.delete(`k${i}`)));
      assert.strictEqual((await db.getAll()).length, 10);
    });
  });

  test('concurrent SQLite writes all land', async () => {
    await withSQLite({ batch: false }, async db => {
      await Promise.all(Array.from({ length: 100 }, (_, i) => db.set(`k${i}`, i)));
      assert.strictEqual((await db.getAll()).length, 100);
    });
  });

  test('two handles on one SQLite file see each other\'s committed writes', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'shared.sqlite');
      const first = new QuantumDB(file, { batch: false, cache: false });
      const second = new QuantumDB(file, { batch: false, cache: false });

      await first.set('k', 'from first');
      assert.strictEqual(await second.get('k'), 'from first');

      await second.set('k', 'from second');
      assert.strictEqual(await first.get('k'), 'from second');

      await first.destroy();
      await second.destroy();
    } finally {
      rm(dir);
    }
  });

  test('destroying one handle does not break another', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'shared2.sqlite');
      const first = new QuantumDB(file, { batch: false });
      const second = new QuantumDB(file, { batch: false });

      await first.set('a', 1);
      await second.set('b', 2);
      await first.destroy();

      assert.strictEqual(await second.get('b'), 2);
      assert.strictEqual(await second.get('a'), 1);
      await second.set('c', 3);
      await second.destroy();

      const third = new QuantumDB(file, { batch: false });
      assert.strictEqual((await third.getAll()).length, 3);
      await third.destroy();
    } finally {
      rm(dir);
    }
  });

  test('interleaved read-modify-write keeps every update', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('counter', 0);
      await Promise.all(Array.from({ length: 25 }, () => db.add('counter', 1)));
      assert.strictEqual(await db.get('counter'), 25);
    });
  });

  test('interleaved array pushes keep every value', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('list', []);
      await Promise.all(Array.from({ length: 25 }, (_, i) => db.push('list', i)));
      const list = await db.get('list');
      assert.strictEqual(list.length, 25);
      assert.strictEqual(new Set(list).size, 25);
    });
  });

  test('parallel transactions on one handle are serialised', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a', 0);
      await db.set('b', 0);
      const transfers = [];
      for (let i = 0; i < 10; i++) {
        transfers.push(db.transaction(async tx => {
          const a = await tx.get('a');
          const b = await tx.get('b');
          tx.set('a', a + 1);
          tx.set('b', b + 1);
        }));
      }
      await Promise.all(transfers);
      assert.strictEqual(await db.get('a'), 10);
      assert.strictEqual(await db.get('b'), 10);
    });
  });

  test('a stream and concurrent writes do not conflict', async () => {
    await withSQLite({ batch: false }, async db => {
      for (let i = 0; i < 30; i++) await db.set(`k${i}`, i);
      const seen = [];
      for await (const { key } of db.stream()) {
        seen.push(key);
        await db.delete(key);
      }
      assert.strictEqual(seen.length, 30);
      assert.deepStrictEqual(await db.getAll(), []);
    });
  });
});
