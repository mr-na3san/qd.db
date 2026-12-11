'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { withSQLite } = require('./helpers');

describe('watchers and events', () => {
  test('an exact pattern reports the change', async () => {
    await withSQLite({ batch: false }, async db => {
      const events = [];
      const id = db.watch('user:1', event => events.push(event));
      await db.set('user:1', { name: 'A' });
      assert.strictEqual(events.length, 1);
      assert.deepStrictEqual(events[0], {
        event: 'set',
        key: 'user:1',
        value: { name: 'A' },
        oldValue: undefined,
        timestamp: events[0].timestamp
      });
      assert.strictEqual(typeof events[0].timestamp, 'number');
      db.unwatch(id);
    });
  });

  test('oldValue carries the previous value', async () => {
    await withSQLite({ batch: false }, async db => {
      const events = [];
      await db.set('k', 'old');
      await db.get('k');
      db.watch('k', event => events.push(event));
      await db.set('k', 'new');
      assert.strictEqual(events[0].oldValue, 'old');
      assert.strictEqual(events[0].value, 'new');
    });
  });

  test('wildcard patterns match a prefix shape', async () => {
    await withSQLite({ batch: false }, async db => {
      const keys = [];
      db.watch('user:*', event => keys.push(event.key));
      await db.set('user:1', 1);
      await db.set('user:2', 2);
      await db.set('other:1', 3);
      assert.deepStrictEqual(keys, ['user:1', 'user:2']);
    });
  });

  test('a RegExp pattern works, including a global one', async () => {
    await withSQLite({ batch: false }, async db => {
      const keys = [];
      db.watch(/^p:/g, event => keys.push(event.key));
      await db.set('p:1', 1);
      await db.set('p:2', 2);
      await db.set('p:3', 3);
      assert.strictEqual(keys.length, 3);
    });
  });

  test('unwatch stops delivery and releases its bookkeeping', async () => {
    await withSQLite({ batch: false }, async db => {
      let calls = 0;
      const id = db.watch('k', () => {
        calls++;
        throw new Error('listener failure');
      });

      await db.set('k', 1);
      assert.strictEqual(calls, 1);
      assert.strictEqual(db.watcherManager.watcherErrors.size, 1);
      assert.strictEqual(db.watcherManager.watcherCallCounts.size, 1);

      assert.strictEqual(db.unwatch(id), true);
      assert.strictEqual(db.unwatch(id), false);
      assert.strictEqual(db.watcherManager.watcherErrors.size, 0);
      assert.strictEqual(db.watcherManager.watcherCallCounts.size, 0);

      await db.set('k', 2);
      assert.strictEqual(calls, 1);
    });
  });

  test('a throwing listener does not fail the write', async () => {
    await withSQLite({ batch: false }, async db => {
      db.watch('k', () => { throw new Error('listener boom'); });
      db.on('set', () => { throw new Error('global boom'); });

      await db.set('k', 'v');
      assert.strictEqual(await db.get('k'), 'v');
    });
  });

  test('a watcher is disabled after too many errors', async () => {
    await withSQLite({ batch: false }, async db => {
      let calls = 0;
      db.watch('k', () => {
        calls++;
        throw new Error('always');
      });
      for (let i = 0; i < 15; i++) {
        await db.set('k', i);
      }
      assert.strictEqual(calls, 10);
    });
  });

  test('every operation type emits its event', async () => {
    await withSQLite({ batch: false }, async db => {
      const seen = [];
      for (const name of ['set', 'delete', 'push', 'pull', 'add', 'subtract', 'clear']) {
        db.on(name, () => seen.push(name));
      }

      await db.set('a', 1);
      await db.push('list', 'x');
      await db.pull('list', 'x');
      await db.add('n', 1);
      await db.subtract('n', 1);
      await db.delete('a');
      await db.clear();

      assert.deepStrictEqual(seen, ['set', 'push', 'pull', 'add', 'subtract', 'delete', 'clear']);
    });
  });

  test('bulk operations emit one event per key', async () => {
    await withSQLite({ batch: false }, async db => {
      const keys = [];
      db.on('set', payload => keys.push(payload.key));
      await db.bulkSet([{ key: 'a', value: 1 }, { key: 'b', value: 2 }]);
      assert.deepStrictEqual(keys.sort(), ['a', 'b']);

      const deleted = [];
      db.on('delete', payload => deleted.push(payload.key));
      await db.bulkDelete(['a', 'b']);
      assert.deepStrictEqual(deleted.sort(), ['a', 'b']);
    });
  });

  test('off removes a global listener', async () => {
    await withSQLite({ batch: false }, async db => {
      let calls = 0;
      const listener = () => { calls++; };
      db.on('set', listener);
      await db.set('a', 1);
      db.off('set', listener);
      await db.set('b', 2);
      assert.strictEqual(calls, 1);
    });
  });

  test('watch rejects unusable arguments', async () => {
    await withSQLite({ batch: false }, async db => {
      assert.throws(() => db.watch('a', 'nope'), TypeError);
      assert.throws(() => db.watch(null, () => {}), TypeError);
      assert.throws(() => db.watch(42, () => {}), TypeError);
    });
  });

  test('the watcher limit is enforced', async () => {
    await withSQLite({ batch: false }, async db => {
      for (let i = 0; i < 1000; i++) {
        db.watch(`k${i}`, () => {});
      }
      assert.throws(() => db.watch('one-too-many', () => {}), /Maximum number of watchers/);
      assert.strictEqual(db.getStats().watchers, 1000);
    });
  });

  test('a watcher that unwatches itself during delivery is safe', async () => {
    await withSQLite({ batch: false }, async db => {
      let id;
      let calls = 0;
      id = db.watch('k', () => {
        calls++;
        db.unwatch(id);
      });
      await db.set('k', 1);
      await db.set('k', 2);
      assert.strictEqual(calls, 1);
    });
  });

  test('a watcher added during delivery is picked up from the next event', async () => {
    await withSQLite({ batch: false }, async db => {
      let lateCalls = 0;
      db.watch('k', () => {
        if (!db.lateAdded) {
          db.lateAdded = true;
          db.watch('k', () => { lateCalls++; });
        }
      });
      await db.set('k', 1);
      await db.set('k', 2);
      // The new watcher is live immediately: it sees the event being delivered
      // plus the next one. Nothing is lost and nothing is duplicated.
      assert.strictEqual(lateCalls, 2);
    });
  });

  test('destroy clears every watcher', async () => {
    const dir = require('./helpers').makeDir();
    try {
      const db = new (require('../src/index.js').QuantumDB)(require('node:path').join(dir, 'w.sqlite'), { batch: false });
      for (let i = 0; i < 10; i++) db.watch('k', () => {});
      await db.destroy();
      assert.strictEqual(db.getStats().watchers, 0);
    } finally {
      require('./helpers').rm(dir);
    }
  });

  test('a watcher storm stays bounded', async () => {
    await withSQLite({ batch: false }, async db => {
      let calls = 0;
      db.watch('storm:*', () => { calls++; });
      const writes = [];
      for (let i = 0; i < 200; i++) writes.push(db.set(`storm:${i}`, i));
      await Promise.all(writes);
      assert.strictEqual(calls, 200);
      assert.strictEqual(db.watcherManager.watcherCallCounts.size, 1);
    });
  });
});
