'use strict';

/**
 * Mutation testing: break the source in small, deliberate ways and check that
 * the test suite notices. A mutation that survives is a hole in the suite.
 */
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');

const mutations = [
  { file: 'src/quantum.js', find: "    validateKey(key);\n    validateValue(value);\n\n    this.stats.writes++;\n    const startedAt = now();\n\n    try {\n      const oldValue = this.peekCached(key);", replace: "\n    this.stats.writes++;\n    const startedAt = now();\n\n    try {\n      const oldValue = this.peekCached(key);", label: 'set() stops validating before queueing' },
  { file: 'src/utils/helpers.js', find: "  if (reservedKeyNames.has(key)) {", replace: "  if (false) {", label: 'reserved keys (__proto__) are allowed again' },
  { file: 'src/utils/helpers.js', find: "    if (code >= 0xD800 && code <= 0xDFFF) {", replace: "    if (false) {", label: 'unpaired surrogates are allowed again' },
  { file: 'src/core/database.js', find: "        // VACUUM cannot run inside a transaction, so it happens after the\n        // commit. Space reclamation is best effort.\n        try {\n          this.db.exec('VACUUM');", replace: "        try {\n          this.db.exec('VACUUM');\n          this.db.exec('VACUUM');", label: 'VACUUM is executed twice' },
  { file: 'src/core/database.js', find: "          await this.jsonMutex.run(async () => {\n            const data = await this.readJSONFile();\n            data[key] = value;", replace: "          await (async () => {\n            const data = await this.readJSONFile();\n            data[key] = value;", label: 'JSON writes are no longer serialised' },
  { file: 'src/core/database.js', find: "      if (!timedOut && !this.options.keepConnectionOpen) {", replace: "      if (!this.options.keepConnectionOpen) {", label: 'connection closes under a timed-out operation' },
  { file: 'src/core/database.js', find: "        } catch (error) {\n          throw new ReadError(`Stored value for key \"${key}\" could not be read: ${error.message}`, { cause: error });\n        }", replace: "        } catch (error) {\n          return undefined;\n        }", label: 'a corrupt row is returned as undefined' },
  { file: 'src/core/database.js', find: "      if (pageByKey) {", replace: "      if (false) {", label: 'WITHOUT ROWID fallback removed' },
  { file: 'src/core/cache.js', find: "      this.evictIfNeeded();\n    } catch (error) {", replace: "    } catch (error) {", label: 'cache stops evicting after an update' },
  { file: 'src/core/cache.js', find: "      (this.cache.size > this.maxSize ||\n       this.currentMemoryBytes > this.maxMemoryBytes) &&", replace: "      (this.cache.size > this.maxSize) &&", label: 'cache ignores the memory budget' },
  { file: 'src/core/batch.js', find: "    pending.forEach(item => item.reject(error));", replace: "    pending.forEach(item => item.resolve());", label: 'clear() resolves queued writes instead of rejecting' },
  { file: 'src/core/batch.js', find: "        batch.forEach(item => item.reject(error));", replace: "        batch.forEach(item => item.resolve());", label: 'a failed batch resolves its writes' },
  { file: 'src/core/watcher.js', find: "    this.watcherErrors.delete(id);\n    this.watcherCallCounts.delete(id);", replace: "", label: 'unwatch leaks its bookkeeping' },
  { file: 'src/core/watcher.js', find: "    try {\n      this.emit(event, payload);\n    } catch (error) {", replace: "    try {\n      this.emit(event, payload);\n    } catch (error) {\n      throw error;", label: 'a throwing global listener breaks the write' },
  { file: 'src/core/watcher.js', find: "      const regex = (pattern.global || pattern.sticky)\n        ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))\n        : pattern;", replace: "      const regex = pattern;", label: 'global RegExp watchers skip keys again' },
  { file: 'src/core/query.js', find: "    return this.applySelection(results);\n  }\n\n  /**\n   * The SQL path", replace: "    return results;\n  }\n\n  /**\n   * The SQL path", label: 'select() is ignored on the streaming path' },
  { file: 'src/core/query.js', find: "      } else if (this.offsetValue) {", replace: "      } else if (false) {", label: 'offset is ignored on the SQL path' },
  { file: 'src/core/query.js', find: "WHERE key LIKE ? AND substr(key, 1, ?) = ?", replace: "WHERE key LIKE ? AND ? = ?", label: 'prefix matching becomes case insensitive' },
  { file: 'src/core/query.js', find: "    if ((operator === 'in' || operator === 'notIn') && !Array.isArray(value)) {", replace: "    if (false) {", label: 'in/notIn accept a non-array' },
  { file: 'src/core/query.js', find: "      if (reservedPathSegments.has(part)) {\n        return undefined;\n      }", replace: "", label: 'field paths walk the prototype chain again' },
  { file: 'src/core/query.js', find: "      return this.getByStreaming();\n    }\n  }", replace: "      return this.get();\n    }\n  }", label: 'the SQL fallback re-enters itself' },
  { file: 'src/core/backup.js', find: "      await this.verifyBackup(tempPath, metadata.entries, expectedDigest);", replace: "", label: 'backups are no longer verified' },
  { file: 'src/core/backup.js', find: "      await fs.rename(tempPath, resolvedPath);", replace: "      await fs.copyFile(tempPath, resolvedPath);", label: 'the backup is copied instead of renamed' },
  { file: 'src/core/backup.js', find: "      try {\n        validateKey(key);\n      } catch (error) {\n        throw new ReadError(`Invalid key in backup: ${error.message}`, { cause: error });\n      }", replace: "", label: 'restore accepts invalid keys' },
  { file: 'src/core/backup.js', find: "      if (timer) {\n        clearTimeout(timer);\n      }", replace: "", label: 'restore leaves its timeout running' },
  { file: 'src/utils/serializer.js', find: "    if (this.hasCircularReference(value)) {", replace: "    if (false) {", label: 'circular values are no longer rejected' },
  { file: 'src/utils/serializer.js', find: "      Object.prototype.hasOwnProperty.call(value, typeMarker)", replace: "      false", label: 'plain objects with a __type field are not escaped' },
  { file: 'src/utils/serializer.js', find: "    if (typeof str !== 'string') {", replace: "    if (false) {", label: 'non-text rows are accepted' },
  { file: 'src/utils/helpers.js', find: "\n  return output;\n}", replace: "\n  return message;\n}", label: 'error messages leak paths again' },
  { file: 'src/quantum.js', find: "      const token = { operation: 'set', value };\n      this.pendingWrites.set(key, token);", replace: "      const token = { operation: 'set', value };", label: 'queued writes are invisible to reads' },
  { file: 'src/quantum.js', find: "    const current = previous.then(run, run);", replace: "    const current = run();", label: 'read-modify-write loses its per-key lock' },
  { file: 'src/quantum.js', find: "    if (this.activeTransaction) {\n      return callback(this.activeTransaction.proxy);\n    }", replace: "", label: 'nested transactions start a second BEGIN' },
  { file: 'src/quantum.js', find: "      this.restoreCacheBackup(cacheBackup);", replace: "", label: 'the cache keeps rolled-back values' }
];

function applyMutation(mutation, targetDir) {
  const file = path.join(targetDir, mutation.file);
  const source = fs.readFileSync(file, 'utf8');
  if (!source.includes(mutation.find)) {
    return false;
  }
  fs.writeFileSync(file, source.replace(mutation.find, mutation.replace), 'utf8');
  return true;
}

function prepareDir(id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `qdb-mut-${id}-`));
  fs.cpSync(path.join(root, 'src'), path.join(dir, 'src'), { recursive: true });
  fs.cpSync(path.join(root, 'test'), path.join(dir, 'test'), { recursive: true });
  fs.copyFileSync(path.join(root, 'package.json'), path.join(dir, 'package.json'));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
}

function runSuite(dir) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--test'], { cwd: dir, stdio: ['ignore', 'ignore', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 90000);
    child.on('exit', code => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function runMutations({ only = (process.env.MUTATION_ONLY || '').split(',').filter(Boolean).map(Number), concurrency = Number(process.env.MUTATION_CONCURRENCY || 8) } = {}) {
  const results = [];
  let index = 0;

  const worker = async () => {
    for (;;) {
      const id = index++;
      if (id >= mutations.length) return;
      const mutation = mutations[id];
      if (only.length > 0 && !only.includes(id + 1)) continue;
      const dir = prepareDir(id);
      try {
        const applied = applyMutation(mutation, dir);
        if (!applied) {
          results.push({ id: id + 1, label: mutation.label, status: 'NOT_APPLIED' });
          if (process.env.MUTATION_PROGRESS) console.log(`${String(id + 1).padStart(2)} NOT_APPLIED  ${mutation.label}`);
          continue;
        }
        const code = await runSuite(dir);
        const status = code === 0 ? 'SURVIVED' : 'KILLED';
        results.push({ id: id + 1, label: mutation.label, status });
        if (process.env.MUTATION_PROGRESS) {
          console.log(`${String(id + 1).padStart(2)} ${status.padEnd(12)} ${mutation.label}`);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));
  results.sort((a, b) => a.id - b.id);

  const survived = results.filter(result => result.status === 'SURVIVED');
  const notApplied = results.filter(result => result.status === 'NOT_APPLIED');
  return { results, survived, notApplied, ok: survived.length === 0 && notApplied.length === 0 };
}

module.exports = { runMutations, mutations };

if (require.main === module) {
  runMutations()
    .then(result => {
      for (const item of result.results) {
        console.log(`${String(item.id).padStart(2)} ${item.status.padEnd(12)} ${item.label}`);
      }
      console.log('');
      console.log(`${result.results.length} mutations, ${result.results.filter(r => r.status === 'KILLED').length} killed, ${result.survived.length} survived, ${result.notApplied.length} not applied`);
      process.exitCode = result.ok ? 0 : 1;
    })
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
