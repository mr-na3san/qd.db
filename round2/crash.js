'use strict';

/**
 * Crash consistency: kill a writer at a random moment, reopen the file and
 * check that every acknowledged write is fully present and that nothing is
 * half written.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { QuantumDB } = require('../src/index.js');
const { defaultLogger } = require('../src/utils/logger.js');

defaultLogger.setEnabled(false);

function expectedValue(i) {
  return { i, text: `payload-${i}`, list: [i, i + 1, i + 2] };
}

async function once(round, mode, dir) {
  const file = path.join(dir, `crash-${round}.sqlite`);
  const child = spawn(process.execPath, [path.join(__dirname, 'crash-child.js'), file, mode], {
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let output = '';
  child.stdout.on('data', chunk => { output += chunk.toString('utf8'); });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

  const killAfter = 60 + Math.floor(Math.random() * 300);
  await new Promise(resolve => setTimeout(resolve, killAfter));
  child.kill('SIGKILL');
  await new Promise(resolve => child.on('exit', resolve));

  const acked = output
    .split('\n')
    .filter(line => line.startsWith('ACK '))
    .map(line => Number(line.slice(4)));

  const db = new QuantumDB(file, { batch: false, cache: false });
  const problems = [];

  try {
    for (const index of acked) {
      let value;
      try {
        value = await db.get(`k${index}`);
      } catch (error) {
        problems.push(`acked key k${index} could not be read: ${error.message}`);
        continue;
      }
      if (JSON.stringify(value) !== JSON.stringify(expectedValue(index))) {
        problems.push(`acked key k${index} is ${JSON.stringify(value)}`);
      }
    }

    // Every row that exists must be complete, acknowledged or not.
    const all = await db.getAll();
    for (const row of all) {
      const index = Number(row.key.slice(1));
      if (JSON.stringify(row.value) !== JSON.stringify(expectedValue(index))) {
        problems.push(`row ${row.key} is partial: ${JSON.stringify(row.value)}`);
      }
    }
  } finally {
    await db.destroy({ flush: false });
  }

  const raw = new Database(file);
  const integrity = raw.pragma('integrity_check', { simple: true });
  raw.close();

  if (integrity !== 'ok') {
    problems.push(`integrity_check said ${integrity}`);
  }

  if (stderr.trim()) {
    problems.push(`child stderr: ${stderr.trim().split('\n')[0]}`);
  }

  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}-wal`, { force: true });
  fs.rmSync(`${file}-shm`, { force: true });

  return { round, mode, acked: acked.length, rows: 0, problems };
}

async function runCrash({ rounds = 30 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qdb-crash-'));
  const results = [];
  try {
    for (let round = 0; round < rounds; round++) {
      const mode = round % 3 === 0 ? 'batched' : 'sequential';
      results.push(await once(round, mode, dir));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const problems = results.flatMap(result => result.problems);
  return { rounds: results.length, results, problems, ok: problems.length === 0 };
}

module.exports = { runCrash };

if (require.main === module) {
  runCrash({ rounds: Number(process.env.CRASH_ROUNDS || 30) })
    .then(result => {
      const totalAcked = result.results.reduce((sum, item) => sum + item.acked, 0);
      console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.rounds} kills, ${totalAcked} acknowledged writes, ${result.problems.length} problems`);
      for (const problem of result.problems.slice(0, 10)) console.log('   ', problem);
      process.exitCode = result.ok ? 0 : 1;
    })
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
