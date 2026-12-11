'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { withSQLite, withJSON } = require('./helpers');

async function seed(db) {
  await db.bulkSet([
    { key: 'user:1', value: { name: 'Ahmed', age: 30, city: 'Cairo', tags: ['a'], profile: { age: 30 } } },
    { key: 'user:2', value: { name: 'Sara', age: 22, city: 'Giza', tags: ['b'], profile: { age: 22 } } },
    { key: 'user:3', value: { name: 'Omar', age: 17, city: 'Cairo', tags: ['a', 'b'], profile: { age: 17 } } },
    { key: 'product:1', value: { name: 'Laptop', price: 1200, inStock: true } }
  ]);
}

describe('query builder', () => {
  for (const [label, factory] of [['sqlite', withSQLite], ['json', withJSON]]) {
    test(`prefix and where filter (${label})`, async () => {
      await factory({ batch: false }, async db => {
        await seed(db);
        const adults = await db.query().prefix('user:').where('age', '>=', 18).get();
        assert.deepStrictEqual(adults.map(r => r.name).sort(), ['Ahmed', 'Sara']);
      });
    });

    test(`every operator works (${label})`, async () => {
      await factory({ batch: false }, async db => {
        await seed(db);
        const q = () => db.query().prefix('user:');
        assert.strictEqual((await q().where('age', '=', 22).get()).length, 1);
        assert.strictEqual((await q().where('age', '==', 22).get()).length, 1);
        assert.strictEqual((await q().where('age', '!=', 22).get()).length, 2);
        assert.strictEqual((await q().where('age', '>', 22).get()).length, 1);
        assert.strictEqual((await q().where('age', '>=', 22).get()).length, 2);
        assert.strictEqual((await q().where('age', '<', 22).get()).length, 1);
        assert.strictEqual((await q().where('age', '<=', 22).get()).length, 2);
        assert.strictEqual((await q().where('name', 'contains', 'hme').get()).length, 1);
        assert.strictEqual((await q().where('name', 'contains', 'Ah').get()).length, 1);
        assert.strictEqual((await q().where('name', 'contains', 'ah').get()).length, 0);
        assert.strictEqual((await q().where('name', 'startsWith', 'S').get()).length, 1);
        assert.strictEqual((await q().where('name', 'endsWith', 'r').get()).length, 1);
        assert.strictEqual((await q().where('city', 'in', ['Cairo']).get()).length, 2);
        assert.strictEqual((await q().where('city', 'notIn', ['Cairo']).get()).length, 1);
      });
    });

    test(`nested fields are reachable by path (${label})`, async () => {
      await factory({ batch: false }, async db => {
        await seed(db);
        const results = await db.query().prefix('user:').where('profile.age', '>', 20).get();
        assert.strictEqual(results.length, 2);
      });
    });

    test(`sort, limit and offset (${label})`, async () => {
      await factory({ batch: false }, async db => {
        await seed(db);
        const sorted = await db.query().prefix('user:').sort('age', 'desc').get();
        assert.deepStrictEqual(sorted.map(r => r.age), [30, 22, 17]);

        const page = await db.query().prefix('user:').sort('age', 'asc').offset(1).limit(1).get();
        assert.strictEqual(page.length, 1);
        assert.strictEqual(page[0].age, 22);

        const offsetOnly = await db.query().prefix('user:').sort('key').offset(2).get();
        assert.strictEqual(offsetOnly.length, 1);
        assert.strictEqual(offsetOnly[0].key, 'user:3');
      });
    });

    test(`select narrows the returned fields (${label})`, async () => {
      await factory({ batch: false }, async db => {
        await seed(db);
        const results = await db.query().prefix('user:').select(['name']).get();
        for (const row of results) {
          assert.deepStrictEqual(Object.keys(row).sort(), ['key', 'name']);
        }
      });
    });

    test(`count, first, exists and pluck (${label})`, async () => {
      await factory({ batch: false }, async db => {
        await seed(db);
        assert.strictEqual(await db.query().prefix('user:').count(), 3);
        assert.strictEqual(await db.query().prefix('nope:').count(), 0);
        assert.strictEqual((await db.query().prefix('user:').sort('age', 'asc').first()).age, 17);
        assert.strictEqual(await db.query().prefix('nope:').first(), null);
        assert.strictEqual(await db.query().prefix('user:').exists(), true);
        assert.strictEqual(await db.query().prefix('nope:').exists(), false);
        assert.deepStrictEqual((await db.query().prefix('user:').pluck('name')).sort(), ['Ahmed', 'Omar', 'Sara']);
      });
    });

    test(`results keep the documented shape (${label})`, async () => {
      await factory({ batch: false }, async db => {
        await db.set('obj:1', { a: 1 });
        await db.set('num:1', 5);
        await db.set('arr:1', [1, 2]);

        assert.deepStrictEqual(await db.query().prefix('obj:').get(), [{ key: 'obj:1', a: 1 }]);
        assert.deepStrictEqual(await db.query().prefix('num:').get(), [{ key: 'num:1', value: 5 }]);
        assert.deepStrictEqual(await db.query().prefix('arr:').get(), [{ key: 'arr:1', value: [1, 2] }]);
      });
    });
  }

  test('prefix matching is case sensitive on both paths', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('User:1', { n: 1 });
      await db.set('user:1', { n: 1 });

      // SQL-optimised path
      const viaSQL = await db.query().prefix('user:').get();
      assert.deepStrictEqual(viaSQL.map(r => r.key), ['user:1']);

      // Streaming path (a where() clause rules out the SQL path)
      const viaStream = await db.query().prefix('user:').where('n', '=', 1).get();
      assert.deepStrictEqual(viaStream.map(r => r.key), ['user:1']);
    });
  });

  test('stored strings keep their type in query results', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('n:1', '123');
      await db.set('o:1', '{"a":1}');
      assert.strictEqual(await db.get('n:1'), '123');
      assert.deepStrictEqual(await db.query().prefix('n:').get(), [{ key: 'n:1', value: '123' }]);
      assert.deepStrictEqual(await db.query().prefix('o:').get(), [{ key: 'o:1', value: '{"a":1}' }]);
    });
  });

  test('a missing field does not match string operators', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a:1', { name: 'x' });
      await db.set('a:2', {});
      assert.strictEqual((await db.query().prefix('a:').where('name', 'contains', 'undef').get()).length, 0);
      assert.strictEqual((await db.query().prefix('a:').where('name', 'startsWith', 'undef').get()).length, 0);
    });
  });

  test('a global regex does not skip rows', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a:1', 1);
      await db.set('a:2', 2);
      await db.set('a:3', 3);
      assert.strictEqual((await db.query().keyMatches(/^a:/g).get()).length, 3);
      assert.strictEqual(await db.query().keyMatches(/^a:/g).count(), 3);
    });
  });

  test('field paths cannot reach the prototype chain', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a:1', { name: 'x' });
      const results = await db.query().prefix('a:').where('constructor.name', '=', 'Object').get();
      assert.strictEqual(results.length, 0);
      const viaProto = await db.query().prefix('a:').where('__proto__.polluted', '=', 'yes').get();
      assert.strictEqual(viaProto.length, 0);
      const results2 = await db.query().prefix('a:').get();
      assert.strictEqual(results2[0].polluted, undefined);
    });
  });

  test('select cannot rewrite the result prototype', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a:1', { name: 'x' });
      const results = await db.query().prefix('a:').select(['__proto__']).get();
      assert.strictEqual(Object.getPrototypeOf(results[0]), Object.prototype);
      assert.strictEqual({}.polluted, undefined);
    });
  });

  test('invalid builder calls are rejected', async () => {
    await withSQLite({ batch: false }, async db => {
      assert.throws(() => db.query().prefix(42), TypeError);
      assert.throws(() => db.query().prefix('  '), /empty/);
      assert.throws(() => db.query().prefix('a%'), /wildcard/);
      assert.throws(() => db.query().keyMatches('a'), TypeError);
      assert.throws(() => db.query().where('', '=', 1), TypeError);
      assert.throws(() => db.query().where('a', '~', 1), /Invalid operator/);
      assert.throws(() => db.query().where('a', '=', undefined), TypeError);
      assert.throws(() => db.query().where('a', 'in', 'x'), TypeError);
      assert.throws(() => db.query().whereMultiple('x'), TypeError);
      assert.throws(() => db.query().whereMultiple([{ field: 'a', operator: 'in', value: 1 }]), TypeError);
      assert.throws(() => db.query().limit(0), TypeError);
      assert.throws(() => db.query().limit(1.5), TypeError);
      assert.throws(() => db.query().offset(-1), TypeError);
      assert.throws(() => db.query().sort(''), TypeError);
      assert.throws(() => db.query().sort('a', 5), TypeError);
      assert.throws(() => db.query().sort('a', 'sideways'), /asc/);
    });
  });

  test('first() restores the limit when the query throws', async () => {
    await withSQLite({ batch: false }, async db => {
      const query = db.query().prefix('a:').sort('name');
      query.get = async () => { throw new Error('boom'); };
      await assert.rejects(() => query.first(), /boom/);
      assert.strictEqual(query.limitValue, null);
    });
  });

  test('queries see writes that are still queued', async () => {
    await withSQLite({}, async db => {
      const pending = db.set('user:1', { name: 'A' });
      const results = await db.query().prefix('user:').get();
      assert.strictEqual(results.length, 1);
      await pending;
    });
  });

  test('sorting by a non-key field still sorts on the SQL backend', async () => {
    await withSQLite({ batch: false }, async db => {
      await seed(db);
      const results = await db.query().prefix('user:').sort('age', 'desc').get();
      assert.deepStrictEqual(results.map(r => r.age), [30, 22, 17]);
    });
  });

  test('sort comparator handles null and missing values', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a:1', { n: 3 });
      await db.set('a:2', {});
      await db.set('a:3', { n: null });
      await db.set('a:4', { n: 1 });
      const results = await db.query().prefix('a:').sort('n').get();
      assert.deepStrictEqual(results.map(r => r.n), [1, 3, undefined, null]);
    });
  });
});
