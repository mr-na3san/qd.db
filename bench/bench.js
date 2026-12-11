'use strict';

/**
 * Throughput benchmark for qd.db.
 *
 *   node bench/bench.js                 benchmark this checkout
 *   node bench/bench.js --json          machine readable result
 *
 * The same script is pointed at 6.2.2 and 6.2.3 to compare before and after.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { QuantumDB } = require('../src/index.js');
const { defaultLogger } = require('../src/utils/logger.js');

defaultLogger.setEnabled(false);

const SETS = Number(process.env.BENCH_SETS || 5000);
const GETS = Number(process.env.BENCH_GETS || 20000);
const QUERIES = Number(process.env.BENCH_QUERIES || 200);

async function time(label, iterations, task) {
  const started = process.hrtime.bigint();
  try {
    await task();
  } catch (error) {
    return {
      label,
      iterations,
      ms: null,
      opsPerSecond: null,
      error: `${error.name}: ${error.message}`
    };
  }
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  return {
    label,
    iterations,
    ms: Number(elapsedMs.toFixed(2)),
    opsPerSecond: Math.round((iterations / elapsedMs) * 1000)
  };
}

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qdb-bench-'));
  const file = path.join(dir, 'bench.sqlite');
  const results = [];

  const db = new QuantumDB(file, { batch: false, cacheSize: 5000 });

  try {
    results.push(await time('set (sequential)', SETS, async () => {
      for (let i = 0; i < SETS; i++) {
        await db.set(`user:${i}`, { id: i, name: `user ${i}`, age: 20 + (i % 40), active: i % 2 === 0 });
      }
    }));

    results.push(await time('get (cache miss then hit)', GETS, async () => {
      for (let i = 0; i < GETS; i++) {
        await db.get(`user:${i % SETS}`);
      }
    }));

    results.push(await time('get (cold cache)', GETS, async () => {
      for (let i = 0; i < GETS; i++) {
        if (i % 100 === 0) db.clearCache();
        await db.get(`user:${(i * 7) % SETS}`);
      }
    }));

    results.push(await time('query (prefix + where)', QUERIES, async () => {
      for (let i = 0; i < QUERIES; i++) {
        await db.query().prefix('user:').where('age', '>=', 30).limit(20).get();
      }
    }));

    results.push(await time('query (prefix only, SQL path)', QUERIES, async () => {
      for (let i = 0; i < QUERIES; i++) {
        await db.query().prefix('user:').limit(20).get();
      }
    }));

    results.push(await time('query (count)', QUERIES, async () => {
      for (let i = 0; i < QUERIES; i++) {
        await db.query().prefix('user:').count();
      }
    }));

    results.push(await time('add (read-modify-write)', 2000, async () => {
      for (let i = 0; i < 2000; i++) {
        await db.add(`counter:${i % 50}`, 1);
      }
    }));

    results.push(await time('bulkSet (1000 entries per call)', 10, async () => {
      for (let round = 0; round < 10; round++) {
        const entries = [];
        for (let i = 0; i < 1000; i++) {
          entries.push({ key: `bulk:${round}:${i}`, value: { round, i } });
        }
        await db.bulkSet(entries);
      }
    }));

    results.push(await time('transaction (100 writes)', 20, async () => {
      for (let round = 0; round < 20; round++) {
        await db.transaction(async tx => {
          for (let i = 0; i < 100; i++) {
            tx.set(`tx:${round}:${i}`, i);
          }
        });
      }
    }));

    results.push(await time('stream (read all)', 5, async () => {
      for (let round = 0; round < 5; round++) {
        for await (const entry of db.stream()) {
          void entry;
        }
      }
    }));

    const backupFile = path.join(dir, 'bench-backup.json');
    results.push(await time('backup', 3, async () => {
      for (let i = 0; i < 3; i++) {
        await db.backup(backupFile);
      }
    }));

    results.push(await time('restore', 3, async () => {
      for (let i = 0; i < 3; i++) {
        await db.restore(backupFile);
      }
    }));
  } finally {
    await db.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return results;
}

if (require.main === module) {
  run()
    .then(results => {
      if (process.argv.includes('--json')) {
        console.log(JSON.stringify({ sets: SETS, gets: GETS, queries: QUERIES, results }, null, 2));
        return;
      }
      console.log(`sets=${SETS} gets=${GETS} queries=${QUERIES}`);
      console.log('');
      console.log('| Benchmark | Ops | ms | ops/sec |');
      console.log('| --- | --- | --- | --- |');
      for (const result of results) {
        console.log(`| ${result.label} | ${result.iterations} | ${result.ms === null ? 'FAILED' : result.ms} | ${result.opsPerSecond === null ? result.error : result.opsPerSecond} |`);
      }
    })
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}

module.exports = { run };
