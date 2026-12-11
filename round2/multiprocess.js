'use strict';

/**
 * Three processes plus a backup, all on the same database file at once.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { QuantumDB } = require('../src/index.js');
const { defaultLogger } = require('../src/utils/logger.js');

defaultLogger.setEnabled(false);

function runChild(file, role, tag, extra) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(__dirname, 'mp-child.js'), file, role, tag, extra].filter(Boolean), {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('exit', code => resolve({ role, code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

async function runMultiprocess() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qdb-mp-'));
  const file = path.join(dir, 'shared.sqlite');
  const backupFile = path.join(dir, 'shared-backup.json');
  const problems = [];

  // Create the file first so every child opens an existing database.
  const seed = new QuantumDB(file, { batch: false });
  await seed.set('seed', 1);
  await seed.destroy();

  const results = await Promise.all([
    runChild(file, 'writer', 'writer'),
    runChild(file, 'reader', 'reader'),
    runChild(file, 'batch', 'batch'),
    runChild(file, 'watcher', 'watcher'),
    runChild(file, 'backup', 'backup', backupFile)
  ]);

  for (const result of results) {
    if (result.code !== 0) problems.push(`${result.role} exited ${result.code}: ${result.stderr}`);
  }

  const db = new QuantumDB(file, { batch: false, cache: false });
  try {
    for (let i = 0; i < 150; i++) {
      const value = await db.get(`writer:${i}`);
      if (!value || value.i !== i) problems.push(`writer:${i} missing or wrong: ${JSON.stringify(value)}`);
    }
    for (let round = 0; round < 20; round++) {
      for (let i = 0; i < 25; i++) {
        const value = await db.get(`batch:${round}:${i}`);
        if (value !== i) problems.push(`batch:${round}:${i} missing`);
      }
    }
  } finally {
    await db.destroy();
  }

  const raw = new Database(file);
  const integrity = raw.pragma('integrity_check', { simple: true });
  raw.close();
  if (integrity !== 'ok') problems.push(`integrity_check said ${integrity}`);

  if (!fs.existsSync(backupFile)) {
    problems.push('no backup file was produced');
  } else {
    const parsed = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
    if (typeof parsed.entries !== 'number' || parsed.entries < 1) problems.push('backup is empty');
    if (!parsed.data || Object.keys(parsed.data).length !== parsed.entries) problems.push('backup entry count mismatch');
  }

  fs.rmSync(dir, { recursive: true, force: true });

  return { results, problems, ok: problems.length === 0 };
}

module.exports = { runMultiprocess };

if (require.main === module) {
  runMultiprocess()
    .then(result => {
      console.log(`${result.ok ? 'PASS' : 'FAIL'}  5 processes on one file, ${result.problems.length} problems`);
      for (const child of result.results) console.log(`   ${child.stdout || child.stderr}`);
      for (const problem of result.problems.slice(0, 10)) console.log('   !', problem);
      process.exitCode = result.ok ? 0 : 1;
    })
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
