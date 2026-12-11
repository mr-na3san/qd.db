'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { withSQLite, withJSON, rejects } = require('./helpers');

describe('transactions', () => {
  test('a committed transaction persists every write', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.transaction(async tx => {
        tx.set('a', 1);
        tx.set('b', { deep: true });
        await tx.get('a');
      });
      assert.strictEqual(await db.get('a'), 1);
      assert.deepStrictEqual(await db.get('b'), { deep: true });
    });
  });

  test('a thrown error rolls the transaction back', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('balance', 100);
      await rejects(
        db.transaction(async tx => {
          tx.set('balance', 0);
          throw new Error('insufficient funds');
        }),
        'TransactionError'
      );
      assert.strictEqual(await db.get('balance'), 100);
    });
  });

  test('the original error is kept as the cause', async () => {
    await withSQLite({ batch: false }, async db => {
      const original = new Error('domain failure');
      const error = await rejects(db.transaction(async () => { throw original; }), 'TransactionError');
      assert.strictEqual(error.message, 'domain failure');
      assert.strictEqual(error.cause, original);
    });
  });

  test('the cache never keeps a rolled-back value', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('k', 'original');
      await db.get('k');

      await rejects(db.transaction(async tx => {
        tx.set('k', 'rolled back');
        throw new Error('nope');
      }));

      assert.strictEqual(await db.get('k'), 'original');
    });
  });

  test('a delete inside a rolled-back transaction does not stick', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('k', 'keep');
      await db.get('k');
      await rejects(db.transaction(async tx => {
        tx.delete('k');
        throw new Error('nope');
      }));
      assert.strictEqual(await db.get('k'), 'keep');
    });
  });

  test('reads inside the transaction see its own writes', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('k', 'before');
      await db.transaction(async tx => {
        tx.set('k', 'inside');
        assert.strictEqual(await tx.get('k'), 'inside');
        assert.strictEqual(await db.get('k'), 'inside');
      });
      assert.strictEqual(await db.get('k'), 'inside');
    });
  });

  test('db methods inside a transaction join it', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('counter', 0);
      await rejects(db.transaction(async () => {
        await db.add('counter', 5);
        await db.push('list', 'x');
        throw new Error('abort');
      }));

      assert.strictEqual(await db.get('counter'), 0);
      assert.strictEqual(await db.get('list'), undefined);
    });
  });

  test('db methods inside a committed transaction are kept', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.transaction(async () => {
        await db.add('counter', 5);
        await db.push('list', 'x');
      });
      assert.strictEqual(await db.get('counter'), 5);
      assert.deepStrictEqual(await db.get('list'), ['x']);
    });
  });

  test('a nested transaction joins the outer one', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.transaction(async tx => {
        tx.set('a', 1);
        await db.transaction(async inner => {
          inner.set('b', 2);
        });
        assert.strictEqual(await tx.get('b'), 2);
      });
      assert.strictEqual(await db.get('a'), 1);
      assert.strictEqual(await db.get('b'), 2);
    });
  });

  test('a nested transaction failure rolls back the whole outer transaction', async () => {
    await withSQLite({ batch: false }, async db => {
      await rejects(db.transaction(async tx => {
        tx.set('a', 1);
        await db.transaction(async inner => {
          inner.set('b', 2);
          throw new Error('inner failed');
        });
      }));
      assert.strictEqual(await db.get('a'), undefined);
      assert.strictEqual(await db.get('b'), undefined);
    });
  });

  test('the transaction can still be used after a rolled-back one', async () => {
    await withSQLite({ batch: false }, async db => {
      await rejects(db.transaction(async tx => { tx.set('a', 1); throw new Error('x'); }));
      await db.transaction(async tx => { tx.set('a', 2); });
      assert.strictEqual(await db.get('a'), 2);
    });
  });

  test('watchers fire after a commit, not before', async () => {
    await withSQLite({ batch: false }, async db => {
      const events = [];
      db.on('set', payload => events.push(payload.key));
      await db.transaction(async tx => {
        tx.set('a', 1);
        assert.deepStrictEqual(events, []);
      });
      assert.deepStrictEqual(events, ['a']);
    });
  });

  test('watchers do not fire for a rolled-back transaction', async () => {
    await withSQLite({ batch: false }, async db => {
      const events = [];
      db.on('set', payload => events.push(payload.key));
      await rejects(db.transaction(async tx => {
        tx.set('a', 1);
        throw new Error('x');
      }));
      assert.deepStrictEqual(events, []);
    });
  });

  test('invalid keys and values are rejected inside a transaction', async () => {
    await withSQLite({ batch: false }, async db => {
      // A failure inside the callback is reported as a TransactionError, and the
      // validation error that caused it is kept as the cause.
      for (const [operation, causeName] of [
        [tx => tx.set('', 1), 'InvalidKey'],
        [tx => tx.set('a', undefined), 'InvalidValue'],
        [tx => tx.delete('__proto__'), 'InvalidKey'],
        [tx => tx.get(''), 'InvalidKey']
      ]) {
        const error = await rejects(db.transaction(operation), 'TransactionError');
        assert.strictEqual(error.cause.name, causeName);
      }

      assert.deepStrictEqual(await db.getAll(), []);
    });
  });

  test('an asynchronous rejection rolls back', async () => {
    await withSQLite({ batch: false }, async db => {
      await rejects(db.transaction(async tx => {
        tx.set('a', 1);
        await new Promise((resolve, reject) => setTimeout(() => reject(new Error('late failure')), 5));
      }), 'TransactionError');
      assert.strictEqual(await db.get('a'), undefined);
    });
  });

  test('the JSON backend refuses transactions', async () => {
    await withJSON({ batch: false }, async db => {
      const error = await rejects(db.transaction(async () => {}), 'TransactionError');
      assert.match(error.message, /SQLite/);
    });
  });

  test('a non-function callback is a type error', async () => {
    await withSQLite({ batch: false }, async db => {
      await assert.rejects(() => db.transaction('nope'), TypeError);
      await assert.rejects(() => db.transaction(), TypeError);
    });
  });

  test('queued writes are flushed before the transaction starts', async () => {
    await withSQLite({}, async db => {
      await db.set('k', 'queued');
      await db.transaction(async tx => {
        assert.strictEqual(await tx.get('k'), 'queued');
      });
    });
  });

  test('a transaction that writes many rows commits them all', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.transaction(async tx => {
        for (let i = 0; i < 500; i++) {
          tx.set(`k${i}`, i);
        }
      });
      assert.strictEqual((await db.getAll()).length, 500);
    });
  });

  test('clear() inside a transaction is rolled back with it', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a', 1);
      await db.set('b', 2);
      await rejects(db.transaction(async () => {
        await db.clear();
        assert.strictEqual((await db.getAll()).length, 0);
        throw new Error('abort');
      }));
      assert.strictEqual((await db.getAll()).length, 2);
    });
  });

  test('restore() inside a transaction is refused', async () => {
    await withSQLite({ batch: false }, async db => {
      await rejects(db.transaction(async () => {
        await db.restore('/tmp/whatever.json');
      }), 'TransactionError');
    });
  });
});
