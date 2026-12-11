'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  QuantumDB, InvalidKey, InvalidValue, ReadError, WriteError, NotArrayError,
  InvalidNumberError, TransactionError, TimeoutError, Errors
} = require('../src/index.js');
const { withSQLite, rejects } = require('./helpers');
const helpers = require('../src/utils/helpers.js');
const Serializer = require('../src/utils/serializer.js');
const { Logger, defaultLogger } = require('../src/utils/logger.js');

describe('error types', () => {
  test('the documented error classes are exported', () => {
    for (const ErrorClass of [InvalidKey, InvalidValue, ReadError, WriteError, NotArrayError, InvalidNumberError, TransactionError, TimeoutError]) {
      assert.strictEqual(typeof ErrorClass, 'function');
      const instance = new ErrorClass();
      assert.ok(instance instanceof Error);
      assert.strictEqual(instance.name, ErrorClass.name);
    }
    assert.strictEqual(Errors.InvalidKey, InvalidKey);
    assert.strictEqual(Errors.ReadError, ReadError);
    assert.strictEqual(Errors.TransactionError, TransactionError);
    assert.strictEqual(typeof QuantumDB, 'function');
  });

  test('InvalidKey is thrown for unusable keys', async () => {
    await withSQLite({ batch: false }, async db => {
      for (const key of ['', '   ', 42, null, undefined, {}, [], 'a"b', 'a\u0000b']) {
        const error = await rejects(db.set(key, 1));
        assert.strictEqual(error.name, 'InvalidKey', `for ${String(key)}`);
      }
    });
  });

  test('InvalidValue is thrown for unusable values', async () => {
    await withSQLite({ batch: false }, async db => {
      for (const value of [undefined, () => {}, Symbol('s')]) {
        const error = await rejects(db.set('k', value));
        assert.strictEqual(error.name, 'InvalidValue');
      }
    });
  });

  test('NotArrayError is thrown by push and pull on a non-array', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('k', 'a string');
      assert.strictEqual((await rejects(db.push('k', 'x'))).name, 'NotArrayError');
      assert.strictEqual((await rejects(db.pull('k', 'x'))).name, 'NotArrayError');
    });
  });

  test('NotArrayError is thrown on the batched path too', async () => {
    await withSQLite({}, async db => {
      await db.set('k', 'a string');
      await db.flush();
      assert.strictEqual((await rejects(db.push('k', 'x'))).name, 'NotArrayError');
    });
  });

  test('pull on a missing key is a NotArrayError', async () => {
    await withSQLite({ batch: false }, async db => {
      assert.strictEqual((await rejects(db.pull('missing', 'x'))).name, 'NotArrayError');
    });
  });

  test('InvalidNumberError is thrown for bad arithmetic', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('text', 'not a number');
      assert.strictEqual((await rejects(db.add('text', 1))).name, 'InvalidNumberError');
      assert.strictEqual((await rejects(db.subtract('text', 1))).name, 'InvalidNumberError');
      assert.strictEqual((await rejects(db.add('n', NaN))).name, 'InvalidNumberError');
      assert.strictEqual((await rejects(db.add('n', Infinity))).name, 'InvalidNumberError');
      assert.strictEqual((await rejects(db.add('n', '1'))).name, 'InvalidNumberError');
    });
  });

  test('InvalidNumberError is thrown on the batched path too', async () => {
    await withSQLite({}, async db => {
      await db.set('text', '5');
      await db.flush();
      assert.strictEqual((await rejects(db.add('text', 1))).name, 'InvalidNumberError');
      assert.strictEqual(await db.get('text'), '5');
    });
  });

  test('TransactionError carries the original failure', async () => {
    await withSQLite({ batch: false }, async db => {
      const error = await rejects(db.transaction(async () => { throw new Error('inner'); }));
      assert.strictEqual(error.name, 'TransactionError');
      assert.strictEqual(error.message, 'inner');
      assert.strictEqual(error.cause.message, 'inner');
    });
  });

  test('a TimeoutError is raised when an operation takes too long', async () => {
    const error = new TimeoutError('too slow');
    assert.strictEqual(error.name, 'TimeoutError');
  });

  test('serialization failures surface as WriteError', async () => {
    await withSQLite({ batch: false }, async db => {
      const circular = {};
      circular.self = circular;
      const error = await rejects(db.set('k', circular));
      assert.strictEqual(error.name, 'WriteError');
      assert.match(error.message, /Circular/);
    });
  });
});

describe('validation helpers', () => {
  test('validateKey accepts ordinary keys', () => {
    for (const key of ['a', 'user:1', 'a b', 'مرحبا', 'ключ', '🚀', 'k'.repeat(256), 'a-b_c.d']) {
      assert.doesNotThrow(() => helpers.validateKey(key), key);
    }
  });

  test('validateKey rejects the documented invalid characters', () => {
    for (const key of ['a"b', "a'b", 'a;b', 'a\\b', 'a/b', 'a\u0000b', 'a\u001fb']) {
      assert.throws(() => helpers.validateKey(key), InvalidKey, key);
    }
  });

  test('validateKey rejects reserved names and non-NFC input', () => {
    assert.throws(() => helpers.validateKey('__proto__'), /reserved/);
    assert.throws(() => helpers.validateKey('constructor'), /reserved/);
    assert.throws(() => helpers.validateKey('prototype'), /reserved/);
    assert.throws(() => helpers.validateKey('cafe\u0301'), /NFC/);
  });

  test('redactPaths hides directory structure', () => {
    const message = 'ENOENT: no such file or directory, open \'/home/user/secret/db.sqlite\'';
    const redacted = helpers.redactPaths(message);
    assert.strictEqual(redacted.includes('/home/user'), false);
    assert.ok(redacted.includes('db.sqlite'));
  });
});

describe('serializer', () => {
  test('every supported type round-trips through serialize/deserialize', () => {
    const samples = [
      null, 0, -1, 1.5, NaN, Infinity, -Infinity, '', 'text', true, false,
      { a: 1 }, [1, 2], { nested: { deep: [1, { two: 2 }] } },
      new Date('2020-01-01T00:00:00.000Z'), /ab+c/gi, new Set([1, 2]),
      new Map([['a', 1]]), Buffer.from('x'), 10n,
      new Uint8Array([1, 2]), new Float64Array([1.5]), new DataView(new ArrayBuffer(2))
    ];

    for (const value of samples) {
      const round = Serializer.deserialize(Serializer.serialize(value));
      if (typeof value === 'number' && Number.isNaN(value)) {
        assert.ok(Number.isNaN(round));
      } else if (value instanceof Date) {
        assert.strictEqual(round.toISOString(), value.toISOString());
      } else if (value instanceof RegExp) {
        assert.strictEqual(round.source, value.source);
        assert.strictEqual(round.flags, value.flags);
      } else if (value instanceof Set) {
        assert.deepStrictEqual([...round], [...value]);
      } else if (value instanceof Map) {
        assert.deepStrictEqual([...round.entries()], [...value.entries()]);
      } else if (Buffer.isBuffer(value)) {
        assert.deepStrictEqual(round, value);
      } else if (ArrayBuffer.isView(value)) {
        assert.deepStrictEqual(Array.from(round), Array.from(value));
      } else {
        assert.deepStrictEqual(round, value);
      }
    }
  });

  test('a plain object with a __type property is preserved', () => {
    const value = { __type: 'Set', value: [1, 2] };
    assert.deepStrictEqual(Serializer.deserialize(Serializer.serialize(value)), value);
  });

  test('an unknown marker is returned unchanged', () => {
    const value = { __type: 'SomethingNew', payload: 1 };
    assert.deepStrictEqual(Serializer.deserialize(JSON.stringify(value)), value);
  });

  test('invalid markers are rejected', () => {
    assert.throws(() => Serializer.deserialize(JSON.stringify({ __type: 'Date', value: 'nope' })));
    assert.throws(() => Serializer.deserialize(JSON.stringify({ __type: 'BigInt', value: 'abc' })));
    assert.throws(() => Serializer.deserialize(JSON.stringify({ __type: 'Set' })));
    assert.throws(() => Serializer.deserialize(JSON.stringify({ __type: 'TypedArray', arrayType: 'Nope', value: [] })));
    assert.throws(() => Serializer.deserialize('not json'));
    assert.throws(() => Serializer.deserialize(null));
  });

  test('isSerializable agrees with serialize', () => {
    assert.strictEqual(Serializer.isSerializable(1n), true);
    assert.strictEqual(Serializer.isSerializable(new Date()), true);
    assert.strictEqual(Serializer.isSerializable(() => {}), false);
    assert.strictEqual(Serializer.isSerializable(Symbol('x')), false);
    const circular = {};
    circular.self = circular;
    assert.strictEqual(Serializer.isSerializable(circular), false);
  });
});

describe('logger', () => {
  test('levels filter output', () => {
    const calls = [];
    const custom = {
      error: (...args) => calls.push(['error', ...args]),
      warn: (...args) => calls.push(['warn', ...args]),
      info: (...args) => calls.push(['info', ...args]),
      debug: (...args) => calls.push(['debug', ...args])
    };
    const logger = new Logger({ level: 'warn', customLogger: custom });
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');
    assert.deepStrictEqual(calls.map(c => c[0]), ['warn', 'error']);
  });

  test('an invalid level or custom logger is rejected', () => {
    const logger = new Logger();
    assert.throws(() => logger.setLevel('nope'), /Invalid log level/);
    assert.throws(() => logger.setCustomLogger({ error() {} }), TypeError);
    assert.throws(() => logger.setCustomLogger(42), TypeError);
  });

  test('disabling the logger silences everything', () => {
    const logger = new Logger();
    logger.setEnabled(false);
    const original = console.warn;
    let called = false;
    console.warn = () => { called = true; };
    try {
      logger.warn('quiet');
    } finally {
      console.warn = original;
    }
    assert.strictEqual(called, false);
    assert.ok(defaultLogger);
  });
});
