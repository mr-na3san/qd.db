'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { QuantumDB } = require('../src/index.js');
const {
  attempt, withDB, expectReject, expectThrow, expectEqual, expectTrue, noPollution, makeDir, cleanup, fail
} = require('./run.js');

/* ---------------------------------------------------------------- pollution */

const pollutionKeys = [
  '__proto__', 'constructor', 'prototype', '__proto__.polluted', 'constructor.prototype.polluted',
  'a.__proto__', 'a.constructor', '__defineGetter__', '__lookupGetter__', '__lookupSetter__',
  'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'toString', 'valueOf',
  '__proto__[polluted]', 'constructor[prototype][polluted]', 'prototype.polluted',
  'a/b/../../__proto__', '__PROTO__', '__proto', '_proto__', '__proto___',
  'Object.prototype.polluted', 'Array.prototype.polluted', 'Object', 'Function', 'Object.create',
  'eval', 'globalThis', 'process', 'require', 'module', 'exports', '__dirname', '__filename',
  'a.__proto__.polluted', '__proto__\u0000', ' __proto__', '__proto__ ', '__proto__:', 'proto'
];

for (const key of pollutionKeys) {
  attempt('prototype-pollution', `set with key ${JSON.stringify(key)}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      let accepted = false;
      try {
        await db.set(key, { polluted: true });
        accepted = true;
      } catch (error) {
        expectEqual(error.name, 'InvalidKey', `error type for ${JSON.stringify(key)}`);
      }
      if (accepted) {
        expectEqual(await db.get(key), { polluted: true }, 'round trip');
      }
      noPollution();
    });
  });
}

for (const key of ['__proto__', 'constructor', 'prototype']) {
  attempt('prototype-pollution', `bulkSet with reserved key ${key}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      await expectReject(db.bulkSet([{ key, value: { polluted: true } }]), 'InvalidKey');
      await expectReject(db.bulkSet([{ key: 'ok', value: 1 }, { key, value: 2 }]), 'InvalidKey');
      expectEqual(await db.getAll(), [], 'nothing stored');
      noPollution();
    });
  });

  attempt('prototype-pollution', `JSON backend with reserved key ${key}`, async () => {
    await withDB('json', { batch: false }, async db => {
      await expectReject(db.set(key, 1), 'InvalidKey');
      await expectReject(db.get(key), 'InvalidKey');
      await expectReject(db.has(key), 'InvalidKey');
      noPollution();
    });
  });
}

for (const field of ['__proto__', 'constructor', 'prototype', '__proto__.polluted', 'constructor.prototype']) {
  attempt('prototype-pollution', `query select of ${field}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      await db.set('a:1', { name: 'x' });
      const rows = await db.query().prefix('a:').select([field]).get();
      expectTrue(rows.length === 1, 'row missing');
      expectTrue(Object.getPrototypeOf(rows[0]) === Object.prototype, 'result prototype changed');
      noPollution();
    });
  });

  attempt('prototype-pollution', `query where on ${field}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      await db.set('a:1', { name: 'x' });
      const rows = await db.query().prefix('a:').where(field, '!=', 'nothing').get();
      expectTrue(rows.length <= 1, 'unexpected rows');
      noPollution();
    });
  });
}

/* ------------------------------------------------------------------- keys */

const hostileKeys = [
  '', ' ', '\t', '\n', '\r', '  x  ', 'a"b', "a'b", 'a;b', 'a\\b', 'a/b', 'a\u0000b',
  'a\u0001b', 'a\u001fb', 'a\u007fb', 'x'.repeat(257), '../../etc/passwd',
  '..\\..\\windows', 'DROP TABLE data;--', "1' OR '1'='1", 'key%', 'key_', 'key\\',
  '\uFDD0', '\uFFFE', 'cafe\u0301', '\uD800', 'a\uDC00b', 'ünïcødé', '🚀🚀', 'مرحبا',
  'key with spaces', 'key\twith\ttabs', 'a'.repeat(256), 'k'.repeat(255),
  '0', '-1', 'true', 'null', 'undefined', 'NaN', 'Infinity',
  'a:b:c', 'a::b', ':leading', 'trailing:', '.', '..', '...', '~', '*', '?', '#', '@', '$',
  '%s', '%d', '{}', '[]', '{{}}', '<script>', '</script>', '&amp;', '\u200b', '\uFEFF',
  'line1\nline2', 'key\r\n', 'tab\tseparated'
];

for (const key of hostileKeys) {
  attempt('hostile-keys', `set/get/delete key ${JSON.stringify(key).slice(0, 40)}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      let accepted = false;
      try {
        await db.set(key, 'value');
        accepted = true;
      } catch (error) {
        expectEqual(error.name, 'InvalidKey', 'error type');
      }
      if (accepted) {
        expectEqual(await db.get(key), 'value', 'round trip');
        expectEqual(await db.has(key), true, 'has');
        expectEqual((await db.startsWith(key)).includes(key), true, 'startsWith');
        await db.delete(key);
        expectEqual(await db.get(key), undefined, 'after delete');
      }
    });
  });
}

const nonStringKeys = [0, 1, -1, 1.5, NaN, true, false, null, undefined, {}, [], () => {}, Symbol('k'), 10n];
for (const key of nonStringKeys) {
  attempt('hostile-keys', `non-string key ${String(key).slice(0, 20)}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      await expectReject(db.set(key, 1), 'InvalidKey');
      await expectReject(db.get(key), 'InvalidKey');
      await expectReject(db.delete(key), 'InvalidKey');
      await expectReject(db.has(key), 'InvalidKey');
      await expectReject(db.bulkDelete([key]), 'InvalidKey');
    });
  });
}

/* ----------------------------------------------------------------- values */

const hostileValues = [
  ['undefined', undefined],
  ['function', () => {}],
  ['async function', async () => {}],
  ['generator', function* gen() {}],
  ['symbol', Symbol('s')],
  ['symbol iterator', Symbol.iterator]
];

for (const [label, value] of hostileValues) {
  attempt('hostile-values', `set a ${label}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      await expectReject(db.set('k', value), 'InvalidValue');
      await expectReject(db.push('k', value), 'InvalidValue');
      await expectReject(db.bulkSet([{ key: 'k', value }]), 'InvalidValue');
      expectEqual(await db.get('k'), undefined, 'nothing stored');
    });
  });
}

const oddValues = [
  ['circular object', () => { const o = { a: 1 }; o.self = o; return o; }],
  ['circular array', () => { const a = [1]; a.push(a); return a; }],
  ['deep circular', () => { const root = { a: { b: {} } }; root.a.b.back = root; return root; }],
  ['invalid date', () => new Date('nope')],
  ['proxy that throws', () => new Proxy({}, { ownKeys() { throw new Error('trap'); } })],
  ['object with throwing getter', () => ({ get boom() { throw new Error('getter'); } })],
  ['class instance', () => new (class Point { constructor() { this.x = 1; } })()],
  ['frozen object', () => Object.freeze({ a: 1 })],
  ['sealed object', () => Object.seal({ a: 1 })],
  ['null prototype object', () => Object.assign(Object.create(null), { a: 1 })],
  ['sparse array', () => { const a = []; a[5] = 1; return a; }],
  ['array with undefined', () => [1, undefined, 3]],
  ['array with functions', () => [1, () => {}]],
  ['nested symbols', () => ({ s: Symbol('x') })],
  ['huge number', () => Number.MAX_SAFE_INTEGER + 10],
  ['tiny number', () => Number.MIN_VALUE],
  ['negative zero', () => -0],
  ['empty string', () => ''],
  ['very long string', () => 'x'.repeat(100000)],
  ['unicode string', () => '🚀 مرحبا ünïcødé \u0000'],
  ['regex with flags', () => /a/gimsuy],
  ['empty set', () => new Set()],
  ['empty map', () => new Map()],
  ['buffer', () => Buffer.alloc(0)],
  ['bigint negative', () => -123n],
  ['bigint huge', () => 2n ** 200n],
  ['typed array', () => new BigInt64Array([1n])],
  ['arraybuffer', () => new ArrayBuffer(8)]
];

for (const [label, factory] of oddValues) {
  attempt('hostile-values', `set a ${label}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      let value;
      try {
        value = factory();
      } catch (error) {
        return; // the payload itself could not be built; nothing to test
      }
      let stored = false;
      try {
        await db.set('k', value);
        stored = true;
      } catch (error) {
        expectTrue(['WriteError', 'InvalidValue'].includes(error.name), `unexpected error ${error.name}: ${error.message}`);
      }
      if (stored) {
        const back = await db.get('k');
        expectTrue(back !== undefined || value === undefined, 'value vanished');
      }
      noPollution();
    });
  });
}

/* ----------------------------------------------------------- malformed rows */

const malformedRows = [
  ['truncated json', '{"a":'],
  ['plain text', 'hello world'],
  ['empty string', ''],
  ['json null', 'null'],
  ['json number', '42'],
  ['json string', '"text"'],
  ['json array', '[1,2,3]'],
  ['bad marker date', '{"__type":"Date","value":"nope"}'],
  ['bad marker bigint', '{"__type":"BigInt","value":"abc"}'],
  ['bad marker set', '{"__type":"Set"}'],
  ['bad marker map', '{"__type":"Map","value":[1]}'],
  ['bad marker buffer', '{"__type":"Buffer","value":42}'],
  ['unknown marker', '{"__type":"Future","x":1}'],
  ['nested marker', '{"__type":"Object","value":{"__type":"Date","value":"2020-01-01T00:00:00.000Z"}}'],
  ['prototype key inside', '{"__proto__":{"polluted":true}}'],
  ['very deep json', '['.repeat(200) + ']'.repeat(200)],
  ['unicode escape', '{"a":"\\u0000"}'],
  ['huge row', JSON.stringify('x'.repeat(500000))]
];

for (const [label, row] of malformedRows) {
  attempt('malformed-rows', `read a row containing ${label}`, async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'row.sqlite');
      const seed = new QuantumDB(file, { batch: false });
      await seed.set('good', 'value');
      await seed.destroy();

      const raw = new Database(file);
      raw.prepare('INSERT INTO data (key, value) VALUES (?, ?)').run('bad', row);
      raw.close();

      const db = new QuantumDB(file, { batch: false, cache: false });
      let value;
      let error = null;
      try {
        value = await db.get('bad');
      } catch (caught) {
        error = caught;
      }

      if (error) {
        expectEqual(error.name, 'ReadError', 'error type');
        expectTrue(error.message.includes('bad'), 'error should name the key');
      } else {
        expectTrue(value !== undefined, 'value was dropped silently');
      }

      expectEqual(await db.get('good'), 'value', 'other rows still readable');
      noPollution();
      await db.destroy();
    } finally {
      cleanup(dir);
    }
  });
}

for (const [label, sql] of [
  ['NULL value', 'UPDATE data SET value = NULL WHERE key = ?'],
  ['integer value', 'UPDATE data SET value = 123 WHERE key = ?'],
  ['blob value', "UPDATE data SET value = x'00ff' WHERE key = ?"],
  ['empty text value', "UPDATE data SET value = '' WHERE key = ?"]
]) {
  attempt('malformed-rows', `read a row with a ${label}`, async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'row.sqlite');
      const seed = new QuantumDB(file, { batch: false });
      await seed.set('k', 'value');
      await seed.destroy();

      const raw = new Database(file);
      raw.prepare(sql).run('k');
      raw.close();

      const db = new QuantumDB(file, { batch: false, cache: false });
      let error = null;
      let value;
      try {
        value = await db.get('k');
      } catch (caught) {
        error = caught;
      }
      expectTrue(error !== null || value !== undefined, 'the row must be reported or read, not silently dropped');
      if (error) expectEqual(error.name, 'ReadError', 'error type');
      await db.destroy();
    } finally {
      cleanup(dir);
    }
  });
}

/* ---------------------------------------------------------- crafted files */

const craftedFiles = [
  ['empty file', Buffer.alloc(0)],
  ['random bytes', Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe])],
  ['sqlite header only', Buffer.from('SQLite format 3\u0000')],
  ['text file', Buffer.from('this is not a database')],
  ['json array', Buffer.from('[1,2,3]')],
  ['json string', Buffer.from('"x"')],
  ['json number', Buffer.from('42')],
  ['json null', Buffer.from('null')],
  ['broken json', Buffer.from('{"a":')],
  ['json with proto', Buffer.from('{"__proto__":{"polluted":true},"ok":1}')],
  ['json with constructor', Buffer.from('{"constructor":{"prototype":{"polluted":true}}}')],
  ['json nested deep', Buffer.from('{"a":' + '['.repeat(100) + ']'.repeat(100) + '}')],
  ['json huge value', Buffer.from(JSON.stringify({ k: 'x'.repeat(100000) }))],
  ['json duplicate keys', Buffer.from('{"a":1,"a":2}')],
  ['json with bom', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')])],
  ['json trailing garbage', Buffer.from('{"a":1} garbage')],
  ['json with null byte', Buffer.from('{"a":"\\u0000"}')]
];

for (const [label, bytes] of craftedFiles) {
  for (const ext of ['json', 'sqlite']) {
    attempt('crafted-files', `${ext} database containing ${label}`, async () => {
      const dir = makeDir();
      try {
        const file = path.join(dir, `crafted.${ext}`);
        fs.writeFileSync(file, bytes);
        const db = new QuantumDB(file, { batch: false, cache: false });
        let outcome = 'ok';
        try {
          await db.get('a');
          await db.getAll();
        } catch (error) {
          outcome = error.name;
        }
        expectTrue(['ok', 'ReadError', 'WriteError'].includes(outcome), `unexpected ${outcome}`);
        noPollution();
        await db.destroy();
      } finally {
        cleanup(dir);
      }
    });
  }
}

for (const [label, ddl] of [
  ['no tables', ''],
  ['wrong table name', 'CREATE TABLE other (a TEXT)'],
  ['wrong columns', 'CREATE TABLE data (id INTEGER, payload TEXT)'],
  ['data as a view', 'CREATE TABLE base (key TEXT, value TEXT); CREATE VIEW data AS SELECT * FROM base'],
  ['duplicate rows allowed', 'CREATE TABLE data (key TEXT, value TEXT)']
]) {
  attempt('crafted-files', `sqlite database with ${label}`, async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'schema.sqlite');
      const raw = new Database(file);
      if (ddl) raw.exec(ddl);
      raw.close();

      const db = new QuantumDB(file, { batch: false, cache: false });
      let outcome = 'ok';
      try {
        await db.get('a');
        await db.getAll();
      } catch (error) {
        outcome = error.name;
      }
      expectTrue(['ok', 'ReadError', 'WriteError'].includes(outcome), `unexpected ${outcome}`);
      await db.destroy();
    } finally {
      cleanup(dir);
    }
  });
}

/* ------------------------------------------------------- transaction abuse */

const transactionAbuse = [
  ['callback throws', async tx => { tx.set('a', 1); throw new Error('boom'); }],
  ['callback rejects later', async tx => { tx.set('a', 1); await new Promise((_, r) => setTimeout(() => r(new Error('late')), 1)); }],
  ['callback returns a value', async tx => { tx.set('a', 1); return 'result'; }],
  ['callback is synchronous', tx => { tx.set('a', 1); }],
  ['invalid key', async tx => { tx.set('', 1); }],
  ['invalid value', async tx => { tx.set('a', undefined); }],
  ['reserved key', async tx => { tx.set('__proto__', 1); }],
  ['delete missing key', async tx => { tx.delete('missing'); }],
  ['read missing key', async tx => { const v = await tx.get('missing'); expectEqual(v, undefined, 'missing read'); }],
  ['write then delete', async tx => { tx.set('a', 1); tx.delete('a'); }],
  ['delete then write', async tx => { tx.set('a', 1); tx.delete('a'); tx.set('a', 2); }],
  ['circular value', async tx => { const o = {}; o.self = o; tx.set('a', o); }],
  ['huge value', async tx => { tx.set('a', 'x'.repeat(200000)); }],
  ['many keys', async tx => { for (let i = 0; i < 300; i++) tx.set(`k${i}`, i); }],
  ['nested transaction', async tx => { tx.set('a', 1); await Promise.resolve(); }],
  ['throw after many writes', async tx => { for (let i = 0; i < 100; i++) tx.set(`k${i}`, i); throw new Error('late boom'); }],
  ['error with a path in the message', async tx => { tx.set('a', 1); throw new Error('failed at /etc/secret/db.sqlite'); }],
  ['error without a message', async tx => { throw new Error(); }]
];

for (const [label, body] of transactionAbuse) {
  attempt('transaction-abuse', `transaction whose ${label}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      await db.set('before', 'value');
      let error = null;
      try {
        await db.transaction(body);
      } catch (caught) {
        error = caught;
      }
      if (error) {
        expectTrue(['TransactionError', 'InvalidKey', 'InvalidValue'].includes(error.name), `unexpected ${error.name}`);
        expectEqual(await db.get('before'), 'value', 'pre-existing data');
      }
      // The connection must still be usable either way.
      await db.set('after', 'value');
      expectEqual(await db.get('after'), 'value', 'connection usable afterwards');
      noPollution();
    });
  });
}

for (const [label, body] of [
  ['nested transaction', async db => { await db.transaction(async tx => { tx.set('a', 1); await db.transaction(async inner => inner.set('b', 2)); }); }],
  ['nested failing transaction', async db => { await db.transaction(async tx => { tx.set('a', 1); await db.transaction(async () => { throw new Error('inner'); }); }); }],
  ['restore inside a transaction', async db => { await db.transaction(async () => { await db.restore('/tmp/none.json'); }); }],
  ['clear inside a transaction', async db => { await db.transaction(async () => { await db.clear(); throw new Error('abort'); }); }],
  ['bulk operations inside a transaction', async db => { await db.transaction(async () => { await db.bulkSet([{ key: 'x', value: 1 }]); await db.bulkDelete(['x']); throw new Error('abort'); }); }]
]) {
  attempt('transaction-abuse', label, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      await db.set('keep', 1);
      try {
        await body(db);
      } catch (error) {
        expectTrue(['TransactionError', 'ReadError', 'InvalidKey'].includes(error.name), `unexpected ${error.name}`);
      }
      await db.set('after', 2);
      expectEqual(await db.get('after'), 2, 'connection usable afterwards');
    });
  });
}

attempt('transaction-abuse', 'many concurrent transactions', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('n', 0);
    const runs = [];
    for (let i = 0; i < 20; i++) {
      runs.push(db.transaction(async tx => {
        const value = await tx.get('n');
        tx.set('n', value + 1);
      }));
    }
    await Promise.all(runs);
    expectEqual(await db.get('n'), 20, 'counter');
  });
});

attempt('transaction-abuse', 'transaction after destroy', async () => {
  const dir = makeDir();
  try {
    const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batch: false });
    await db.set('k', 1);
    await db.destroy();
    await expectReject(db.transaction(async () => {}), 'Error');
  } finally {
    cleanup(dir);
  }
});

/* ---------------------------------------------------------- watcher storms */

const watcherPayloads = [
  ['exact key', 'k'],
  ['wildcard', '*'],
  ['prefix wildcard', 'k:*'],
  ['suffix wildcard', '*:end'],
  ['regex', /^k/],
  ['global regex', /^k/g],
  ['empty string', ''],
  ['very long pattern', 'k'.repeat(200)],
  ['dot star', '.*'],
  ['bracket pattern', '[a-z]*'],
  ['question mark', 'k?'],
  ['dollar', '$'],
  ['caret', '^k'],
  ['pipe', 'k|other'],
  ['parens', '(k)']
];

for (const [label, pattern] of watcherPayloads) {
  attempt('watcher-storms', `watcher with a ${label} pattern`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      let calls = 0;
      const id = db.watch(pattern, () => { calls++; });
      for (let i = 0; i < 50; i++) {
        await db.set(`k:${i}`, i);
      }
      expectTrue(calls <= 50, 'watcher called more often than events fired');
      db.unwatch(id);
      expectEqual(db.watcherManager.watcherErrors.size, 0, 'error bookkeeping released');
    });
  });
}

for (const [label, callback] of [
  ['throws every time', () => { throw new Error('always'); }],
  ['throws on the first call', (() => { let first = true; return () => { if (first) { first = false; throw new Error('once'); } }; })()],
  ['mutates the database', null],
  ['unwatches itself', null],
  ['adds another watcher', null]
]) {
  attempt('watcher-storms', `watcher that ${label}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      let id;
      if (label === 'mutates the database') {
        id = db.watch('k', () => { db.set('other', 1).catch(() => {}); });
      } else if (label === 'unwatches itself') {
        id = db.watch('k', () => { db.unwatch(id); });
      } else if (label === 'adds another watcher') {
        id = db.watch('k', () => { if (!db.added) { db.added = true; db.watch('k2', () => {}); } });
      } else {
        id = db.watch('k', callback);
      }

      for (let i = 0; i < 30; i++) {
        await db.set('k', i);
      }
      await db.flush();
      expectTrue(db.getStats().watchers <= 1000, 'watcher count');
    });
  });
}

attempt('watcher-storms', 'one thousand watchers on the same key', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    let total = 0;
    for (let i = 0; i < 1000; i++) {
      db.watch('k', () => { total++; });
    }
    await db.set('k', 1);
    expectEqual(total, 1000, 'every watcher fired');
    expectThrow(() => db.watch('k', () => {}), 'Error', 'watcher limit');
  });
});

attempt('watcher-storms', 'a listener that throws on every event type', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    for (const name of ['set', 'delete', 'push', 'pull', 'add', 'subtract', 'clear', 'error']) {
      db.on(name, () => { throw new Error(`listener for ${name}`); });
    }
    await db.set('a', 1);
    await db.push('list', 1);
    await db.pull('list', 1);
    await db.add('n', 1);
    await db.subtract('n', 1);
    await db.delete('a');
    await db.clear();
    expectEqual(await db.get('a'), undefined, 'operations still completed');
  });
});

attempt('watcher-storms', 'a watcher storm with unawaited writes', async () => {
  await withDB('sqlite', {}, async db => {
    let calls = 0;
    db.watch('storm:*', () => { calls++; });
    const writes = [];
    for (let i = 0; i < 500; i++) {
      writes.push(db.set(`storm:${i}`, i));
    }
    await Promise.all(writes);
    expectEqual(calls, 500, 'event count');
    expectEqual(db.getStats().watchers, 1, 'watcher count');
  });
});

/* ------------------------------------------------------- concurrent handles */

attempt('concurrent-handles', 'two handles writing the same key', async () => {
  const dir = makeDir();
  try {
    const file = path.join(dir, 'shared.sqlite');
    const a = new QuantumDB(file, { batch: false, cache: false });
    const b = new QuantumDB(file, { batch: false, cache: false });
    for (let i = 0; i < 30; i++) {
      await a.set('k', `a${i}`);
      await b.set('k', `b${i}`);
    }
    expectEqual(await a.get('k'), 'b29', 'last write wins');
    await a.destroy();
    await b.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('concurrent-handles', 'two handles on a JSON file', async () => {
  const dir = makeDir();
  try {
    const file = path.join(dir, 'shared.json');
    const a = new QuantumDB(file, { batch: false, cache: false });
    const b = new QuantumDB(file, { batch: false, cache: false });
    await a.set('x', 1);
    await b.set('y', 2);
    const seenByA = (await a.getAll()).map(entry => entry.key).sort();
    expectEqual(seenByA, ['x', 'y'], 'both writes visible');
    await a.destroy();
    await b.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('concurrent-handles', 'destroying one handle while the other writes', async () => {
  const dir = makeDir();
  try {
    const file = path.join(dir, 'shared.sqlite');
    const a = new QuantumDB(file, { batch: false });
    const b = new QuantumDB(file, { batch: false });
    await a.set('x', 1);
    await a.destroy();
    await b.set('y', 2);
    expectEqual(await b.get('y'), 2, 'second handle still works');
    await b.destroy();
    const c = new QuantumDB(file, { batch: false });
    expectEqual((await c.getAll()).length, 2, 'both writes survived');
    await c.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('concurrent-handles', 'parallel writes on one handle', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    const writes = [];
    for (let i = 0; i < 200; i++) writes.push(db.set(`k${i}`, i));
    await Promise.all(writes);
    expectEqual((await db.getAll()).length, 200, 'entry count');
  });
});

attempt('concurrent-handles', 'parallel JSON writes on one handle', async () => {
  await withDB('json', { batch: false }, async db => {
    const writes = [];
    for (let i = 0; i < 50; i++) writes.push(db.set(`k${i}`, i));
    await Promise.all(writes);
    expectEqual((await db.getAll()).length, 50, 'entry count');
  });
});

attempt('concurrent-handles', 'parallel add on one key', async () => {
  await withDB('sqlite', {}, async db => {
    const runs = [];
    for (let i = 0; i < 50; i++) runs.push(db.add('n', 1));
    await Promise.all(runs);
    expectEqual(await db.get('n'), 50, 'counter');
  });
});

attempt('concurrent-handles', 'streaming while another handle writes', async () => {
  const dir = makeDir();
  try {
    const file = path.join(dir, 'shared.sqlite');
    const reader = new QuantumDB(file, { batch: false, cache: false });
    const writer = new QuantumDB(file, { batch: false, cache: false });
    for (let i = 0; i < 20; i++) await writer.set(`k${i}`, i);

    let count = 0;
    for await (const entry of reader.stream()) {
      count++;
      await writer.set(`w${entry.key}`, 1);
    }
    expectTrue(count >= 20, 'stream saw the original rows');
    await reader.destroy();
    await writer.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('concurrent-handles', 'backup while another handle writes', async () => {
  const dir = makeDir();
  try {
    const file = path.join(dir, 'shared.sqlite');
    const writer = new QuantumDB(file, { batch: false, cache: false });
    const reader = new QuantumDB(file, { batch: false, cache: false });
    for (let i = 0; i < 20; i++) await writer.set(`k${i}`, i);

    const target = path.join(dir, 'snapshot.json');
    await Promise.all([
      reader.backup(target),
      (async () => { for (let i = 0; i < 20; i++) await writer.set(`x${i}`, i); })()
    ]);
    expectTrue(fs.existsSync(target), 'backup exists');
    JSON.parse(fs.readFileSync(target, 'utf8'));
    await reader.destroy();
    await writer.destroy();
  } finally {
    cleanup(dir);
  }
});

/* ------------------------------------------------------ backup bad paths */

const badBackupPaths = [
  ['empty string', ''],
  ['whitespace', '   '],
  ['null', null],
  ['undefined', undefined],
  ['number', 42],
  ['object', {}],
  ['array', []],
  ['existing directory', (dir) => dir],
  ['read-only directory', (dir) => { const ro = path.join(dir, 'ro'); fs.mkdirSync(ro); fs.chmodSync(ro, 0o500); return path.join(ro, 'x.json'); }],
  ['path through a file', (dir) => { const f = path.join(dir, 'plain'); fs.writeFileSync(f, 'x'); return path.join(f, 'x.json'); }],
  ['over-long name', (dir) => path.join(dir, `${'a'.repeat(300)}.json`)],
  ['null byte in name', (dir) => path.join(dir, 'a\u0000b.json')],
  ['the database itself', (dir, file) => file],
  ['dot path', (dir) => path.join(dir, '.')],
  ['dot dot path', (dir) => path.join(dir, '..')]
];

for (const [label, target] of badBackupPaths) {
  attempt('backup-bad-paths', `backup to ${label}`, async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'db.sqlite');
      const db = new QuantumDB(file, { batch: false });
      await db.set('k', 1);
      const destination = typeof target === 'function' ? target(dir, file) : target;
      let error = null;
      try {
        await db.backup(destination);
      } catch (caught) {
        error = caught;
      }
      if (error) {
        expectTrue(['WriteError', 'TypeError'].includes(error.name), `unexpected ${error.name}: ${error.message}`);
      } else {
        // A relative or odd but usable path is allowed to succeed; the database
        // must still be readable afterwards.
        expectEqual(await db.get('k'), 1, 'database still readable');
      }
      expectEqual(await db.get('k'), 1, 'database still readable');
      await db.destroy();
    } finally {
      cleanup(dir);
    }
  });
}

for (const [label, content] of [
  ['empty file', ''],
  ['not json', 'nope'],
  ['json array', '[1,2]'],
  ['missing data', '{"version":"6.2.3"}'],
  ['bad version', '{"version":"x","timestamp":"2020-01-01T00:00:00.000Z","data":{}}'],
  ['bad timestamp', '{"version":"6.2.3","timestamp":"never","data":{}}'],
  ['entries mismatch', '{"version":"6.2.3","timestamp":"2020-01-01T00:00:00.000Z","data":{"a":1},"entries":9}'],
  ['reserved key', '{"version":"6.2.3","timestamp":"2020-01-01T00:00:00.000Z","data":{"__proto__":{"polluted":true}},"entries":1}'],
  ['quoted key', '{"version":"6.2.3","timestamp":"2020-01-01T00:00:00.000Z","data":{"a\\"b":1},"entries":1}'],
  ['null value entry', '{"version":"6.2.3","timestamp":"2020-01-01T00:00:00.000Z","data":{"a":null},"entries":1}'],
  ['data as array', '{"version":"6.2.3","timestamp":"2020-01-01T00:00:00.000Z","data":[1,2],"entries":2}'],
  ['truncated', '{"version":"6.2.3","timestamp":"2020-01-01T00:00:00.000Z","data":{"a":'],
  ['deeply nested', '{"version":"6.2.3","timestamp":"2020-01-01T00:00:00.000Z","data":{"a":' + '['.repeat(300) + ']'.repeat(300) + '},"entries":1}'],
  ['future version', '{"version":"99.0.0","timestamp":"2020-01-01T00:00:00.000Z","data":{"a":1},"entries":1}']
]) {
  attempt('import-export-garbage', `restore from a file with ${label}`, async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'db.sqlite');
      const db = new QuantumDB(file, { batch: false });
      await db.set('keep', 'me');
      const backupFile = path.join(dir, 'garbage.json');
      fs.writeFileSync(backupFile, content);

      let error = null;
      try {
        await db.restore(backupFile);
      } catch (caught) {
        error = caught;
      }
      if (error) {
        expectTrue(['ReadError', 'WriteError'].includes(error.name), `unexpected ${error.name}: ${error.message}`);
        expectEqual(await db.get('keep'), 'me', 'existing data preserved');
      }
      noPollution();
      await db.destroy();
    } finally {
      cleanup(dir);
    }
  });
}

attempt('import-export-garbage', 'restore from the database file itself', async () => {
  const dir = makeDir();
  try {
    const file = path.join(dir, 'db.sqlite');
    const db = new QuantumDB(file, { batch: false });
    await db.set('keep', 1);
    await expectReject(db.restore(file), 'ReadError');
    expectEqual(await db.get('keep'), 1, 'data preserved');
    await db.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('import-export-garbage', 'restore a backup of another backend', async () => {
  const dir = makeDir();
  try {
    const jsonFile = path.join(dir, 'src.json');
    const source = new QuantumDB(jsonFile, { batch: false });
    await source.set('a', { x: 1 });
    const target = path.join(dir, 'backup.json');
    await source.backup(target);
    await source.destroy();

    const sqlFile = path.join(dir, 'dst.sqlite');
    const destination = new QuantumDB(sqlFile, { batch: false });
    await destination.restore(target);
    expectEqual(await destination.get('a'), { x: 1 }, 'value crossed backends');
    await destination.destroy();
  } finally {
    cleanup(dir);
  }
});

/* ------------------------------------------------------------- query abuse */

const badQueries = [
  ['non-string prefix', q => q.prefix(42)],
  ['empty prefix', q => q.prefix('')],
  ['whitespace prefix', q => q.prefix('  ')],
  ['wildcard prefix', q => q.prefix('a%')],
  ['underscore prefix', q => q.prefix('a_')],
  ['backslash prefix', q => q.prefix('a\\')],
  ['null prefix', q => q.prefix(null)],
  ['non-regex keyMatches', q => q.keyMatches('a')],
  ['null keyMatches', q => q.keyMatches(null)],
  ['empty field', q => q.where('', '=', 1)],
  ['unknown operator', q => q.where('a', '<>', 1)],
  ['sql injection operator', q => q.where('a', '= 1 OR 1=1 --', 1)],
  ['undefined value', q => q.where('a', '=', undefined)],
  ['in with a string', q => q.where('a', 'in', 'abc')],
  ['in with a number', q => q.where('a', 'in', 1)],
  ['limit zero', q => q.limit(0)],
  ['limit negative', q => q.limit(-1)],
  ['limit float', q => q.limit(1.5)],
  ['limit string', q => q.limit('10')],
  ['offset negative', q => q.offset(-5)],
  ['offset float', q => q.offset(0.5)],
  ['sort empty field', q => q.sort('')],
  ['sort bad order', q => q.sort('a', 'up')],
  ['sort numeric order', q => q.sort('a', 1)],
  ['select undefined', q => q.select(undefined)],
  ['whereMultiple not an array', q => q.whereMultiple('x')],
  ['whereMultiple null entry', q => q.whereMultiple([null])],
  ['whereMultiple bad operator', q => q.whereMultiple([{ field: 'a', operator: '~', value: 1 }])],
  ['huge limit', q => q.limit(Number.MAX_SAFE_INTEGER)],
  ['huge offset', q => q.offset(Number.MAX_SAFE_INTEGER)]
];

for (const [label, build] of badQueries) {
  attempt('query-abuse', `query with ${label}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      await db.set('a:1', { a: 1 });
      let error = null;
      let rows;
      try {
        const query = db.query();
        const result = build(query);
        rows = result && typeof result.get === 'function' ? await result.get() : undefined;
      } catch (caught) {
        error = caught;
      }
      if (error) {
        expectTrue(['TypeError', 'Error'].includes(error.name), `unexpected ${error.name}`);
      } else {
        expectTrue(Array.isArray(rows) || rows === undefined, 'query returned something unusable');
      }
    });
  });
}

for (const [label, path] of [
  ['prototype', 'constructor.prototype'],
  ['proto', '__proto__'],
  ['nested proto', 'a.__proto__.b'],
  ['constructor', 'constructor'],
  ['deep path', 'a.b.c.d.e.f'],
  ['array index', 'a.0.b']
]) {
  attempt('query-abuse', `nested field path ${label}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      await db.set('a:1', { a: { b: 1 } });
      const rows = await db.query().prefix('a:').where(path, '=', 'anything').get();
      expectTrue(rows.length <= 1, 'rows');
      noPollution();
    });
  });
}

attempt('query-abuse', 'query after destroy', async () => {
  const dir = makeDir();
  try {
    const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batch: false });
    await db.destroy();
    expectThrow(() => db.query(), 'Error', 'query after destroy');
  } finally {
    cleanup(dir);
  }
});

attempt('query-abuse', 'a catastrophic regex', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    for (let i = 0; i < 50; i++) await db.set(`k${i}`, i);
    const rows = await db.query().keyMatches(/^(a+)+$/).get();
    expectEqual(rows.length, 0, 'no matches');
  });
});

attempt('query-abuse', 'pluck of a missing field', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('a:1', { a: 1 });
    expectEqual(await db.query().prefix('a:').pluck('nope'), [], 'pluck result');
  });
});

/* ------------------------------------------------------------- cache abuse */

const cacheOptions = [
  ['size one', { cacheSize: 1 }],
  ['zero ttl', { cacheTTL: 0 }],
  ['tiny memory', { cacheMaxMemoryMB: 0.001 }],
  ['large size', { cacheSize: 100000 }],
  ['no cache', { cache: false }]
];

for (const [label, options] of cacheOptions) {
  attempt('cache-abuse', `cache configured with ${label}`, async () => {
    await withDB('sqlite', Object.assign({ batch: false }, options), async db => {
      for (let i = 0; i < 200; i++) {
        await db.set(`k${i}`, 'x'.repeat(100));
      }
      for (let i = 0; i < 200; i++) {
        expectEqual(await db.get(`k${i}`), 'x'.repeat(100), 'value');
      }
      if (db.getStats().cache) {
        expectTrue(Number(db.getStats().cache.memoryMB) <= Number(db.getStats().cache.maxMemoryMB) + 0.01, 'memory limit');
      }
    });
  });
}

for (const [label, options] of [
  ['cacheSize zero', { cacheSize: 0 }],
  ['cacheSize negative', { cacheSize: -1 }],
  ['cacheSize float', { cacheSize: 1.5 }],
  ['cacheTTL negative', { cacheTTL: -1 }],
  ['cacheTTL float', { cacheTTL: 1.5 }],
  ['cacheMaxMemoryMB zero', { cacheMaxMemoryMB: 0 }],
  ['cacheMaxMemoryMB negative', { cacheMaxMemoryMB: -1 }],
  ['cache as a string', { cache: 'yes' }],
  ['batch as a number', { batch: 1 }],
  ['unknown option', { nope: true }],
  ['timeout zero', { timeout: 0 }],
  ['batchSize zero', { batchSize: 0 }],
  ['batchDelay negative', { batchDelay: -1 }],
  ['operationTimeout zero', { operationTimeout: 0 }],
  ['walMode as a string', { walMode: 'yes' }]
]) {
  attempt('cache-abuse', `constructor rejects ${label}`, async () => {
    const dir = makeDir();
    try {
      expectThrow(() => new QuantumDB(path.join(dir, 'x.sqlite'), options), ['TypeError', 'Error'], label);
    } finally {
      cleanup(dir);
    }
  });
}

attempt('cache-abuse', 'a cache full of large values', async () => {
  await withDB('sqlite', { batch: false, cacheMaxMemoryMB: 0.01 }, async db => {
    for (let i = 0; i < 20; i++) {
      await db.set(`k${i}`, 'x'.repeat(5000));
      await db.get(`k${i}`);
    }
    expectTrue(Number(db.getStats().cache.memoryMB) <= 0.02, 'memory stays near the limit');
    for (let i = 0; i < 20; i++) {
      expectEqual((await db.get(`k${i}`)).length, 5000, 'value length');
    }
  });
});

/* --------------------------------------------------------------- api misuse */

attempt('api-misuse', 'every method after destroy', async () => {
  const dir = makeDir();
  try {
    const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batch: false });
    await db.set('k', 1);
    await db.destroy();
    const calls = [
      () => db.get('k'), () => db.set('k', 2), () => db.delete('k'), () => db.has('k'),
      () => db.getAll(), () => db.clear(), () => db.add('n', 1), () => db.push('a', 1),
      () => db.bulkSet([{ key: 'a', value: 1 }]), () => db.bulkDelete(['a']),
      () => db.findKeys(/a/), () => db.startsWith('a'), () => db.backup('/tmp/x.json'),
      () => db.restore('/tmp/x.json'), () => db.listBackups('/tmp'), () => db.warmCache('*')
    ];
    for (const call of calls) {
      await expectReject(call(), 'Error', 'call after destroy');
    }
  } finally {
    cleanup(dir);
  }
});

attempt('api-misuse', 'bulkSet with malformed entries', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    for (const entries of [[null], [undefined], [42], ['x'], [{}], [{ key: 'a' }], [{ value: 1 }], [{ key: 'a', value: undefined }]]) {
      await expectReject(db.bulkSet(entries), ['InvalidValue', 'InvalidKey', 'TypeError'], 'bulkSet entry');
    }
    await expectReject(db.bulkSet('nope'), 'TypeError');
    expectEqual(await db.getAll(), [], 'nothing stored');
  });
});

attempt('api-misuse', 'bulkDelete with malformed keys', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await expectReject(db.bulkDelete('nope'), 'InvalidValue');
    await expectReject(db.bulkDelete([null]), 'InvalidKey');
    await expectReject(db.bulkDelete(['ok', '']), 'InvalidKey');
    expectEqual(await db.getAll(), [], 'nothing stored');
  });
});

attempt('api-misuse', 'stream broken out of early', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    for (let i = 0; i < 50; i++) await db.set(`k${i}`, i);
    let seen = 0;
    for await (const entry of db.stream()) {
      seen++;
      if (seen === 5) break;
    }
    expectEqual(seen, 5, 'break worked');
    expectEqual(await db.get('k49'), 49, 'connection still usable');
  });
});

attempt('api-misuse', 'findKeys with a non-regex', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await expectReject(db.findKeys('a'), 'InvalidValue');
    await expectReject(db.findKeys(null), 'InvalidValue');
  });
});

attempt('api-misuse', 'warmCache with nonsense', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await expectReject(db.warmCache(42), 'TypeError');
    await expectReject(db.warmCache([42]), 'TypeError');
    await expectReject(db.warmCache([null]), 'TypeError');
  });
});

attempt('api-misuse', 'getStats shape after heavy use', async () => {
  await withDB('sqlite', {}, async db => {
    for (let i = 0; i < 100; i++) {
      await db.set(`k${i}`, i);
      await db.get(`k${i}`);
    }
    await db.flush();
    const stats = db.getStats();
    for (const field of ['reads', 'writes', 'deletes', 'errors', 'uptime', 'cache', 'batchQueue', 'watchers', 'performance', 'throughput']) {
      expectTrue(field in stats, `missing ${field}`);
    }
    expectEqual(stats.batchQueue, 0, 'queue drained');
  });
});

attempt('api-misuse', 'resetStats then getStats', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('a', 1);
    db.resetStats();
    const stats = db.getStats();
    expectEqual(stats.reads, 0, 'reads');
    expectEqual(stats.writes, 0, 'writes');
  });
});

attempt('api-misuse', 'destroy twice and then again', async () => {
  const dir = makeDir();
  try {
    const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batch: false });
    await db.set('k', 1);
    await db.destroy();
    await db.destroy();
    await db.destroy({ flush: false });
  } finally {
    cleanup(dir);
  }
});

attempt('api-misuse', 'flush on an empty queue', async () => {
  await withDB('sqlite', {}, async db => {
    await db.flush();
    await db.flush();
    expectEqual(await db.get('nope'), undefined, 'still usable');
  });
});

attempt('api-misuse', 'constructor with hostile filenames', async () => {
  const dir = makeDir();
  try {
    for (const name of ['', '   ', null, undefined, 42, {}, 'x'.repeat(300), 'bad\u0000name.db', 'a.txt', 'a', '..', '.']) {
      let error = null;
      try {
        const db = new QuantumDB(name === undefined ? undefined : name, { batch: false });
        await db.set('k', 1);
        await db.destroy();
      } catch (caught) {
        error = caught;
      }
      if (error) {
        expectTrue(['TypeError', 'Error'].includes(error.name), `unexpected ${error.name} for ${String(name)}`);
      }
    }
  } finally {
    cleanup(dir);
  }
});

attempt('api-misuse', 'options object with a prototype chain', async () => {
  const dir = makeDir();
  try {
    const options = Object.create({ cacheSize: 10 });
    options.cache = true;
    const db = new QuantumDB(path.join(dir, 'p.sqlite'), options);
    await db.set('k', 1);
    expectEqual(await db.get('k'), 1, 'value');
    await db.destroy();
  } finally {
    cleanup(dir);
  }
});

module.exports = { categoriesReady: true };

/* ------------------------------------------------------- extra round: unicode */

const unicodeKeys = [
  '\u0001', '\u001f', '\u007f', '\u0080', '\u009f', '\u00a0', '\u200b', '\u200c', '\u200d',
  '\u2028', '\u2029', '\u202e', '\u2066', '\u2069', '\ufeff', '\ufffd', '\uffff',
  '\ud7ff', '\ue000', '\uf8ff', '\ufb00', '\u0301', '\u0300\u0301',
  'a\u0301', 'e\u0301', '\u05d0\u05d1', '\u0627\u0644', '\u4e2d\u6587', '\ud83d\ude00',
  '\ud83c\udf0d\ud83c\udf0e', 'a\u00a0b', 'a\u2028b', 'a\ufeffb'
];

for (const key of unicodeKeys) {
  attempt('unicode-keys', `key ${JSON.stringify(key)}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      let accepted = false;
      try {
        await db.set(key, 'v');
        accepted = true;
      } catch (error) {
        expectEqual(error.name, 'InvalidKey', 'error type');
      }
      if (accepted) {
        expectEqual(await db.get(key), 'v', 'round trip');
        const keys = await db.getAll();
        expectEqual(keys.length, 1, 'one entry');
        expectEqual(keys[0].key, key, 'stored key is unchanged');
      }
    });
  });
}

/* ------------------------------------------------------- extra round: types */

const serializerPayloads = [
  ['date', new Date('2024-02-29T12:00:00.000Z')],
  ['invalid date', new Date(NaN)],
  ['regex', /a/],
  ['set', new Set([1, 'two', { three: 3 }])],
  ['map', new Map([['k', 'v']])],
  ['buffer', Buffer.from([0, 1, 2, 255])],
  ['bigint', 123456789n],
  ['typed int8', new Int8Array([-1, 0, 1])],
  ['typed bigint', new BigInt64Array([1n, 2n])],
  ['dataview', new DataView(new Uint8Array([1, 2, 3]).buffer)],
  ['arraybuffer', new Uint8Array([9, 9]).buffer],
  ['error', new Error('boom')],
  ['empty object', {}],
  ['empty array', []],
  ['nested specials', { d: new Date('2020-01-01T00:00:00.000Z'), s: new Set([1]) }],
  ['null', null],
  ['true', true],
  ['zero', 0],
  ['negative', -1.25],
  ['string with nulls', 'a\u0000b'],
  ['string with newlines', 'a\nb\r\nc'],
  ['string with quotes', 'a"b\'c'],
  ['string with backslashes', 'a\\b\\\\c'],
  ['string with emoji', '🚀'],
  ['marker-like object', { __type: 'Date', value: 'x' }],
  ['marker-like nested', { a: { __type: 'Set', value: [1] } }]
];

for (const [label, value] of serializerPayloads) {
  attempt('serializer-round-trip', `round trip a ${label}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      let stored = false;
      try {
        await db.set('k', value);
        stored = true;
      } catch (error) {
        expectTrue(['WriteError', 'InvalidValue'].includes(error.name), `unexpected ${error.name}`);
      }
      if (stored) {
        const back = await db.get('k');
        if (value instanceof Date && isNaN(value.getTime())) {
          // an invalid date cannot be represented; it must have been rejected
          fail('an invalid Date was accepted');
        }
        if (value instanceof Date) {
          expectTrue(back instanceof Date, 'Date type preserved');
          expectEqual(back.toISOString(), value.toISOString(), 'Date value');
        } else if (value instanceof Set) {
          expectTrue(back instanceof Set, 'Set type preserved');
        } else if (value instanceof Map) {
          expectTrue(back instanceof Map, 'Map type preserved');
        } else if (Buffer.isBuffer(value)) {
          expectTrue(Buffer.isBuffer(back), 'Buffer type preserved');
        } else if (typeof value === 'bigint') {
          expectEqual(String(back), String(value), 'BigInt value');
        } else if (ArrayBuffer.isView(value)) {
          expectTrue(ArrayBuffer.isView(back), 'typed array preserved');
        } else {
          expectEqual(back, value, 'value');
        }
      }
    });
  });
}

/* ------------------------------------------------ extra round: batch abuse */

attempt('batch-abuse', 'a full queue with a slow consumer', async () => {
  await withDB('sqlite', { batchSize: 5, batchDelay: 1, operationTimeout: 2000 }, async db => {
    const writes = [];
    for (let i = 0; i < 300; i++) writes.push(db.set(`k${i}`, i));
    await Promise.all(writes);
    await db.flush();
    expectEqual((await db.getAll()).length, 300, 'entry count');
  });
});

attempt('batch-abuse', 'a write failure inside a batch', async () => {
  await withDB('sqlite', {}, async db => {
    // A key that cannot be serialized aborts the whole batch.
    const circular = {};
    circular.self = circular;
    await expectReject(db.set('bad', circular), 'WriteError');
    await db.set('good', 1);
    await db.flush();
    expectEqual(await db.get('good'), 1, 'a later write still lands');
  });
});

attempt('batch-abuse', 'destroy while a batch is in flight', async () => {
  const dir = makeDir();
  try {
    const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batchSize: 1000, batchDelay: 60000 });
    const pending = [];
    for (let i = 0; i < 10; i++) pending.push(db.set(`k${i}`, i).catch(() => 'rejected'));
    await db.destroy({ flush: false });
    const outcomes = await Promise.all(pending);
    expectTrue(outcomes.every(o => o === 'rejected'), 'every pending write was rejected');
  } finally {
    cleanup(dir);
  }
});

attempt('batch-abuse', 'many flushes at once', async () => {
  await withDB('sqlite', { batchDelay: 60000 }, async db => {
    for (let i = 0; i < 20; i++) db.set(`k${i}`, i);
    await Promise.all([db.flush(), db.flush(), db.flush(), db.flush()]);
    expectEqual((await db.getAll()).length, 20, 'entry count');
  });
});

attempt('batch-abuse', 'queue size is reported while writing', async () => {
  await withDB('sqlite', { batchDelay: 60000 }, async db => {
    db.set('a', 1);
    db.set('b', 2);
    expectTrue(db.getStats().batchQueue >= 0, 'queue size');
    await db.flush();
    expectEqual(db.getStats().batchQueue, 0, 'queue drained');
  });
});

/* -------------------------------------------- extra round: restore surface */

attempt('restore-surface', 'listBackups on an empty directory', async () => {
  const dir = makeDir();
  try {
    const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batch: false });
    expectEqual(await db.listBackups(dir), [], 'empty list');
    await db.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('restore-surface', 'listBackups with a file that is not readable as a backup', async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(path.join(dir, 'a.json'), '{"version":"6.2.3"');
    fs.writeFileSync(path.join(dir, 'b.json'), '{}');
    fs.mkdirSync(path.join(dir, 'c.json'));
    const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batch: false });
    expectEqual(await db.listBackups(dir), [], 'nothing listed');
    await db.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('restore-surface', 'restore a backup with an entry whose key is at the limit', async () => {
  const dir = makeDir();
  try {
    const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batch: false });
    const key = 'k'.repeat(256);
    const file = path.join(dir, 'b.json');
    fs.writeFileSync(file, JSON.stringify({
      version: '6.2.3',
      timestamp: '2020-01-01T00:00:00.000Z',
      data: { [key]: 1 },
      entries: 1
    }));
    await db.restore(file);
    expectEqual(await db.get(key), 1, 'value');
    await db.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('restore-surface', 'restore a backup with a 257 character key', async () => {
  const dir = makeDir();
  try {
    const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batch: false });
    const file = path.join(dir, 'b.json');
    fs.writeFileSync(file, JSON.stringify({
      version: '6.2.3',
      timestamp: '2020-01-01T00:00:00.000Z',
      data: { ['k'.repeat(257)]: 1 },
      entries: 1
    }));
    await expectReject(db.restore(file), 'ReadError');
    await db.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('restore-surface', 'backup into a directory created by the call', async () => {
  const dir = makeDir();
  try {
    const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batch: false });
    await db.set('k', 1);
    const target = path.join(dir, 'x', 'y', 'z', 'backup.json');
    const result = await db.backup(target);
    expectEqual(result.entries, 1, 'entries');
    expectTrue(fs.existsSync(target), 'file exists');
    await db.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('restore-surface', 'backup overwrites an existing backup', async () => {
  const dir = makeDir();
  try {
    const db = new QuantumDB(path.join(dir, 'd.sqlite'), { batch: false });
    const target = path.join(dir, 'b.json');
    await db.set('k', 1);
    await db.backup(target);
    await db.set('k', 2);
    const second = await db.backup(target);
    expectEqual(second.entries, 1, 'entries');
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    expectEqual(parsed.data.k, 2, 'newest content wins');
    await db.destroy();
  } finally {
    cleanup(dir);
  }
});

/* ------------------------------------------------ extra round: query shapes */

attempt('query-shapes', 'query a primitive, an object, an array and null', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('p:1', 5);
    await db.set('p:2', 'text');
    await db.set('p:3', { a: 1 });
    await db.set('p:4', [1, 2]);
    await db.set('p:5', null);
    const rows = await db.query().prefix('p:').get();
    expectEqual(rows.length, 5, 'row count');
    for (const row of rows) {
      expectTrue('key' in row, 'every row has a key');
    }
    expectEqual(rows.find(r => r.key === 'p:3'), { key: 'p:3', a: 1 }, 'object row');
    expectEqual(rows.find(r => r.key === 'p:4'), { key: 'p:4', value: [1, 2] }, 'array row');
    expectEqual(rows.find(r => r.key === 'p:5'), { key: 'p:5', value: null }, 'null row');
  });
});

attempt('query-shapes', 'a stored field named key', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    // Documented behaviour: objects are spread as { key, ...objectProperties },
    // so a stored property called "key" replaces the row key.
    await db.set('c:1', { key: 'stored key', value: 'stored value' });
    const rows = await db.query().prefix('c:').get();
    expectEqual(rows[0].key, 'stored key', 'documented spread order');
    expectEqual(rows[0].value, 'stored value', 'other fields survive');
  });
});

attempt('query-shapes', 'sorting mixed types', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('m:1', { v: 1 });
    await db.set('m:2', { v: 'a' });
    await db.set('m:3', { v: true });
    await db.set('m:4', { v: null });
    const rows = await db.query().prefix('m:').sort('v').get();
    expectEqual(rows.length, 4, 'row count');
  });
});

attempt('query-shapes', 'a limit larger than the result set', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('l:1', 1);
    const rows = await db.query().prefix('l:').limit(1000).get();
    expectEqual(rows.length, 1, 'row count');
  });
});

attempt('query-shapes', 'an offset past the end', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('o:1', 1);
    expectEqual(await db.query().prefix('o:').offset(10).get(), [], 'empty result');
  });
});

attempt('query-shapes', 'count with a limit still counts every match', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    for (let i = 0; i < 10; i++) await db.set(`c:${i}`, { n: i });
    expectEqual(await db.query().prefix('c:').limit(2).count(), 10, 'count ignores limit');
  });
});

attempt('query-shapes', 'first with a sort picks the smallest', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('f:1', { n: 5 });
    await db.set('f:2', { n: 1 });
    await db.set('f:3', { n: 9 });
    const first = await db.query().prefix('f:').sort('n', 'asc').first();
    expectEqual(first.n, 1, 'smallest');
  });
});

/* ------------------------------------------------- extra round: mixed abuse */

const mixedKeys = [
  'a'.repeat(1), 'a'.repeat(64), 'a'.repeat(128), 'a'.repeat(255),
  '0x00', '0b1', '1e10', '-0', 'null', 'false', 'undefined',
  'a b c', 'a  b', ' a', 'a ', 'a\tb', 'a\nb',
  'k:'.repeat(50), ':'.repeat(10), '..', './a', '../a', 'a/../b'
];

for (const key of mixedKeys) {
  attempt('mixed-keys', `store key ${JSON.stringify(key).slice(0, 30)}`, async () => {
    await withDB('sqlite', { batch: false }, async db => {
      let accepted = false;
      try {
        await db.set(key, { payload: key });
        accepted = true;
      } catch (error) {
        expectEqual(error.name, 'InvalidKey', 'error type');
      }
      if (accepted) {
        const back = await db.get(key);
        expectEqual(back.payload, key, 'payload survived');
        expectEqual((await db.getAll()).length, 1, 'one entry');
      }
    });
  });
}

attempt('mixed-keys', 'keys that differ only by case', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('Key', 1);
    await db.set('key', 2);
    await db.set('KEY', 3);
    expectEqual((await db.getAll()).length, 3, 'three distinct entries');
    expectEqual(await db.get('Key'), 1, 'Key');
    expectEqual(await db.get('key'), 2, 'key');
  });
});

attempt('mixed-keys', 'keys that differ only by normalisation', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('caf\u00e9', 1);
    await expectReject(db.set('cafe\u0301', 2), 'InvalidKey');
    expectEqual((await db.getAll()).length, 1, 'one entry');
  });
});

attempt('mixed-keys', 'a key with a trailing space is distinct from one without', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('a', 1);
    await db.set('a ', 2);
    expectEqual(await db.get('a'), 1, 'a');
    expectEqual(await db.get('a '), 2, 'a with space');
  });
});

attempt('mixed-keys', 'a very long value under a maximum length key', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    const key = 'k'.repeat(256);
    const value = 'v'.repeat(100000);
    await db.set(key, value);
    expectEqual((await db.get(key)).length, value.length, 'value length');
  });
});

attempt('mixed-keys', 'many keys sharing a prefix', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    const entries = [];
    for (let i = 0; i < 300; i++) entries.push({ key: `shared:${i}`, value: i });
    await db.bulkSet(entries);
    expectEqual((await db.startsWith('shared:')).length, 300, 'prefix scan');
    expectEqual((await db.query().prefix('shared:').count()), 300, 'query count');
  });
});

attempt('mixed-keys', 'delete every key one by one', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    const entries = [];
    for (let i = 0; i < 100; i++) entries.push({ key: `k${i}`, value: i });
    await db.bulkSet(entries);
    for (let i = 0; i < 100; i++) await db.delete(`k${i}`);
    expectEqual((await db.getAll()).length, 0, 'empty');
  });
});

attempt('mixed-keys', 'clear twice in a row', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('a', 1);
    await db.clear();
    await db.clear();
    expectEqual((await db.getAll()).length, 0, 'empty');
  });
});

attempt('mixed-keys', 'clear on an empty database', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.clear();
    expectEqual((await db.getAll()).length, 0, 'empty');
    await db.set('a', 1);
    expectEqual(await db.get('a'), 1, 'still usable');
  });
});

attempt('mixed-keys', 'clear on the JSON backend', async () => {
  await withDB('json', { batch: false }, async db => {
    await db.set('a', 1);
    await db.clear();
    expectEqual((await db.getAll()).length, 0, 'empty');
    const raw = fs.readFileSync(db.db.filePath, 'utf8');
    expectEqual(JSON.parse(raw), {}, 'file content');
  });
});

attempt('mixed-keys', 'alternating write and clear', async () => {
  await withDB('sqlite', {}, async db => {
    for (let i = 0; i < 10; i++) {
      await db.set(`k${i}`, i);
      await db.clear();
    }
    expectEqual((await db.getAll()).length, 0, 'empty');
  });
});

attempt('mixed-keys', 'a transaction that clears and rewrites', async () => {
  await withDB('sqlite', { batch: false }, async db => {
    await db.set('a', 1);
    await db.transaction(async () => {
      await db.clear();
      await db.set('b', 2);
    });
    expectEqual((await db.getAll()).length, 1, 'one entry');
    expectEqual(await db.get('b'), 2, 'b');
  });
});

attempt('mixed-keys', 'warmCache on a database with an invalid row', async () => {
  const dir = makeDir();
  try {
    const file = path.join(dir, 'bad.sqlite');
    const seed = new QuantumDB(file, { batch: false });
    await seed.set('good', 1);
    await seed.destroy();
    const raw = new Database(file);
    raw.prepare('INSERT INTO data (key, value) VALUES (?, ?)').run('bad', '{oops');
    raw.close();

    const db = new QuantumDB(file, { batch: false });
    let error = null;
    try {
      await db.warmCache('*');
    } catch (caught) {
      error = caught;
    }
    expectTrue(error === null || error.name === 'ReadError', 'warmCache either works or reports a ReadError');
    await db.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('mixed-keys', 'getAll on a database with an invalid row', async () => {
  const dir = makeDir();
  try {
    const file = path.join(dir, 'bad2.sqlite');
    const seed = new QuantumDB(file, { batch: false });
    await seed.set('good', 1);
    await seed.destroy();
    const raw = new Database(file);
    raw.prepare('INSERT INTO data (key, value) VALUES (?, ?)').run('bad', '[]');
    raw.close();

    const db = new QuantumDB(file, { batch: false });
    const rows = await db.getAll();
    expectEqual(rows.length, 2, 'both rows readable');
    await db.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('mixed-keys', 'a backup of a database with an invalid row', async () => {
  const dir = makeDir();
  try {
    const file = path.join(dir, 'bad3.sqlite');
    const seed = new QuantumDB(file, { batch: false });
    await seed.set('good', 1);
    await seed.destroy();
    const raw = new Database(file);
    raw.prepare('INSERT INTO data (key, value) VALUES (?, ?)').run('bad', 'not json');
    raw.close();

    const db = new QuantumDB(file, { batch: false });
    const target = path.join(dir, 'backup.json');
    await expectReject(db.backup(target), 'WriteError');
    expectEqual(fs.existsSync(target), false, 'no half-written backup');
    await db.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('mixed-keys', 'two databases in one process do not interfere', async () => {
  const dir = makeDir();
  try {
    const first = new QuantumDB(path.join(dir, 'one.sqlite'), { batch: false });
    const second = new QuantumDB(path.join(dir, 'two.sqlite'), { batch: false });
    await first.set('k', 'first');
    await second.set('k', 'second');
    expectEqual(await first.get('k'), 'first', 'first');
    expectEqual(await second.get('k'), 'second', 'second');
    await first.destroy();
    await second.destroy();
  } finally {
    cleanup(dir);
  }
});

attempt('mixed-keys', 'a JSON and a SQLite database in one process', async () => {
  const dir = makeDir();
  try {
    const json = new QuantumDB(path.join(dir, 'a.json'), { batch: false });
    const sql = new QuantumDB(path.join(dir, 'a.sqlite'), { batch: false });
    await json.set('k', { type: 'json' });
    await sql.set('k', { type: 'sqlite' });
    expectEqual(await json.get('k'), { type: 'json' }, 'json');
    expectEqual(await sql.get('k'), { type: 'sqlite' }, 'sqlite');
    await json.destroy();
    await sql.destroy();
  } finally {
    cleanup(dir);
  }
});
