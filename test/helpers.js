'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { QuantumDB } = require('../src/index.js');
const { defaultLogger } = require('../src/utils/logger.js');

// The library logs warnings to the console by default; the test output is about
// assertions, so the default logger is quiet unless a test turns it back on.
defaultLogger.setEnabled(false);

let counter = 0;

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qdb-test-'));
  return dir;
}

function makeDir() {
  return tempDir();
}

function paths(dir, name = 'main') {
  counter += 1;
  return {
    sqlite: path.join(dir, `${name}-${counter}.sqlite`),
    json: path.join(dir, `${name}-${counter}.json`)
  };
}

/**
 * Create a database and always destroy it, even when the body throws.
 * @param {Object} options QuantumDB options
 * @param {(db: QuantumDB, files: Object) => Promise<any>} body Test body
 * @param {Object} [extra] Extra settings
 */
async function withDB(options, body, extra = {}) {
  const dir = extra.dir || makeDir();
  const target = extra.json ? paths(dir).json : paths(dir).sqlite;
  const db = new QuantumDB(target, options);
  try {
    return await body(db, { dir, path: target });
  } finally {
    try {
      await db.destroy({ flush: false });
    } catch (error) {
      // The test may already have destroyed it.
    }
  }
}

async function withSQLite(options, body) {
  return withDB(options, body, {});
}

async function withJSON(options, body) {
  return withDB(options, body, { json: true });
}

async function rejects(promise, name) {
  try {
    await promise;
  } catch (error) {
    if (name && error.name !== name) {
      throw new Error(`Expected ${name}, received ${error.name}: ${error.message}`);
    }
    return error;
  }
  throw new Error(`Expected a rejection with ${name || 'an error'}, but the call resolved`);
}

function rm(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    // Temporary directory cleanup is best effort.
  }
}

module.exports = { QuantumDB, defaultLogger, makeDir, paths, tempDir, withDB, withSQLite, withJSON, rejects, rm };
