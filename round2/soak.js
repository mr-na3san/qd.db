'use strict';

/**
 * Soak: one million mixed operations, sampling the heap and the open file
 * descriptors every 100k so a leak shows up as a trend rather than a guess.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { QuantumDB } = require('../src/index.js');
const { defaultLogger } = require('../src/utils/logger.js');

defaultLogger.setEnabled(false);

function openFds() {
  try {
    return fs.readdirSync('/proc/self/fd').length;
  } catch (error) {
    return -1;
  }
}

function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

async function runSoak({ operations = 1000000, sampleEvery = 100000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qdb-soak-'));
  const file = path.join(dir, 'soak.sqlite');
  const db = new QuantumDB(file, { batch: true, batchSize: 200, batchDelay: 5, cacheSize: 2000 });
  const random = makeRandom(7);
  const samples = [];
  let watched = 0;
  const pending = [];
  db.watch('user:*', () => { watched++; });

  const started = Date.now();
  try {
    for (let i = 1; i <= operations; i++) {
      const roll = random();
      const n = Math.floor(random() * 5000);
      const key = `user:${n}`;

      // Writes are queued and awaited in groups: awaiting each one in turn would
      // make every call wait for its own batch flush and measure the timer.
      if (roll < 0.6) {
        pending.push(db.set(key, { id: n, name: `user ${n}`, tags: [n % 7, n % 11], nested: { deep: { n } } }));
      } else if (roll < 0.88) {
        await db.get(key);
      } else if (roll < 0.93) {
        pending.push(db.add('counter', 1));
      } else if (roll < 0.97) {
        await db.has(key);
      } else if (roll < 0.994) {
        pending.push(db.delete(key));
      } else if (roll < 0.998) {
        await db.query().prefix('user:').limit(5).get();
      } else {
        await db.query().keyMatches(/^user:1/).limit(5).get();
      }

      if (pending.length >= 500) {
        await Promise.all(pending);
        pending.length = 0;
      }

      if (i % sampleEvery === 0) {
        if (global.gc) global.gc();
        const memory = process.memoryUsage();
        const sample = {
          operations: i,
          heapUsedMB: Number((memory.heapUsed / 1024 / 1024).toFixed(2)),
          rssMB: Number((memory.rss / 1024 / 1024).toFixed(2)),
          externalMB: Number((memory.external / 1024 / 1024).toFixed(2)),
          fds: openFds(),
          watchers: db.getStats().watchers,
          cacheSize: db.getStats().cache.size
        };
        samples.push(sample);
        if (process.env.SOAK_PROGRESS) {
          console.log(`  ${sample.operations} ops  heap ${sample.heapUsedMB}MB  rss ${sample.rssMB}MB  fds ${sample.fds}  cache ${sample.cacheSize}`);
        }
      }
    }

    await Promise.all(pending);
    await db.flush();
    const rows = await db.getAll();
    const stats = db.getStats();
    return { operations, samples, rows: rows.length, watched, stats, ms: Date.now() - started };
  } finally {
    await db.destroy({ flush: false });
    const raw = new Database(file);
    raw.pragma('wal_checkpoint(TRUNCATE)');
    const integrity = raw.pragma('integrity_check', { simple: true });
    raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (integrity !== 'ok') throw new Error(`integrity_check said ${integrity}`);
  }
}

module.exports = { runSoak };

if (require.main === module) {
  runSoak({ operations: Number(process.env.SOAK_OPS || 1000000) })
    .then(result => {
      console.log(`operations: ${result.operations} in ${result.ms}ms (${Math.round(result.operations / result.ms * 1000)}/s)`);
      console.log(`rows: ${result.rows}, watcher events: ${result.watched}, cache: ${result.stats.cache.size}`);
      console.log('');
      console.log('| ops | heap MB | rss MB | external MB | fds | watchers | cache |');
      console.log('| --- | --- | --- | --- | --- | --- | --- |');
      for (const sample of result.samples) {
        console.log(`| ${sample.operations} | ${sample.heapUsedMB} | ${sample.rssMB} | ${sample.externalMB} | ${sample.fds} | ${sample.watchers} | ${sample.cacheSize} |`);
      }

      const first = result.samples[0];
      const last = result.samples[result.samples.length - 1];
      const problems = [];
      if (last.heapUsedMB > first.heapUsedMB * 2.5 && last.heapUsedMB - first.heapUsedMB > 20) {
        problems.push(`heap grew from ${first.heapUsedMB}MB to ${last.heapUsedMB}MB`);
      }
      if (first.fds > 0 && last.fds > first.fds + 5) {
        problems.push(`file descriptors grew from ${first.fds} to ${last.fds}`);
      }
      if (result.stats.watchers !== 1) {
        problems.push(`watcher count drifted to ${result.stats.watchers}`);
      }
      console.log('');
      console.log(problems.length === 0 ? 'PASS  no leak trend' : `FAIL  ${problems.join('; ')}`);
      process.exitCode = problems.length === 0 ? 0 : 1;
    })
    .catch(error => {
      console.error('FAIL ', error.message);
      process.exitCode = 1;
    });
}
