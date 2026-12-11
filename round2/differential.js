'use strict';

/**
 * Differential test: a plain-JS model of the documented semantics versus the
 * real database. Every return value and the final state must match.
 *
 * The model is the specification; when they disagree the database is wrong.
 */
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { QuantumDB } = require('../src/index.js');
const { ReferenceModel } = require('./reference-model.js');
const { defaultLogger } = require('../src/utils/logger.js');

defaultLogger.setEnabled(false);

function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const keys = [
  'user:1', 'user:2', 'user:3', 'user:4', 'user:5',
  'config:theme', 'config:lang', 'counter', 'list', 'nested',
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j',
  'zero', 'one', 'two', 'k'.repeat(256), 'spaced key', 'emoji-🚀'
];

const values = [
  null, 0, 1, -1, 1.5, 1e21, true, false, '', 'text', 'unicode مرحبا',
  { a: 1 }, { nested: { deep: [1, 2, { x: true }] } }, [1, 2, 3], [], {},
  { list: [1, 'two', null] }
];

function pick(random, list) {
  return list[Math.floor(random() * list.length)];
}

async function runDifferential({ operations = 20000, seed = 12345, backend = 'sqlite', options = {}, quiet = true }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qdb-diff-'));
  const file = path.join(dir, backend === 'json' ? 'diff.json' : 'diff.sqlite');
  const db = new QuantumDB(file, Object.assign({ batch: false }, options));
  const model = new ReferenceModel();
  const random = makeRandom(seed);
  const mismatches = [];

  const record = (step, op, args, expected, actual) => {
    if (mismatches.length < 20) {
      mismatches.push({ step, op, args, expected, actual });
    }
  };

  const normalise = (result) => {
    if (result && result.error) return { error: result.error };
    return { value: result ? result.value : undefined };
  };

  const compare = (step, op, args, expected, actual) => {
    const a = JSON.stringify(expected);
    const b = JSON.stringify(actual === undefined ? undefined : actual);
    if (a !== b) record(step, op, args, expected, actual);
  };

  try {
    for (let step = 0; step < operations; step++) {
      const roll = random();
      const key = pick(random, keys);

      if (roll < 0.34) {
        const value = pick(random, values);
        const expected = normalise(model.set(key, value));
        let actual;
        try {
          await db.set(key, value);
          actual = { value: undefined };
        } catch (error) {
          actual = { error: error.name };
        }
        compare(step, 'set', [key, value], expected, actual);
      } else if (roll < 0.62) {
        const expected = normalise(model.get(key));
        let actual;
        try {
          actual = { value: await db.get(key) };
        } catch (error) {
          actual = { error: error.name };
        }
        compare(step, 'get', [key], expected, actual);
      } else if (roll < 0.70) {
        const expected = normalise(model.has(key));
        let actual;
        try {
          actual = { value: await db.has(key) };
        } catch (error) {
          actual = { error: error.name };
        }
        compare(step, 'has', [key], expected, actual);
      } else if (roll < 0.76) {
        const expected = normalise(model.delete(key));
        let actual;
        try {
          await db.delete(key);
          actual = { value: undefined };
        } catch (error) {
          actual = { error: error.name };
        }
        compare(step, 'delete', [key], expected, actual);
      } else if (roll < 0.84) {
        const amount = pick(random, [1, 2, -3, 0, 0.5, 10]);
        const expected = normalise(model.add(key, amount));
        let actual;
        try {
          actual = { value: await db.add(key, amount) };
        } catch (error) {
          actual = { error: error.name };
        }
        compare(step, 'add', [key, amount], expected, actual);
      } else if (roll < 0.89) {
        const amount = pick(random, [1, 2, -1, 0.25]);
        const expected = normalise(model.subtract(key, amount));
        let actual;
        try {
          actual = { value: await db.subtract(key, amount) };
        } catch (error) {
          actual = { error: error.name };
        }
        compare(step, 'subtract', [key, amount], expected, actual);
      } else if (roll < 0.94) {
        const value = pick(random, values);
        const expected = normalise(model.push(key, value));
        let actual;
        try {
          await db.push(key, value);
          actual = { value: undefined };
        } catch (error) {
          actual = { error: error.name };
        }
        compare(step, 'push', [key, value], expected, actual);
      } else if (roll < 0.97) {
        const value = pick(random, values);
        const expected = normalise(model.pull(key, value));
        let actual;
        try {
          await db.pull(key, value);
          actual = { value: undefined };
        } catch (error) {
          actual = { error: error.name };
        }
        compare(step, 'pull', [key, value], expected, actual);
      } else if (roll < 0.99) {
        const entries = [];
        const count = 1 + Math.floor(random() * 3);
        for (let i = 0; i < count; i++) {
          entries.push({ key: pick(random, keys), value: pick(random, values) });
        }
        const expected = normalise(model.bulkSet(entries));
        let actual;
        try {
          await db.bulkSet(entries);
          actual = { value: undefined };
        } catch (error) {
          actual = { error: error.name };
        }
        compare(step, 'bulkSet', entries, expected, actual);
      } else {
        const keysToDelete = [pick(random, keys)];
        if (random() > 0.5) keysToDelete.push(pick(random, keys));
        const expected = normalise(model.bulkDelete(keysToDelete));
        let actual;
        try {
          await db.bulkDelete(keysToDelete);
          actual = { value: undefined };
        } catch (error) {
          actual = { error: error.name };
        }
        compare(step, 'bulkDelete', keysToDelete, expected, actual);
      }

      if (mismatches.length >= 20) break;
    }

    // Final state
    const actualRows = (await db.getAll()).map(row => [row.key, row.value]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const expectedRows = model.snapshot();
    if (JSON.stringify(actualRows) !== JSON.stringify(expectedRows)) {
      record(-1, 'final state', [], expectedRows, actualRows);
    }

    // Query results must agree with the model too.
    const actualQuery = (await db.query().prefix('user:').sort('key').get()).map(row => row.key);
    const expectedQuery = [...model.map.keys()].filter(key => key.startsWith('user:')).sort();
    if (JSON.stringify(actualQuery) !== JSON.stringify(expectedQuery)) {
      record(-2, 'query', ['user:'], expectedQuery, actualQuery);
    }
  } finally {
    await db.destroy({ flush: false });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return { operations, mismatches, ok: mismatches.length === 0 };
}

module.exports = { runDifferential };

if (require.main === module) {
  (async () => {
    const runs = [
      { label: 'sqlite, no cache', backend: 'sqlite', options: { cache: false } },
      { label: 'sqlite, cache', backend: 'sqlite', options: {} },
      { label: 'sqlite, cache + ttl 5ms', backend: 'sqlite', options: { cacheTTL: 5 } },
      { label: 'json, no cache', backend: 'json', options: { cache: false } },
      { label: 'sqlite, batched', backend: 'sqlite', options: { batch: true, batchSize: 8, batchDelay: 2 } }
    ];

    let failed = 0;
    for (const run of runs) {
      const result = await runDifferential({ operations: 4000, seed: 99, backend: run.backend, options: run.options });
      console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${run.label}  (${result.operations} ops, ${result.mismatches.length} mismatches)`);
      if (!result.ok) {
        failed++;
        for (const mismatch of result.mismatches.slice(0, 5)) {
          console.log('   ', JSON.stringify(mismatch).slice(0, 400));
        }
      }
    }
    process.exitCode = failed === 0 ? 0 : 1;
  })();
}
