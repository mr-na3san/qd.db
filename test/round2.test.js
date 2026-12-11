'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { QuantumDB } = require('../src/index.js');
const { makeDir, rm } = require('./helpers');
const { runDifferential } = require('../round2/differential.js');
const { runCrash } = require('../round2/crash.js');
const { runSchemas } = require('../round2/schemas.js');

describe('round two: differential, crash, schemas', () => {
  test('matches a plain-JS model over randomised operations (sqlite)', async () => {
    const result = await runDifferential({ operations: 800, seed: 4242, backend: 'sqlite', options: {} });
    assert.deepStrictEqual(result.mismatches, []);
  });

  test('matches a plain-JS model over randomised operations (json)', async () => {
    const result = await runDifferential({ operations: 400, seed: 77, backend: 'json', options: {} });
    assert.deepStrictEqual(result.mismatches, []);
  });

  test('matches a plain-JS model with batching enabled', async () => {
    const result = await runDifferential({ operations: 400, seed: 11, backend: 'sqlite', options: { batch: true, batchSize: 8, batchDelay: 2 } });
    assert.deepStrictEqual(result.mismatches, []);
  });

  test('every acknowledged write survives a kill', async () => {
    const result = await runCrash({ rounds: 3 });
    assert.deepStrictEqual(result.problems, []);
  });

  test('databases written by something else are handled, never hung on', async () => {
    const result = await runSchemas();
    assert.deepStrictEqual(result.problems, []);
  });

  test('a failing SQL query falls back instead of recursing forever', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'empty.sqlite');
      const raw = new Database(file);
      raw.close();

      const db = new QuantumDB(file, { batch: false, cache: false });
      const outcome = await Promise.race([
        db.query().prefix('a').get().then(() => 'resolved', error => error.name),
        new Promise(resolve => setTimeout(() => resolve('timeout'), 3000))
      ]);
      assert.notStrictEqual(outcome, 'timeout', 'the SQL fallback must not loop');
      assert.strictEqual(outcome, 'ReadError');
      await db.destroy({ flush: false });
    } finally {
      rm(dir);
    }
  });

  test('a table WITHOUT ROWID can still be streamed and backed up', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'norowid.sqlite');
      const raw = new Database(file);
      raw.exec('CREATE TABLE data (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID');
      raw.prepare('INSERT INTO data (key, value) VALUES (?, ?)').run('a', JSON.stringify({ x: 1 }));
      raw.close();

      const db = new QuantumDB(file, { batch: false });
      const seen = [];
      for await (const entry of db.stream()) seen.push(entry.key);
      assert.deepStrictEqual(seen, ['a']);

      const target = path.join(dir, 'backup.json');
      const result = await db.backup(target);
      assert.strictEqual(result.entries, 1);
      await db.destroy();
    } finally {
      rm(dir);
    }
  });

  test('a data table with an extra NOT NULL column reports writes instead of corrupting', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'extra.sqlite');
      const raw = new Database(file);
      raw.exec('CREATE TABLE data (key TEXT PRIMARY KEY, value TEXT, extra TEXT NOT NULL)');
      raw.prepare('INSERT INTO data (key, value, extra) VALUES (?,?,?)').run('a', JSON.stringify(1), 'e');
      raw.close();

      const db = new QuantumDB(file, { batch: false });
      assert.strictEqual(await db.get('a'), 1);
      await assert.rejects(() => db.set('b', 2), /WriteError|constraint/i);
      await db.destroy({ flush: false });
    } finally {
      rm(dir);
    }
  });

  test('fsck of a database after a normal session is clean', async () => {
    const dir = makeDir();
    try {
      const file = path.join(dir, 'check.sqlite');
      const db = new QuantumDB(file, { batch: false });
      for (let i = 0; i < 50; i++) await db.set(`k${i}`, { i });
      await db.destroy();

      const raw = new Database(file);
      assert.strictEqual(raw.pragma('integrity_check', { simple: true }), 'ok');
      raw.close();
    } finally {
      rm(dir);
    }
  });
});
