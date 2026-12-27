const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { WriteError, ReadError, TimeoutError } = require('../utils/errors');
const { validateKey, validateValue, redactPaths } = require('../utils/helpers');
const { defaultLogger } = require('../utils/logger');
const Serializer = require('../utils/serializer');
const { readBackupStream } = require('../utils/jsonstream');
const { version } = require('../../package.json');

const maxDirectLoadMb = 100;
const headerReadBytes = 64 * 1024;
const restoreChunkSize = 500;
const restoreKeyPageSize = 500;
const restoreChunkBytes = 8 * 1024 * 1024;
const versionPattern = /^\d+\.\d+\.\d+/;

class BackupManager {
  /**
   * Create backup manager
   * @param {DatabaseConnection} db Database instance
   */
  constructor(db) {
    this.db = db;
    this.restoreKeys = null;
    this.restoreValues = null;
  }

  redact(message) {
    return redactPaths(message, [this.db.filePath, path.dirname(this.db.filePath)]);
  }

  /**
   * Write a backup, then read it back and compare it against what was written
   * before it is given the final name. A backup that silently truncated is
   * worse than no backup at all, so an unverified copy is deleted, not kept.
   * @param {string} backupPath Destination path
   * @returns {Promise<Object>} Backup metadata
   */
  async createBackup(backupPath) {
    if (typeof backupPath !== 'string' || !backupPath.trim()) {
      throw new WriteError('Backup path must be a non-empty string');
    }

    const resolvedPath = path.resolve(backupPath);

    // Writing a backup over the database itself would replace the live data with
    // a copy of it and leave the database unusable.
    if (resolvedPath === this.db.filePath) {
      throw new WriteError('Backup path must not be the database file');
    }

    const backupDir = path.dirname(resolvedPath);
    const tempPath = `${resolvedPath}.${process.pid}.${Date.now().toString(36)}.tmp`;
    const checksum = crypto.createHash('sha256');
    const metadata = {
      version,
      timestamp: new Date().toISOString(),
      entries: 0
    };

    let handle = null;

    try {
      await fs.mkdir(backupDir, { recursive: true });

      handle = await fs.open(tempPath, 'w', 0o600);

      // Entries are written through a small buffer: one syscall per entry made
      // backing up a large database several times slower than it needs to be.
      const flushThreshold = 64 * 1024;
      let buffer = '';

      const write = async (text) => {
        buffer += text;
        if (buffer.length >= flushThreshold) {
          const chunk = buffer;
          buffer = '';
          await handle.write(chunk, null, 'utf8');
        }
      };

      const flushBuffer = async () => {
        if (buffer.length > 0) {
          const chunk = buffer;
          buffer = '';
          await handle.write(chunk, null, 'utf8');
        }
      };

      await write('{\n');
      await write(`  "version": ${JSON.stringify(metadata.version)},\n`);
      await write(`  "timestamp": ${JSON.stringify(metadata.timestamp)},\n`);
      await write('  "data": {\n');

      for await (const { key, value } of this.db.streamEntries(undefined, true)) {
        const raw = JSON.stringify(Serializer.toStorable(value));

        if (typeof raw !== 'string') {
          throw new Error(`Value for key "${key}" could not be encoded`);
        }

        checksum.update(key);
        checksum.update('\u0000');
        checksum.update(raw);
        checksum.update('\u0000');

        await write(`${metadata.entries === 0 ? '' : ',\n'}    ${JSON.stringify(key)}: ${raw}`);
        metadata.entries++;
      }

      await write('\n  },\n');
      await write(`  "entries": ${metadata.entries}\n`);
      await write('}\n');

      await flushBuffer();
      await handle.sync();
      await handle.close();
      handle = null;

      await this.setBackupPermissionsSafe(tempPath);

      const expectedDigest = checksum.digest('hex');
      await this.verifyBackup(tempPath, metadata.entries, expectedDigest);

      await fs.rename(tempPath, resolvedPath);

      const stats = await fs.stat(resolvedPath);

      return {
        path: resolvedPath,
        entries: metadata.entries,
        timestamp: metadata.timestamp,
        size: stats.size
      };
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch (closeError) {
          // The temporary file is removed below either way.
        }
      }

      // A half-written file must never sit at the backup path.
      await fs.unlink(tempPath).catch(() => {});

      if (error instanceof WriteError) throw error;
      throw new WriteError(`Backup failed: ${this.redact(error.message)}`, { cause: error });
    }
  }

  /**
   * Read the finished backup back and confirm it contains exactly what was
   * written: same entry count, same bytes for every key and value.
   * @param {string} filePath Path of the backup to verify
   * @param {number} expectedEntries Entry count written
   * @param {string} expectedDigest Checksum of the entries that were written
   */
  async verifyBackup(filePath, expectedEntries, expectedDigest) {
    const checksum = crypto.createHash('sha256');
    let count = 0;

    const { createReadStream } = require('fs');
    const stream = createReadStream(filePath, { encoding: 'utf8', highWaterMark: 1024 * 1024 });
    stream.on('error', () => {});

    let header;
    try {
      header = await readBackupStream(stream, (key, rawValue) => {
        checksum.update(key);
        checksum.update('\u0000');
        checksum.update(rawValue);
        checksum.update('\u0000');
        count++;
      });
    } catch (error) {
      throw new WriteError(`Backup verification failed: ${this.redact(error.message)}`, { cause: error });
    }

    if (header.entries !== expectedEntries || count !== expectedEntries) {
      throw new WriteError(`Backup verification failed: expected ${expectedEntries} entries, the file contains ${count}`);
    }

    if (header.version !== version) {
      throw new WriteError('Backup verification failed: version field does not match');
    }

    if (checksum.digest('hex') !== expectedDigest) {
      throw new WriteError('Backup verification failed: the file does not match the data that was written');
    }
  }

  async setBackupPermissionsSafe(filePath) {
    if (process.platform === 'win32') {
      return;
    }

    try {
      await fs.chmod(filePath, 0o600);
    } catch (error) {
      defaultLogger.warn(`Could not set backup file permissions (non-fatal): ${this.redact(error.message)}`);
    }
  }

  async restore(backupPath, options = {}) {
    if (typeof backupPath !== 'string' || !backupPath.trim()) {
      throw new ReadError('Backup path must be a non-empty string');
    }

    return this.performRestore(backupPath, options || {});
  }

  prepareRestoreKeys() {
    this.restoreValues = null;

    if (this.db.isJSON || !this.db.db) {
      this.restoreKeys = null;
      return;
    }

    // The key list of a large merge belongs on disk, not in the heap.
    try {
      this.db.db.pragma('temp_store = FILE');
    } catch (error) {
      // A connection that cannot switch keeps the default store.
    }

    this.db.db.exec('CREATE TEMP TABLE IF NOT EXISTS restore_keys (key TEXT PRIMARY KEY)');
    this.db.db.exec('DELETE FROM restore_keys');
    this.restoreKeys = this.db.db.prepare('INSERT OR REPLACE INTO restore_keys (key) VALUES (?)');
  }

  rememberRestoreKeys(keys) {
    if (!this.restoreKeys) {
      return;
    }

    for (const key of keys) {
      this.restoreKeys.run(key);
    }
  }

  releaseRestoreKeys() {
    const hadKeys = this.restoreKeys !== null;
    this.restoreKeys = null;
    this.restoreValues = null;

    if (!hadKeys || this.db.isJSON || !this.db.db) {
      return;
    }

    try {
      this.db.db.exec('DROP TABLE IF EXISTS restore_keys');
      this.db.db.pragma('temp_store = MEMORY');
    } catch (error) {
      const { defaultLogger } = require('../utils/logger');
      defaultLogger.warn(`Could not drop the restore key list (non-fatal): ${this.redact(error.message)}`);
    }
  }

  /**
   * Walk the keys a merge restore wrote, in key order, without holding them all
   * in memory. The values come from the database, so the events do not depend on
   * the backup file still being readable.
   */
  async *restoredKeys() {
    if (this.restoreValues) {
      const data = this.restoreValues;
      this.restoreValues = null;

      for (const key of Object.keys(data)) {
        yield { key, value: data[key] };
      }
      return;
    }

    if (this.db.isJSON || !this.db.db || !this.restoreKeys) {
      return;
    }

    try {
      const page = this.db.prepare(this.db.hasExpiry
        ? 'SELECT r.key AS key, d.value AS value, d.expires AS expires FROM restore_keys r JOIN data d ON d.key = r.key WHERE r.key > ? ORDER BY r.key LIMIT ?'
        : 'SELECT r.key AS key, d.value AS value FROM restore_keys r JOIN data d ON d.key = r.key WHERE r.key > ? ORDER BY r.key LIMIT ?');

      let last = '';

      for (;;) {
        const rows = page.all(last, restoreKeyPageSize);

        if (rows.length === 0) {
          return;
        }

        for (const row of rows) {
          last = row.key;
          if (typeof row.expires === 'number' && row.expires <= Date.now()) {
            continue;
          }
          yield { key: row.key, value: Serializer.deserialize(row.value) };
        }
      }
    } finally {
      this.releaseRestoreKeys();
    }
  }

  restoreDeadline(options) {
    const timeout = options.timeout === undefined ? 300000 : options.timeout;

    if (!(typeof timeout === 'number' && timeout > 0)) {
      return null;
    }

    return { timeout, at: Date.now() + timeout };
  }

  assertWithinDeadline(deadline) {
    if (deadline && Date.now() > deadline.at) {
      throw new ReadError(`Restore operation timed out after ${deadline.timeout}ms`);
    }
  }

  async performRestore(backupPath, options) {
    this.restoreKeys = null;
    this.restoreValues = null;

    const resolvedPath = path.resolve(backupPath);
    const deadline = this.restoreDeadline(options);

    let stats;
    try {
      stats = await fs.stat(resolvedPath);
    } catch (error) {
      throw new ReadError(`Backup file could not be read: ${this.redact(error.message)}`, { cause: error });
    }

    if (!stats.isFile()) {
      throw new ReadError('Backup path is not a file');
    }

    if (stats.size === 0) {
      throw new ReadError('Backup file is empty');
    }

    this.assertWithinDeadline(deadline);

    if (stats.size > maxDirectLoadMb * 1024 * 1024) {
      return await this.restoreStreaming(resolvedPath, options, deadline);
    }

    let content;
    try {
      content = await fs.readFile(resolvedPath, 'utf8');
    } catch (error) {
      throw new ReadError(`Backup file could not be read: ${this.redact(error.message)}`, { cause: error });
    }

    let backup;
    try {
      backup = JSON.parse(content);
    } catch (error) {
      throw new ReadError('Backup file is not valid JSON');
    }

    this.assertWithinDeadline(deadline);
    this.validateBackupFormat(backup);

    const restored = this.collectEntries(backup.data);

    let dataToRestore = restored;

    if (options.merge) {
      let existingData;
      try {
        existingData = await this.db.readData();
      } catch (error) {
        if (error instanceof TimeoutError) throw error;
        throw new ReadError(`Restore failed: ${this.redact(error.message)}`, { cause: error });
      }
      dataToRestore = Object.assign(Object.create(null), existingData, restored);
    }

    if (options.merge) {
      // The whole backup is in memory on this path already, so the key list
      // costs nothing extra here.
      this.restoreValues = restored;
    }

    try {
      await this.db.writeData(dataToRestore);
    } catch (error) {
      this.releaseRestoreKeys();

      if (error instanceof ReadError || error instanceof WriteError || error instanceof TimeoutError) throw error;
      throw new ReadError(`Restore failed: ${this.redact(error.message)}`, { cause: error });
    }

    return {
      entries: Object.keys(dataToRestore).length,
      backupVersion: backup.version,
      backupTimestamp: backup.timestamp,
      merged: options.merge || false
    };
  }

  /**
   * Turn a backup "data" object into a prototype-less map of real values.
   * @private
   */
  collectEntries(data) {
    const result = Object.create(null);
    for (const key of Object.keys(data)) {
      validateKey(key);
      const value = Serializer.fromStorable(data[key]);
      validateValue(value);
      result[key] = value;
    }
    return result;
  }

  /**
   * Restore a backup that is too large to load into memory.
   *
   * The file is parsed incrementally and entries are written in chunks. On the
   * SQLite backend the whole restore runs inside one transaction, so a
   * malformed entry anywhere in the file leaves the database untouched.
   * @private
   */
  async restoreStreaming(backupPath, options, deadline) {
    this.restoreKeys = null;
    this.restoreValues = null;

    const { createReadStream } = require('fs');
    const stream = createReadStream(backupPath, { encoding: 'utf8', highWaterMark: 1024 * 1024 });
    stream.on('error', () => {});

    const isSQLite = !this.db.isJSON;
    let begun = false;
    let staging = null;
    let chunk = [];
    let chunkBytes = 0;
    let total = 0;

    this.assertWithinDeadline(deadline);

    if (isSQLite) {
      await this.db.connect();
      if (!this.db.db) {
        throw new ReadError('Restore failed: database connection not available');
      }
      if (options.merge) {
        this.prepareRestoreKeys();
      }

      try {
        this.db.db.prepare('BEGIN IMMEDIATE').run();
        begun = true;
        if (!options.merge) {
          this.db.db.exec('DELETE FROM data');
        }
      } catch (error) {
        this.releaseRestoreKeys();

        if (error && (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')) {
          throw new TimeoutError(`Restore timed out waiting for the database lock: ${this.redact(error.message)}`, { cause: error });
        }
        throw new ReadError(`Restore failed: ${this.redact(error.message)}`, { cause: error });
      }
    } else {
      staging = options.merge ? await this.db.readData() : Object.create(null);
    }

    const flushChunk = async () => {
      if (chunk.length === 0) return;
      const batch = chunk;
      chunk = [];
      chunkBytes = 0;
      if (isSQLite) {
        const stmt = this.db.db.prepare('INSERT OR REPLACE INTO data (key, value) VALUES (?, ?)');
        for (const entry of batch) {
          stmt.run(entry.key, Serializer.serialize(entry.value));
        }
        this.rememberRestoreKeys(batch.map(entry => entry.key));
      } else {
        for (const entry of batch) {
          staging[entry.key] = entry.value;
        }
      }
    };

    try {
      const header = await readBackupStream(stream, async (key, rawValue) => {
        validateKey(key);

        let parsed;
        try {
          parsed = JSON.parse(rawValue);
        } catch (error) {
          throw new ReadError(`Backup entry "${key}" is not valid JSON`);
        }

        const value = Serializer.fromStorable(parsed);
        validateValue(value);

        chunk.push({ key, value });
        chunkBytes += rawValue.length;
        total++;
        this.assertWithinDeadline(deadline);

        if (chunk.length >= restoreChunkSize || chunkBytes >= restoreChunkBytes) {
          await flushChunk();
        }
      });

      if (typeof header.version !== 'string' || !versionPattern.test(header.version)) {
        throw new ReadError(`Invalid version format: ${header.version}`);
      }

      if (typeof header.timestamp !== 'string' || isNaN(Date.parse(header.timestamp))) {
        throw new ReadError(`Invalid timestamp format: ${header.timestamp}`);
      }

      if (header.entries !== null && header.entries !== total) {
        throw new ReadError(`Entries mismatch: expected ${header.entries}, got ${total}`);
      }

      await flushChunk();
      this.assertWithinDeadline(deadline);

      if (isSQLite) {
        this.db.db.prepare('COMMIT').run();
        begun = false;
      } else {
        await this.db.writeData(staging);

        if (options.merge) {
          this.restoreValues = staging;
        }
      }

      let finalCount = total;
      if (options.merge) {
        finalCount = isSQLite
          ? this.db.db.prepare('SELECT COUNT(*) AS total FROM data').get().total
          : Object.keys(staging).length;
      }

      return {
        entries: finalCount,
        backupVersion: header.version,
        backupTimestamp: header.timestamp,
        merged: options.merge || false
      };
    } catch (error) {
      if (begun) {
        try {
          this.db.db.prepare('ROLLBACK').run();
        } catch (rollbackError) {
          defaultLogger.error('Restore rollback failed:', this.redact(rollbackError.message));
        }
      }
      this.releaseRestoreKeys();

      if (error instanceof ReadError) throw error;
      throw new ReadError(`Restore failed: ${this.redact(error.message)}`, { cause: error });
    } finally {
      if (typeof stream.destroy === 'function' && !stream.destroyed) {
        stream.destroy();
      }
    }
  }

  validateBackupFormat(backup) {
    if (!backup || typeof backup !== 'object' || Array.isArray(backup)) {
      throw new ReadError('Invalid backup file format: expected a JSON object');
    }

    if (!backup.data || !backup.version) {
      throw new ReadError('Invalid backup file format: missing data or version fields');
    }

    if (typeof backup.version !== 'string' || !versionPattern.test(backup.version)) {
      throw new ReadError(`Invalid version format: ${backup.version}`);
    }

    if (!backup.timestamp || isNaN(Date.parse(backup.timestamp))) {
      throw new ReadError(`Invalid timestamp format: ${backup.timestamp}`);
    }

    if (typeof backup.data !== 'object' || Array.isArray(backup.data)) {
      throw new ReadError('Backup data must be an object');
    }

    if (backup.entries !== undefined && typeof backup.entries !== 'number') {
      throw new ReadError(`Invalid entries count: ${backup.entries}`);
    }

    const expectedEntries = Object.keys(backup.data).length;
    if (backup.entries !== undefined && backup.entries !== expectedEntries) {
      throw new ReadError(`Entries mismatch: expected ${backup.entries}, got ${expectedEntries}`);
    }

    for (const key of Object.keys(backup.data)) {
      try {
        validateKey(key);
      } catch (error) {
        throw new ReadError(`Invalid key in backup: ${error.message}`, { cause: error });
      }
      if (backup.data[key] === undefined) {
        throw new ReadError(`Invalid value for key "${key}" in backup`);
      }
    }
  }

  /**
   * List available backups in directory
   * @param {string} backupDir Directory containing backups
   * @returns {Promise<Array>} List of backup metadata
   */
  async listBackups(backupDir) {
    if (typeof backupDir !== 'string' || !backupDir.trim()) {
      throw new ReadError('Backup directory must be a non-empty string');
    }

    const resolvedDir = path.resolve(backupDir);

    let files;
    try {
      files = await fs.readdir(resolvedDir);
    } catch (error) {
      throw new ReadError(`List backups failed: ${this.redact(error.message)}`, { cause: error });
    }

    const backups = [];

    for (const file of files) {
      const filePath = path.join(resolvedDir, file);

      try {
        const stats = await fs.stat(filePath);
        if (!stats.isFile()) {
          continue;
        }

        // Only the header is needed, so a multi-gigabyte backup in the same
        // directory does not have to be loaded to describe it.
        const info = await this.readBackupHeader(filePath, stats.size);
        if (!info) {
          if (file.endsWith('.json')) {
            defaultLogger.warn(`Invalid backup file: ${file}`);
          }
          continue;
        }

        backups.push({
          file: file,
          path: filePath,
          version: info.version,
          timestamp: info.timestamp,
          entries: info.entries,
          size: stats.size
        });
      } catch (error) {
        defaultLogger.warn(`Invalid backup file: ${file}`);
        continue;
      }
    }

    return backups.sort((a, b) => {
      const aTime = Date.parse(a.timestamp);
      const bTime = Date.parse(b.timestamp);
      if (isNaN(aTime) && isNaN(bTime)) return 0;
      if (isNaN(aTime)) return 1;
      if (isNaN(bTime)) return -1;
      return bTime - aTime;
    });
  }

  /**
   * Read just enough of a backup file to describe it.
   * @private
   */
  async readBackupHeader(filePath, size) {
    if (size === 0) {
      return null;
    }

    const handle = await fs.open(filePath, 'r');
    let head;
    try {
      const length = Math.min(size, headerReadBytes);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, 0);
      head = buffer.toString('utf8');
    } finally {
      await handle.close();
    }

    if (size <= headerReadBytes) {
      let parsed;
      try {
        parsed = JSON.parse(head);
      } catch (error) {
        return null;
      }
      if (!parsed || typeof parsed !== 'object' || !parsed.version || !parsed.timestamp) {
        return null;
      }
      return {
        version: parsed.version,
        timestamp: parsed.timestamp,
        entries: parsed.entries
      };
    }

    const versionMatch = head.match(/"version"\s*:\s*"([^"]*)"/);
    const timestampMatch = head.match(/"timestamp"\s*:\s*"([^"]*)"/);
    const entriesMatch = head.match(/"entries"\s*:\s*(\d+)/);

    if (!versionMatch || !timestampMatch) {
      return null;
    }

    return {
      version: versionMatch[1],
      timestamp: timestampMatch[1],
      entries: entriesMatch ? Number(entriesMatch[1]) : undefined
    };
  }
}

module.exports = BackupManager;
