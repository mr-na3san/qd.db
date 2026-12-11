'use strict';

/**
 * Databases this library never wrote: wrong schema, missing or extra columns,
 * wrong column types, stale schema version, WITHOUT ROWID.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { QuantumDB } = require('../src/index.js');
const { defaultLogger } = require('../src/utils/logger.js');

defaultLogger.setEnabled(false);

const cases = [
  {
    name: 'no tables at all',
    ddl: '',
    seed: () => {}
  },
  {
    name: 'data table without a value column',
    ddl: 'CREATE TABLE data (key TEXT PRIMARY KEY)',
    seed: raw => raw.prepare('INSERT INTO data (key) VALUES (?)').run('a')
  },
  {
    name: 'data table without a key column',
    ddl: 'CREATE TABLE data (value TEXT)',
    seed: raw => raw.prepare('INSERT INTO data (value) VALUES (?)').run('"x"')
  },
  {
    name: 'extra NOT NULL column with no default',
    ddl: 'CREATE TABLE data (key TEXT PRIMARY KEY, value TEXT, extra TEXT NOT NULL)',
    seed: raw => raw.prepare('INSERT INTO data (key, value, extra) VALUES (?,?,?)').run('a', '"x"', 'e')
  },
  {
    name: 'extra nullable column',
    ddl: 'CREATE TABLE data (key TEXT PRIMARY KEY, value TEXT, extra TEXT)',
    seed: raw => raw.prepare('INSERT INTO data (key, value) VALUES (?,?)').run('a', '"x"')
  },
  {
    name: 'value column is INTEGER',
    ddl: 'CREATE TABLE data (key TEXT PRIMARY KEY, value INTEGER)',
    seed: raw => raw.prepare('INSERT INTO data (key, value) VALUES (?,?)').run('a', 1)
  },
  {
    name: 'value column is BLOB',
    ddl: 'CREATE TABLE data (key TEXT PRIMARY KEY, value BLOB)',
    seed: raw => raw.prepare('INSERT INTO data (key, value) VALUES (?,?)').run('a', Buffer.from('"x"'))
  },
  {
    name: 'key column is INTEGER',
    ddl: 'CREATE TABLE data (key INTEGER PRIMARY KEY, value TEXT)',
    seed: raw => raw.prepare('INSERT INTO data (key, value) VALUES (?,?)').run(1, '"x"')
  },
  {
    name: 'table WITHOUT ROWID',
    ddl: 'CREATE TABLE data (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID',
    seed: raw => raw.prepare('INSERT INTO data (key, value) VALUES (?,?)').run('a', '"x"')
  },
  {
    name: 'no primary key',
    ddl: 'CREATE TABLE data (key TEXT, value TEXT)',
    seed: raw => raw.prepare('INSERT INTO data (key, value) VALUES (?,?)').run('a', '"x"')
  },
  {
    name: 'stale schema version table',
    ddl: 'CREATE TABLE data (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE meta (version INTEGER); INSERT INTO meta VALUES (1)',
    seed: raw => raw.prepare('INSERT INTO data (key, value) VALUES (?,?)').run('a', '"x"')
  },
  {
    name: 'future schema version table',
    ddl: 'CREATE TABLE data (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE meta (version INTEGER); INSERT INTO meta VALUES (99)',
    seed: raw => raw.prepare('INSERT INTO data (key, value) VALUES (?,?)').run('a', '"x"')
  },
  {
    name: 'data is a view over another table',
    ddl: 'CREATE TABLE base (key TEXT, value TEXT); CREATE VIEW data AS SELECT * FROM base',
    seed: raw => raw.prepare('INSERT INTO base (key, value) VALUES (?,?)').run('a', '"x"')
  },
  {
    name: 'data table with duplicate keys',
    ddl: 'CREATE TABLE data (key TEXT, value TEXT)',
    seed: raw => {
      raw.prepare('INSERT INTO data (key, value) VALUES (?,?)').run('a', '"one"');
      raw.prepare('INSERT INTO data (key, value) VALUES (?,?)').run('a', '"two"');
    }
  },
  {
    name: 'encrypted-looking garbage rows',
    ddl: 'CREATE TABLE data (key TEXT PRIMARY KEY, value TEXT)',
    seed: raw => raw.prepare('INSERT INTO data (key, value) VALUES (?,?)').run('a', Buffer.from([0x00, 0xff, 0x10]).toString('latin1'))
  }
];

async function probe(name, ddl, seed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qdb-schema-'));
  const file = path.join(dir, 'x.sqlite');
  const raw = new Database(file);
  if (ddl) raw.exec(ddl);
  try {
    seed(raw);
  } catch (error) {
    // seeding may legitimately fail for a broken schema
  }
  raw.close();

  process.stderr.write(`  -> ${name}\n`);
  const db = new QuantumDB(file, { batch: false, cache: false });
  const outcome = { name, read: null, write: null, stream: null, query: null, backup: null, restore: null, problems: [] };

  const attempt = async (label, task) => {
    try {
      const value = await task();
      outcome[label] = 'ok';
      return value;
    } catch (error) {
      outcome[label] = error.name;
      if (!['ReadError', 'WriteError', 'InvalidKey'].includes(error.name)) {
        outcome.problems.push(`${label} threw ${error.name}: ${error.message}`);
      }
      return undefined;
    }
  };

  await attempt('read', () => db.get('a'));
  await attempt('write', () => db.set('b', { ok: true }));
  await attempt('stream', async () => { for await (const entry of db.stream()) void entry; });
  await attempt('query', () => db.query().prefix('a').get());
  const backupFile = path.join(dir, 'backup.json');
  await attempt('backup', () => db.backup(backupFile));
  await attempt('restore', () => db.restore(backupFile));

  // A database that survived the probe must still be usable afterwards.
  await attempt('after', () => db.set('c', 3));

  await db.destroy({ flush: false });
  fs.rmSync(dir, { recursive: true, force: true });
  return outcome;
}

async function runSchemas() {
  const results = [];
  for (const item of cases) {
    results.push(await probe(item.name, item.ddl, item.seed));
  }
  const problems = results.flatMap(result => result.problems);
  return { results, problems, ok: problems.length === 0 };
}

module.exports = { runSchemas };

if (require.main === module) {
  runSchemas()
    .then(result => {
      for (const item of result.results) {
        console.log(`${item.name.padEnd(38)} read=${String(item.read).padEnd(9)} write=${String(item.write).padEnd(9)} stream=${String(item.stream).padEnd(9)} query=${String(item.query).padEnd(9)} backup=${String(item.backup).padEnd(9)} restore=${item.restore}`);
      }
      console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.problems.length} problems`);
      for (const problem of result.problems) console.log('   !', problem);
      process.exitCode = result.ok ? 0 : 1;
    })
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
