'use strict';

/**
 * Adversarial pass for qd.db 6.2.3.
 *
 * Every attempt is a distinct hostile input aimed at the public API. The runner
 * records what was tried and what happened, and fails if the library ever
 * accepts something it should reject or returns something it should not.
 *
 *   node adversarial/run.js            run everything, write the log
 *   node adversarial/run.js --quiet    no per-attempt output
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { QuantumDB } = require('../src/index.js');
const { defaultLogger } = require('../src/utils/logger.js');

defaultLogger.setEnabled(false);

const attempts = [];

function attempt(category, description, run) {
  attempts.push({ id: attempts.length + 1, category, description, run });
}

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qdb-adv-'));
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    // best effort
  }
}

/**
 * Run an attempt body with a fresh database and always clean up.
 */
async function withDB(kind, options, body) {
  const dir = makeDir();
  const file = path.join(dir, kind === 'json' ? 'adv.json' : 'adv.sqlite');
  const db = new QuantumDB(file, options);
  try {
    return await body(db, { dir, file });
  } finally {
    try {
      await db.destroy({ flush: false });
    } catch (error) {
      // already destroyed
    }
    cleanup(dir);
  }
}

function fail(message) {
  throw new Error(message);
}

async function expectReject(promise, names, label) {
  const wanted = Array.isArray(names) ? names : [names];
  let value;
  try {
    value = await promise;
  } catch (error) {
    if (!wanted.includes(error.name)) {
      fail(`${label || 'call'} rejected with ${error.name} (${error.message}), expected ${wanted.join('/')}`);
    }
    return error;
  }
  fail(`${label || 'call'} resolved with ${JSON.stringify(value)} instead of rejecting with ${wanted.join('/')}`);
}

function expectThrow(fn, names, label) {
  const wanted = Array.isArray(names) ? names : [names];
  try {
    fn();
  } catch (error) {
    if (!wanted.includes(error.name)) {
      fail(`${label || 'call'} threw ${error.name} (${error.message}), expected ${wanted.join('/')}`);
    }
    return error;
  }
  fail(`${label || 'call'} did not throw, expected ${wanted.join('/')}`);
}

function expectEqual(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) {
    fail(`${label || 'value'} was ${a}, expected ${b}`);
  }
}

function expectTrue(condition, label) {
  if (!condition) fail(label || 'condition was false');
}

function noPollution() {
  expectTrue({}.polluted === undefined, 'Object.prototype was polluted');
  expectTrue(Object.prototype.polluted === undefined, 'Object.prototype.polluted was set');
  expectTrue({}.evil === undefined, 'Object.prototype.evil was set');
  expectTrue([].polluted === undefined, 'Array.prototype was polluted');
}

module.exports = { attempts, attempt, withDB, expectReject, expectThrow, expectEqual, expectTrue, noPollution, makeDir, cleanup, fail };

/* -------------------------------------------------------------------- runner */

const logPath = path.join(__dirname, 'attempts.log');

async function runAll({ quiet = false } = {}) {
  // Loaded here so the shared helpers above are already exported when the
  // category file requires them.
  require('./categories.js');

  const results = [];
  const started = Date.now();

  for (const item of attempts) {
    const begin = Date.now();
    let verdict;
    try {
      await item.run();
      verdict = 'PASS';
    } catch (error) {
      verdict = 'FAIL';
      results.push({
        id: item.id,
        category: item.category,
        description: item.description,
        verdict,
        detail: error && error.message ? error.message : String(error),
        ms: Date.now() - begin
      });
      if (!quiet) {
        console.log(`FAIL ${item.id} [${item.category}] ${item.description} -> ${error.message}`);
      }
      continue;
    }

    results.push({
      id: item.id,
      category: item.category,
      description: item.description,
      verdict,
      detail: 'handled as expected',
      ms: Date.now() - begin
    });
  }

  const failed = results.filter(r => r.verdict === 'FAIL');
  const byCategory = new Map();
  for (const result of results) {
    const entry = byCategory.get(result.category) || { pass: 0, fail: 0 };
    entry[result.verdict === 'PASS' ? 'pass' : 'fail']++;
    byCategory.set(result.category, entry);
  }

  const lines = [];
  lines.push('# qd.db 6.2.3 adversarial attempt log');
  lines.push('');
  lines.push(`Run: ${new Date().toISOString()}`);
  lines.push(`Node: ${process.version} on ${process.platform} ${process.arch}`);
  lines.push(`Attempts: ${results.length}`);
  lines.push(`Passed: ${results.length - failed.length}`);
  lines.push(`Failed: ${failed.length}`);
  lines.push(`Duration: ${Date.now() - started} ms`);
  lines.push('');
  lines.push('## Summary by category');
  lines.push('');
  lines.push('| Category | Attempts | Passed | Failed |');
  lines.push('| --- | --- | --- | --- |');
  for (const [category, counts] of [...byCategory.entries()].sort()) {
    lines.push(`| ${category} | ${counts.pass + counts.fail} | ${counts.pass} | ${counts.fail} |`);
  }
  lines.push('');
  lines.push('## Every attempt');
  lines.push('');
  lines.push('| # | Category | Attempt | Outcome | Detail | ms |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const result of results) {
    const description = result.description.replace(/\|/g, '\\|');
    const detail = result.detail.replace(/\|/g, '\\|').slice(0, 120);
    lines.push(`| ${result.id} | ${result.category} | ${description} | ${result.verdict} | ${detail} | ${result.ms} |`);
  }
  lines.push('');

  fs.writeFileSync(logPath, lines.join('\n'), 'utf8');

  if (!quiet) {
    console.log('');
    console.log(`Attempts: ${results.length}  passed: ${results.length - failed.length}  failed: ${failed.length}`);
    for (const [category, counts] of [...byCategory.entries()].sort()) {
      console.log(`  ${category.padEnd(24)} ${String(counts.pass + counts.fail).padStart(4)} attempts, ${counts.fail} failed`);
    }
    console.log(`Log written to ${logPath}`);
  }

  return { total: results.length, failed: failed.length, results, byCategory };
}

if (require.main === module) {
  runAll({ quiet: process.argv.includes('--quiet') })
    .then(summary => {
      process.exitCode = summary.failed === 0 ? 0 : 1;
    })
    .catch(error => {
      console.error('adversarial run crashed:', error);
      process.exitCode = 2;
    });
}
