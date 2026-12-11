'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { withSQLite, withJSON, rejects, makeDir, rm, QuantumDB } = require('./helpers');

const hostileKeys = [
  '',
  ' ',
  '\t',
  '\n',
  '  leading and trailing  ',
  'a"b',
  "a'b",
  'a;b',
  'a\\b',
  'a/b',
  'a\u0000b',
  'a\u0001b',
  'a\u001fb',
  'a\u007fb',
  'x'.repeat(257),
  '__proto__',
  'constructor',
  'prototype',
  '__proto__.polluted',
  'a.__proto__',
  'toString',
  'valueOf',
  'hasOwnProperty',
  '../../etc/passwd',
  '..\\..\\windows\\system32',
  'DROP TABLE data;--',
  "1' OR '1'='1",
  'key%',
  'key_',
  'key\\',
  '\uFDD0',
  '\uFFFE',
  'caf\u00e9',
  'cafe\u0301'
];

const hostileValues = [
  () => {},
  Symbol('x'),
  undefined
];

describe('hostile input', () => {
  test('reserved keys are rejected on every write path', async () => {
    await withSQLite({ batch: false }, async db => {
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        await rejects(db.set(key, 1), 'InvalidKey');
        await rejects(db.get(key), 'InvalidKey');
        await rejects(db.has(key), 'InvalidKey');
        await rejects(db.delete(key), 'InvalidKey');
        await rejects(db.push(key, 1), 'InvalidKey');
        await rejects(db.add(key, 1), 'InvalidKey');
        await rejects(db.bulkSet([{ key, value: 1 }]), 'InvalidKey');
        await rejects(db.bulkDelete([key]), 'InvalidKey');
      }
      assert.strictEqual({}.polluted, undefined);
      assert.deepStrictEqual(await db.getAll(), []);
    });
  });

  test('reserved keys are rejected on the JSON backend too', async () => {
    await withJSON({ batch: false }, async db => {
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        await rejects(db.set(key, { polluted: true }), 'InvalidKey');
        await rejects(db.get(key), 'InvalidKey');
      }
      assert.strictEqual({}.polluted, undefined);
    });
  });

  test('every hostile key is either rejected or stored faithfully', async () => {
    await withSQLite({ batch: false }, async db => {
      for (const key of hostileKeys) {
        let accepted = false;
        try {
          await db.set(key, 'value');
          accepted = true;
        } catch (error) {
          assert.strictEqual(error.name, 'InvalidKey', `unexpected error for ${JSON.stringify(key)}`);
        }

        if (accepted) {
          assert.strictEqual(await db.get(key), 'value', `round trip for ${JSON.stringify(key)}`);
          assert.strictEqual(await db.has(key), true);
          await db.delete(key);
        }
      }

      const stored = (await db.getAll()).map(entry => entry.key);
      assert.deepStrictEqual(stored, [], 'nothing may be left behind');
      assert.strictEqual({}.polluted, undefined);
    });
  });

  test('keys rejected by the JSON backend are rejected by SQLite', async () => {
    const dir = makeDir();
    try {
      const sql = new QuantumDB(path.join(dir, 'a.sqlite'), { batch: false });
      const json = new QuantumDB(path.join(dir, 'a.json'), { batch: false });
      for (const key of hostileKeys) {
        const sqlResult = await sql.set(key, 1).then(() => 'ok', error => error.name);
        const jsonResult = await json.set(key, 1).then(() => 'ok', error => error.name);
        assert.strictEqual(sqlResult, jsonResult, `backends disagree about ${JSON.stringify(key)}`);
      }
      await sql.destroy();
      await json.destroy();
    } finally {
      rm(dir);
    }
  });

  test('hostile values are rejected', async () => {
    await withSQLite({ batch: false }, async db => {
      for (const value of hostileValues) {
        await rejects(db.set('k', value), 'InvalidValue');
      }
      await rejects(db.bulkSet([{ key: 'k', value: undefined }]), 'InvalidValue');
      await rejects(db.bulkSet([{ key: 'k' }]), 'InvalidValue');
      await rejects(db.push('k', undefined), 'InvalidValue');
    });
  });

  test('circular structures are rejected but shared children are not', async () => {
    await withSQLite({ batch: false }, async db => {
      const circular = { name: 'a' };
      circular.self = circular;
      await rejects(db.set('c', circular), 'WriteError');

      const list = [1];
      list.push(list);
      await rejects(db.set('l', list), 'WriteError');

      const shared = { v: 1 };
      await db.set('dag', { left: shared, right: shared, list: [shared, shared] });
      const restored = await db.get('dag');
      assert.deepStrictEqual(restored, { left: { v: 1 }, right: { v: 1 }, list: [{ v: 1 }, { v: 1 }] });
    });
  });

  test('deeply nested values do not blow the stack', async () => {
    await withSQLite({ batch: false }, async db => {
      let deep = { end: true };
      for (let i = 0; i < 500; i++) {
        deep = { next: deep };
      }
      await db.set('deep', deep);
      assert.ok(await db.get('deep'));
    });
  });

  test('a malformed row is reported instead of returned as a string', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'corrupt.sqlite');
      const db = new QuantumDB(file, { batch: false });
      await db.set('good', 'value');
      await db.destroy();

      const raw = new Database(file);
      raw.prepare('INSERT INTO data (key, value) VALUES (?, ?)').run('bad', '{"unterminated":');
      raw.close();

      const reopened = new QuantumDB(file, { batch: false });
      const error = await rejects(reopened.get('bad'), 'ReadError');
      assert.match(error.message, /bad/);
      assert.strictEqual(await reopened.get('good'), 'value');
      await reopened.destroy();
    } finally {
      rm(dir);
    }
  });

  test('a malformed row breaks getAll and stream with a clear error', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'corrupt2.sqlite');
      const db = new QuantumDB(file, { batch: false });
      await db.set('good', 'value');
      await db.destroy();

      const raw = new Database(file);
      raw.prepare('INSERT INTO data (key, value) VALUES (?, ?)').run('bad', 'not json at all');
      raw.close();

      const reopened = new QuantumDB(file, { batch: false });
      await rejects(reopened.getAll(), 'ReadError');
      await rejects((async () => {
        for await (const entry of reopened.stream()) void entry;
      })(), 'ReadError');
      await reopened.destroy();
    } finally {
      rm(dir);
    }
  });

  test('a row with a NULL value is reported', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'null-row.sqlite');
      const db = new QuantumDB(file, { batch: false });
      await db.set('k', 1);
      await db.destroy();

      const raw = new Database(file);
      raw.prepare('UPDATE data SET value = NULL WHERE key = ?').run('k');
      raw.close();

      const reopened = new QuantumDB(file, { batch: false });
      await rejects(reopened.get('k'), 'ReadError');
      await reopened.destroy();
    } finally {
      rm(dir);
    }
  });

  test('a crafted type marker cannot turn a plain object into a Date', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'marker.sqlite');
      const db = new QuantumDB(file, { batch: false, cache: false });
      await db.set('k', { __type: 'Date', value: '2020-01-01T00:00:00.000Z' });
      const value = await db.get('k');
      assert.strictEqual(value instanceof Date, false);
      assert.deepStrictEqual(value, { __type: 'Date', value: '2020-01-01T00:00:00.000Z' });
      await db.destroy();
    } finally {
      rm(dir);
    }
  });

  test('a row written by an older version is still readable', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'legacy.sqlite');
      const db = new QuantumDB(file, { batch: false });
      await db.set('create', 'the file');
      await db.destroy();

      const raw = new Database(file);
      const insert = raw.prepare('INSERT INTO data (key, value) VALUES (?, ?)');
      insert.run('date', JSON.stringify({ __type: 'Date', value: '2019-03-04T05:06:07.000Z' }));
      insert.run('plain', JSON.stringify({ a: 1 }));
      insert.run('text', JSON.stringify('hello'));
      raw.close();

      const reopened = new QuantumDB(file, { batch: false });
      assert.ok((await reopened.get('date')) instanceof Date);
      assert.deepStrictEqual(await reopened.get('plain'), { a: 1 });
      assert.strictEqual(await reopened.get('text'), 'hello');
      await reopened.destroy();
    } finally {
      rm(dir);
    }
  });

  test('a JSON database file that is not an object is rejected', async () => {
    const dir = makeDir();
    try {
      const cases = {
        'array.json': '[1,2,3]',
        'string.json': '"hello"',
        'number.json': '42',
        'null.json': 'null',
        'broken.json': '{"a":',
        'empty.json': ''
      };
      for (const [name, content] of Object.entries(cases)) {
        const file = path.join(dir, name);
        fs.writeFileSync(file, content);
        const db = new QuantumDB(file, { batch: false });
        await rejects(db.get('a'), 'ReadError');
        await rejects(db.getAll(), 'ReadError');
        await db.destroy();
      }
    } finally {
      rm(dir);
    }
  });

  test('a crafted SQLite file is rejected cleanly', async () => {
    const dir = makeDir();
    try {
      const garbage = path.join(dir, 'garbage.sqlite');
      fs.writeFileSync(garbage, Buffer.from('this is definitely not a sqlite database'));

      const db = new QuantumDB(garbage, { batch: false });
      const error = await rejects(db.get('k'), 'ReadError');
      assert.strictEqual(typeof error.message, 'string');
      await db.destroy();
    } finally {
      rm(dir);
    }
  });

  test('a database without the expected table is reported', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'wrong-schema.sqlite');
      const raw = new Database(file);
      raw.exec('CREATE TABLE something_else (a TEXT)');
      raw.close();

      const db = new QuantumDB(file, { batch: false });
      await rejects(db.get('k'), 'ReadError');
      await db.destroy();
    } finally {
      rm(dir);
    }
  });

  test('error messages do not leak absolute paths', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'leak.json');
      fs.writeFileSync(file, '{broken');
      const db = new QuantumDB(file, { batch: false });
      const error = await rejects(db.get('k'), 'ReadError');
      assert.strictEqual(error.message.includes(dir), false, `message leaked a path: ${error.message}`);
      await db.destroy();
    } finally {
      rm(dir);
    }
  });

  test('a key that is exactly at the length limit is accepted', async () => {
    await withSQLite({ batch: false }, async db => {
      const key = 'k'.repeat(256);
      await db.set(key, 'v');
      assert.strictEqual(await db.get(key), 'v');
      await rejects(db.set('k'.repeat(257), 'v'), 'InvalidKey');
    });
  });

  test('SQL-looking keys and values are stored as data', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('sql', "'; DROP TABLE data; --");
      assert.strictEqual(await db.get('sql'), "'; DROP TABLE data; --");
      assert.strictEqual((await db.getAll()).length, 1);
    });
  });

  test('a value with a huge string is stored and read back', async () => {
    await withSQLite({ batch: false }, async db => {
      const value = 'x'.repeat(2 * 1024 * 1024);
      await db.set('huge', value);
      assert.strictEqual((await db.get('huge')).length, value.length);
    });
  });
});
