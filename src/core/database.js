const Database = require('better-sqlite3');
const fs = require('fs').promises;
const path = require('path');
const writeFileAtomic = require('write-file-atomic');
const { ReadError, WriteError, TimeoutError } = require('../utils/errors');
const { redactPaths } = require('../utils/helpers');
const Serializer = require('../utils/serializer');

const allowedExtensions = Object.freeze(new Set(['.json', '.db', '.sqlite']));
const maxFileSizeMb = 1024;
const streamChunkSize = 100;
const streamPageSize = 50;

/**
 * Serializes asynchronous sections of work so two writers never interleave a
 * read-modify-write on the same file.
 */
class Mutex {
  constructor() {
    this.tail = Promise.resolve();
  }

  run(task) {
    const result = this.tail.then(task, task);
    this.tail = result.then(() => {}, () => {});
    return result;
  }
}

class DatabaseConnection {
  constructor(filePath = 'quantum.sqlite', options = {}) {
    this.filePath = path.resolve(filePath);
    this.db = null;
    this.isConnected = false;
    this.isJSON = path.extname(this.filePath).toLowerCase() === '.json';
    this.onError = typeof options.onError === 'function' ? options.onError : null;
    this.jsonMutex = new Mutex();
    this.options = {
      keepConnectionOpen: options.keepConnectionOpen ?? true,
      timeout: options.timeout ?? 5000,
      walMode: options.walMode ?? true,
      maxFileSizeMb: options.maxFileSizeMb ?? maxFileSizeMb
    };

    const ext = path.extname(this.filePath).toLowerCase();
    if (!allowedExtensions.has(ext)) {
      throw new Error(`Unsupported file extension. Allowed: ${Array.from(allowedExtensions).join(', ')}`);
    }
  }

  /**
   * Shorten a message so error text never carries the working directory.
   * @private
   */
  redact(message) {
    return redactPaths(message, [this.filePath, path.dirname(this.filePath)]);
  }

  async connect() {
    if (this.isConnected) return;

    try {
      await this.initialize();
      if (!this.isJSON) {
        this.db = new Database(this.filePath, { timeout: this.options.timeout });
        if (this.options.walMode) {
          this.db.pragma('journal_mode = WAL');
        }
        this.db.pragma('synchronous = NORMAL');
        this.db.pragma('cache_size = -64000');
        this.db.pragma('temp_store = MEMORY');

        try {
          const stmt = this.db.prepare('CREATE INDEX IF NOT EXISTS idx_key ON data(key)');
          stmt.run();
        } catch (error) {
          const { defaultLogger } = require('../utils/logger');
          defaultLogger.warn(`Index creation failed (non-fatal): ${this.redact(error.message)}`);
        }
      }
      this.isConnected = true;
    } catch (error) {
      if (this.db) {
        try {
          this.db.close();
        } catch (closeError) {
          // The connection never became usable; nothing to recover here.
        }
        this.db = null;
      }
      throw new WriteError(`Connection failed: ${this.redact(error.message)}`, { cause: error });
    }
  }

  /**
   * Close database connection
   * @private
   */
  close() {
    if (this.db && !this.options.keepConnectionOpen) {
      try {
        if (this.options.walMode) {
          this.db.pragma('wal_checkpoint(TRUNCATE)');
        }
      } catch (error) {
        // A checkpoint is best effort; the close below still has to happen.
      }
      this.db.close();
      this.db = null;
      this.isConnected = false;
    }
  }

  async initialize() {
    try {
      await fs.access(this.filePath);
    } catch {
      try {
        if (this.isJSON) {
          await writeFileAtomic(this.filePath, '{}', { mode: 0o600 });
          await this.setFilePermissionsSafe(this.filePath);
        } else {
          const db = new Database(this.filePath);
          try {
            db.exec('CREATE TABLE IF NOT EXISTS data (key TEXT PRIMARY KEY, value TEXT)');
          } finally {
            db.close();
          }
          await this.setFilePermissionsSafe(this.filePath);
        }
      } catch (err) {
        throw new WriteError(`Initialization failed: ${this.redact(err.message)}`, { cause: err });
      }
    }
  }

  async setFilePermissionsSafe(filePath) {
    if (process.platform === 'win32') {
      return;
    }

    try {
      await fs.chmod(filePath, 0o600);
    } catch (error) {
      const { defaultLogger } = require('../utils/logger');
      defaultLogger.warn(`Could not set file permissions (non-fatal): ${this.redact(error.message)}`);
    }
  }

  async executeOperation(operation) {
    await this.connect();

    const timeoutMs = this.options.timeout;
    let timer = null;
    let timedOut = false;

    try {
      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new TimeoutError(`Operation timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        });

        return await Promise.race([operation(), timeoutPromise]);
      }

      return await operation();
    } catch (error) {
      if (this.onError) {
        this.onError(error);
      }
      throw error;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      // Never close the connection while a timed-out operation may still be
      // running against it.
      if (!timedOut && !this.options.keepConnectionOpen) {
        this.close();
      }
    }
  }

  /**
   * Read the JSON file into a prototype-less map. Using a null-prototype object
   * means a key such as "constructor" cannot resolve to an inherited property.
   * @private
   */
  async readJSONFile() {
    let content;

    try {
      const stats = await fs.stat(this.filePath);
      const maxBytes = this.options.maxFileSizeMb * 1024 * 1024;

      if (stats.size > maxBytes) {
        throw new ReadError(`File size (${(stats.size / 1024 / 1024).toFixed(2)}MB) exceeds maximum allowed (${this.options.maxFileSizeMb}MB). Use streaming instead.`);
      }

      content = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error instanceof ReadError) throw error;
      throw new ReadError(`Could not read the database file: ${this.redact(error.message)}`, { cause: error });
    }

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      throw new ReadError(`Invalid JSON format in database file: ${error.message}`, { cause: error });
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ReadError('Database file must contain a JSON object of key/value pairs');
    }

    const data = Object.create(null);
    for (const key of Object.keys(parsed)) {
      data[key] = parsed[key];
    }
    return data;
  }

  /**
   * Write JSON file
   * @private
   */
  async writeJSONFile(data) {
    await writeFileAtomic(this.filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  /**
   * Get single value by key
   * @param {string} key Key to retrieve
   * @returns {Promise<any>} Retrieved value
   */
  async getValue(key) {
    try {
      return await this.executeOperation(async () => {
        if (this.isJSON) {
          const data = await this.readJSONFile();
          return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : undefined;
        }

        const stmt = this.db.prepare('SELECT value FROM data WHERE key = ?');
        const row = stmt.get(key);
        if (!row) return undefined;
        try {
          return Serializer.deserialize(row.value);
        } catch (error) {
          throw new ReadError(`Stored value for key "${key}" could not be read: ${error.message}`, { cause: error });
        }
      });
    } catch (error) {
      if (error instanceof ReadError) throw error;
      throw new ReadError(this.redact(error.message), { cause: error });
    }
  }

  /**
   * Set single value by key
   * @param {string} key Key to set
   * @param {any} value Value to store
   */
  async setValue(key, value) {
    // The JSON backend stores plain JSON, exactly as it always has; only the
    // SQLite backend needs the type-preserving encoding.
    const serialized = this.isJSON ? null : Serializer.serialize(value);

    try {
      await this.executeOperation(async () => {
        if (this.isJSON) {
          await this.jsonMutex.run(async () => {
            const data = await this.readJSONFile();
            data[key] = value;
            await this.writeJSONFile(data);
          });
          return;
        }

        const stmt = this.db.prepare('INSERT OR REPLACE INTO data (key, value) VALUES (?, ?)');
        stmt.run(key, serialized);
      });
    } catch (error) {
      if (error instanceof WriteError) throw error;
      throw new WriteError(this.redact(error.message), { cause: error });
    }
  }

  /**
   * Delete single key
   * @param {string} key Key to delete
   */
  async deleteValue(key) {
    try {
      await this.executeOperation(async () => {
        if (this.isJSON) {
          await this.jsonMutex.run(async () => {
            const data = await this.readJSONFile();
            delete data[key];
            await this.writeJSONFile(data);
          });
          return;
        }

        const stmt = this.db.prepare('DELETE FROM data WHERE key = ?');
        stmt.run(key);
      });
    } catch (error) {
      if (error instanceof WriteError) throw error;
      throw new WriteError(this.redact(error.message), { cause: error });
    }
  }

  /**
   * Read all data from database
   * @returns {Promise<Object>} Database contents
   */
  async readData() {
    try {
      return await this.executeOperation(async () => {
        if (this.isJSON) {
          return await this.readJSONFile();
        }

        const rows = this.db.prepare('SELECT key, value FROM data').all();
        const data = Object.create(null);
        rows.forEach(row => {
          try {
            data[row.key] = Serializer.deserialize(row.value);
          } catch (error) {
            throw new ReadError(`Stored value for key "${row.key}" could not be read: ${error.message}`, { cause: error });
          }
        });
        return data;
      });
    } catch (error) {
      if (error instanceof ReadError) throw error;
      throw new ReadError(this.redact(error.message), { cause: error });
    }
  }

  async writeData(data) {
    let entries = null;

    if (!this.isJSON) {
      entries = [];
      for (const key of Object.keys(data)) {
        entries.push([key, Serializer.serialize(data[key])]);
      }
    }

    try {
      await this.executeOperation(async () => {
        if (this.isJSON) {
          await this.jsonMutex.run(async () => {
            await this.writeJSONFile(data);
          });
          return;
        }

        const transaction = this.db.transaction(() => {
          this.db.exec('DELETE FROM data');

          const insertStmt = this.db.prepare('INSERT INTO data (key, value) VALUES (?, ?)');
          for (const [key, value] of entries) {
            insertStmt.run(key, value);
          }
        });
        transaction();

        // VACUUM cannot run inside a transaction, so it happens after the
        // commit. Space reclamation is best effort.
        try {
          this.db.exec('VACUUM');
        } catch (error) {
          const { defaultLogger } = require('../utils/logger');
          defaultLogger.warn(`VACUUM after write failed (non-fatal): ${this.redact(error.message)}`);
        }
      });
    } catch (error) {
      if (error instanceof WriteError) throw error;
      throw new WriteError(this.redact(error.message), { cause: error });
    }
  }

  /**
   * Batch set multiple values
   * @param {Array<{key: string, value: any}>} entries Entries to set
   */
  async batchSet(entries) {
    let prepared = null;

    if (!this.isJSON) {
      try {
        prepared = entries.map(entry => [entry.key, Serializer.serialize(entry.value)]);
      } catch (error) {
        // Encoding happens before the transaction, so a value that cannot be
        // stored must be reported the same way the single-write path reports it.
        throw new WriteError(error.message, { cause: error });
      }
    }

    try {
      await this.executeOperation(async () => {
        if (this.isJSON) {
          await this.jsonMutex.run(async () => {
            const data = await this.readJSONFile();
            for (const entry of entries) {
              data[entry.key] = entry.value;
            }
            await this.writeJSONFile(data);
          });
          return;
        }

        const transaction = this.db.transaction(() => {
          const stmt = this.db.prepare('INSERT OR REPLACE INTO data (key, value) VALUES (?, ?)');
          for (const [key, value] of prepared) {
            stmt.run(key, value);
          }
        });
        transaction();
      });
    } catch (error) {
      if (error instanceof WriteError) throw error;
      throw new WriteError(this.redact(error.message), { cause: error });
    }
  }

  /**
   * Batch delete multiple keys
   * @param {Array<string>} keys Keys to delete
   */
  async batchDelete(keys) {
    try {
      await this.executeOperation(async () => {
        if (this.isJSON) {
          await this.jsonMutex.run(async () => {
            const data = await this.readJSONFile();
            keys.forEach(key => delete data[key]);
            await this.writeJSONFile(data);
          });
          return;
        }

        const transaction = this.db.transaction(() => {
          const stmt = this.db.prepare('DELETE FROM data WHERE key = ?');
          keys.forEach(key => stmt.run(key));
        });
        transaction();
      });
    } catch (error) {
      if (error instanceof WriteError) throw error;
      throw new WriteError(this.redact(error.message), { cause: error });
    }
  }

  /**
   * Stream every entry.
   *
   * SQLite rows are read in pages ordered by rowid instead of holding an open
   * iterator: an iterator keeps the connection busy, which makes any write from
   * inside the loop fail with "database connection is busy".
   */
  async *streamEntries(yieldEvery = streamChunkSize) {
    try {
      await this.connect();

      if (this.isJSON) {
        const data = await this.readJSONFile();
        const keys = Object.keys(data);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          yield { key, value: data[key] };
          if (i % yieldEvery === 0 && i > 0) {
            await new Promise(resolve => setImmediate(resolve));
          }
        }
        return;
      }

      // A table created WITHOUT ROWID has no rowid to page over, so the scan
      // falls back to ordering by the primary key instead of failing outright.
      let rows;
      let pageByKey = false;
      try {
        const bound = this.db.prepare('SELECT IFNULL(MAX(rowid), 0) AS maxRowId FROM data').get().maxRowId;
        rows = this.db.prepare(
          'SELECT rowid AS rid, key, value FROM data WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?'
        );
        rows = { stmt: rows, bound };
      } catch (error) {
        pageByKey = true;
      }

      let count = 0;

      if (pageByKey) {
        const selectStmt = this.db.prepare('SELECT key, value FROM data WHERE key > ? ORDER BY key LIMIT ?');
        let lastKey = '';
        for (;;) {
          let page;
          try {
            page = selectStmt.all(lastKey, streamPageSize);
          } catch (error) {
            throw new ReadError(`Stream iteration failed: ${this.redact(error.message)}`, { cause: error });
          }
          if (page.length === 0) break;
          for (const row of page) {
            lastKey = row.key;
            let value;
            try {
              value = Serializer.deserialize(row.value);
            } catch (error) {
              throw new ReadError(`Stored value for key "${row.key}" could not be read: ${error.message}`, { cause: error });
            }
            yield { key: row.key, value };
            count++;
            if (count % yieldEvery === 0) {
              await new Promise(resolve => setImmediate(resolve));
            }
          }
        }
        return;
      }

      // Pin the upper rowid bound before scanning. Updating a row replaces it
      // with a new rowid at the end of the table, so without a bound a loop
      // that writes while it streams would keep meeting the rows it just moved.
      let lastRowId = -1;

      for (;;) {
        let page;
        try {
          page = rows.stmt.all(lastRowId, rows.bound, streamPageSize);
        } catch (error) {
          throw new ReadError(`Stream iteration failed: ${this.redact(error.message)}`, { cause: error });
        }

        if (page.length === 0) {
          break;
        }

        for (const row of page) {
          lastRowId = row.rid;
          let value;
          try {
            value = Serializer.deserialize(row.value);
          } catch (error) {
            throw new ReadError(`Stored value for key "${row.key}" could not be read: ${error.message}`, { cause: error });
          }
          yield { key: row.key, value };
          count++;
          if (count % yieldEvery === 0) {
            await new Promise(resolve => setImmediate(resolve));
          }
        }
      }
    } catch (error) {
      if (error instanceof ReadError) throw error;
      throw new ReadError(this.redact(error.message), { cause: error });
    }
  }

  /**
   * Destroy connection and cleanup
   */
  async destroy() {
    if (this.db) {
      try {
        if (!this.isJSON && this.options.walMode) {
          this.db.pragma('wal_checkpoint(TRUNCATE)');
        }
      } catch (error) {
        // Checkpoint is best effort; the close below still has to happen.
      }
      this.db.close();
      this.db = null;
    }
    this.isConnected = false;
    // The -wal and -shm files are owned by SQLite. Deleting them here would
    // discard committed transactions that another open connection still needs.
  }
}

module.exports = DatabaseConnection;
