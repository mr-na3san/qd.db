const Database = require('better-sqlite3');
const fs = require('fs').promises;
const path = require('path');
const writeFileAtomic = require('write-file-atomic');
const { ReadError, WriteError, TimeoutError } = require('../utils/errors');
const { redactPaths } = require('../utils/helpers');
const Serializer = require('../utils/serializer');

const allowedExtensions = Object.freeze(new Set(['', '.json', '.db', '.sqlite']));
const maxFileSizeMb = 1024;
const streamChunkSize = 100;
const streamPageSize = 50;
const streamPageBytes = 8 * 1024 * 1024;
const formatVersion = 3;
const maxChangeRows = 1000;
const maxCachedStatements = 64;

/**
 * Serializes asynchronous sections of work so two writers never interleave a
 * read-modify-write on the same file.
 */
class Mutex {
  constructor() {
    this.queue = [];
    this.busy = false;
  }

  run(task, timeoutMs) {
    return new Promise((resolve, reject) => {
      const entry = { task, resolve, reject, timer: null, started: false, cancelled: false };

      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (entry.started) {
            return;
          }
          entry.cancelled = true;
          const index = this.queue.indexOf(entry);
          if (index !== -1) {
            this.queue.splice(index, 1);
          }
          reject(new TimeoutError(`Operation timed out after ${timeoutMs}ms waiting for exclusive access`));
        }, timeoutMs);
      }

      this.queue.push(entry);
      this.pump();
    });
  }

  pump() {
    if (this.busy) {
      return;
    }

    const entry = this.queue.shift();

    if (!entry) {
      return;
    }

    if (entry.cancelled) {
      this.pump();
      return;
    }

    entry.started = true;

    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }

    this.busy = true;

    Promise.resolve()
      .then(entry.task)
      .then(
        value => {
          this.busy = false;
          entry.resolve(value);
          this.pump();
        },
        error => {
          this.busy = false;
          entry.reject(error);
          this.pump();
        }
      );
  }
}

class DatabaseConnection {
  constructor(filePath = 'quantum.sqlite', options = {}) {
    this.isMemory = filePath === ':memory:';
    this.filePath = this.isMemory ? ':memory:' : path.resolve(filePath);
    this.db = null;
    this.isConnected = false;
    this.isJSON = !this.isMemory && path.extname(this.filePath).toLowerCase() === '.json';
    this.onError = typeof options.onError === 'function' ? options.onError : null;
    this.jsonMutex = new Mutex();
    this.connecting = null;
    this.isDestroyed = false;
    this.inFlight = 0;
    this.idleWaiters = [];
    this.hasExpiry = false;
    this.inTransaction = false;
    this.formatVersion = formatVersion;
    this.statements = new Map();
    this.lastChangeSeq = 0;
    this.options = {
      keepConnectionOpen: this.isMemory ? true : (options.keepConnectionOpen ?? true),
      timeout: options.timeout ?? 5000,
      walMode: options.walMode ?? true,
      maxFileSizeMb: options.maxFileSizeMb ?? maxFileSizeMb
    };

    if (this.isMemory) {
      return;
    }

    const ext = path.extname(this.filePath).toLowerCase();
    if (!allowedExtensions.has(ext)) {
      throw new Error('Unsupported file extension. Allowed: .json, .db, .sqlite, or none');
    }
  }

  /**
   * Shorten a message so error text never carries the working directory.
   * @private
   */
  redact(message) {
    return redactPaths(message, [this.filePath, path.dirname(this.filePath)]);
  }

  /**
   * Prepare a statement once and keep it, bounded and least-recently-used
   * first out, so repeated calls do not compile the same SQL again.
   * @param {string} sql SQL text
   * @returns {Object} Prepared statement
   */
  prepare(sql) {
    const cached = this.statements.get(sql);

    if (cached) {
      this.statements.delete(sql);
      this.statements.set(sql, cached);
      return cached;
    }

    const statement = this.db.prepare(sql);

    if (this.statements.size >= maxCachedStatements) {
      const oldest = this.statements.keys().next().value;
      this.statements.delete(oldest);
    }

    this.statements.set(sql, statement);
    return statement;
  }

  clearStatements() {
    this.statements.clear();
  }

  /**
   * Record a change so another process watching the same file can see it.
   * @param {string} key Key that changed
   * @param {string} event Event name
   * @returns {number} Sequence number of the change
   */
  recordChange(key, event) {
    if (this.isJSON || !this.db) {
      return 0;
    }

    try {
      const info = this.prepare('INSERT INTO changes (key, event, ts) VALUES (?, ?, ?)').run(key, event, Date.now());
      const seq = Number(info.lastInsertRowid);
      this.prepare('DELETE FROM changes WHERE seq <= ?').run(seq - maxChangeRows);
      this.lastChangeSeq = seq;
      return seq;
    } catch (error) {
      return 0;
    }
  }

  changesSince(seq) {
    return this.prepare('SELECT seq, key, event, ts FROM changes WHERE seq > ? ORDER BY seq').all(seq);
  }

  dataVersion() {
    return this.prepare('PRAGMA data_version').get().data_version;
  }

  /**
   * Add to a number in one immediate transaction, so two processes incrementing
   * the same key serialize instead of losing an update.
   * @param {string} key Key to change
   * @param {number} amount Amount to add
   * @returns {Promise<number>} New value
   */
  async addNumber(key, amount) {
    return this.executeOperation(async () => {
      const select = this.prepare(this.hasExpiry ? 'SELECT value, expires FROM data WHERE key = ?' : 'SELECT value FROM data WHERE key = ?');
      const insert = this.prepare(this.hasExpiry
        ? 'INSERT OR REPLACE INTO data (key, value, expires) VALUES (?, ?, ?)'
        : 'INSERT OR REPLACE INTO data (key, value) VALUES (?, ?)');

      const run = this.db.transaction(() => {
        const row = select.get(key);
        const current = row && !this.isExpired(row.expires) ? Serializer.deserialize(row.value) : undefined;

        if (current !== undefined && typeof current !== 'number') {
          const { InvalidNumberError } = require('../utils/errors');
          throw new InvalidNumberError('Current value must be a number');
        }

        const next = (current === undefined ? 0 : current) + amount;
        const expires = row && !this.isExpired(row.expires) && row.expires !== undefined ? row.expires : null;

        if (this.hasExpiry) {
          insert.run(key, Serializer.serialize(next), expires);
        } else {
          insert.run(key, Serializer.serialize(next));
        }

        return next;
      });

      return run.immediate();
    });
  }

  /**
   * Run a statement the caller wrote. Rows come back as SQLite returns them.
   * @param {string} sql SQL text
   * @param {Array} params Bound parameters
   * @returns {Promise<Object>} Rows, or the result of a write
   */
  async rawSql(sql, params) {
    return this.executeOperation(async () => {
      const statement = this.prepare(sql);
      const write = !statement.readonly;

      if (statement.reader) {
        return { result: { rows: statement.all(...params) }, write };
      }

      const info = statement.run(...params);
      this.clearStatements();
      return { result: { changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid) }, write };
    });
  }

  async connect() {
    if (this.isDestroyed) {
      throw new Error('Database has been destroyed');
    }

    if (this.isConnected) {
      return;
    }

    if (!this.connecting) {
      this.connecting = this.openConnection();
    }

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  async openConnection() {
    try {
      if (this.isMemory) {
        this.db = new Database(':memory:');
        this.db.exec('CREATE TABLE IF NOT EXISTS data (key TEXT PRIMARY KEY, value TEXT, expires INTEGER)');
        this.db.exec('CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, event TEXT NOT NULL, ts INTEGER NOT NULL)');
        this.applyFormat();
        this.isConnected = true;
        return;
      }

      await this.initialize();
      if (!this.isJSON) {
        this.db = new Database(this.filePath, { timeout: this.options.timeout });
        if (this.options.walMode) {
          this.db.pragma('journal_mode = WAL');
        }
        this.db.pragma('synchronous = NORMAL');
        this.db.pragma('cache_size = -64000');
        this.db.pragma('temp_store = MEMORY');

        this.applyFormat();

        try {
          const stmt = this.prepare('CREATE INDEX IF NOT EXISTS idx_key ON data(key)');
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
   * Read the format version recorded in the file, migrate an older one and
   * refuse a newer one instead of reading it as if it were this version.
   * @private
   */
  applyFormat() {
    const version = this.db.pragma('user_version', { simple: true });

    if (version > formatVersion) {
      throw new Error(`Database format ${version} was written by a newer version of this library (this build reads format ${formatVersion})`);
    }

    const columns = this.prepare('PRAGMA table_info(data)').all().map(column => column.name);

    if (columns.length === 0) {
      const tables = this.prepare("SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table'").get().total;

      if (tables > 0) {
        return;
      }

      // A file that exists but holds no table at all is what a process killed
      // between creating the file and writing the schema leaves behind.
      this.db.exec('CREATE TABLE IF NOT EXISTS data (key TEXT PRIMARY KEY, value TEXT, expires INTEGER)');
      this.hasExpiry = true;
    } else {
      this.hasExpiry = columns.includes('expires');

      if (!this.hasExpiry) {
        try {
          this.db.exec('ALTER TABLE data ADD COLUMN expires INTEGER');
          this.hasExpiry = true;
        } catch (error) {
          const { defaultLogger } = require('../utils/logger');
          defaultLogger.warn(`Could not add the expires column (non-fatal): ${this.redact(error.message)}`);
        }
      }
    }

    try {
      this.db.exec('CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, event TEXT NOT NULL, ts INTEGER NOT NULL)');
    } catch (error) {
      const { defaultLogger } = require('../utils/logger');
      defaultLogger.warn(`Could not create the change log (non-fatal): ${this.redact(error.message)}`);
    }

    if (version < formatVersion) {
      this.db.pragma(`user_version = ${formatVersion}`);
    }

    try {
      this.lastChangeSeq = this.prepare('SELECT IFNULL(MAX(seq), 0) AS seq FROM changes').get().seq;
    } catch (error) {
      this.lastChangeSeq = 0;
    }
  }

  /**
   * Close database connection
   * @private
   */
  close() {
    if (this.db && !this.options.keepConnectionOpen && !this.inTransaction) {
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
      this.clearStatements();
    }
  }

  async initialize() {
    if (this.isMemory) {
      return;
    }

    let exists = true;

    try {
      await fs.access(this.filePath);
    } catch {
      exists = false;
    }

    if (exists && this.isJSON) {
      const stats = await fs.stat(this.filePath).catch(() => null);

      if (stats && stats.size === 0) {
        await writeFileAtomic(this.filePath, '{}', { mode: 0o600 });
        await this.setFilePermissionsSafe(this.filePath);
      }
      return;
    }

    if (!exists) {
      try {
        if (this.isJSON) {
          await writeFileAtomic(this.filePath, '{}', { mode: 0o600 });
          await this.setFilePermissionsSafe(this.filePath);
        } else {
          const db = new Database(this.filePath);
          try {
            db.exec('CREATE TABLE IF NOT EXISTS data (key TEXT PRIMARY KEY, value TEXT, expires INTEGER)');
            db.exec('CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, event TEXT NOT NULL, ts INTEGER NOT NULL)');
            db.pragma(`user_version = ${formatVersion}`);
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
    if (this.isDestroyed) {
      throw new Error('Database has been destroyed');
    }

    await this.connect();
    this.inFlight += 1;

    try {
      return await operation();
    } catch (error) {
      if (this.onError) {
        this.onError(error);
      }

      if (error && (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')) {
        throw new TimeoutError(`Operation timed out waiting for the database lock: ${this.redact(error.message)}`, { cause: error });
      }

      throw error;
    } finally {
      this.inFlight -= 1;

      if (this.inFlight === 0 && this.idleWaiters.length > 0) {
        this.idleWaiters.splice(0).forEach(resolve => resolve());
      }

      if (!this.options.keepConnectionOpen && !this.inTransaction) {
        this.close();
      }
    }
  }

  waitForIdle() {
    if (this.inFlight === 0) {
      return Promise.resolve();
    }

    return new Promise(resolve => this.idleWaiters.push(resolve));
  }

  async expiryOf(key) {
    if (this.isJSON || !this.hasExpiry) {
      return null;
    }

    const row = await this.executeOperation(async () => this.prepare('SELECT expires FROM data WHERE key = ?').get(key));

    if (!row || this.isExpired(row.expires)) {
      return null;
    }

    return row.expires === undefined ? null : row.expires;
  }

  async readExpiries() {
    const expiries = new Map();

    if (this.isJSON || !this.hasExpiry) {
      return expiries;
    }

    const rows = await this.executeOperation(async () => this.prepare('SELECT key, expires FROM data WHERE expires IS NOT NULL').all());

    for (const row of rows) {
      expiries.set(row.key, row.expires);
    }

    return expiries;
  }

  isExpired(expires) {
    return typeof expires === 'number' && expires <= Date.now();
  }

  purgeKey(key) {
    try {
      this.prepare('DELETE FROM data WHERE key = ?').run(key);
    } catch (error) {
      // A row that cannot be deleted is still reported as missing.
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
      if (error instanceof ReadError || error instanceof TimeoutError) throw error;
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
          return { value: Object.prototype.hasOwnProperty.call(data, key) ? data[key] : undefined, expires: null };
        }

        const select = this.hasExpiry
          ? 'SELECT value, expires FROM data WHERE key = ?'
          : 'SELECT value FROM data WHERE key = ?';
        const row = this.prepare(select).get(key);
        if (!row) return { value: undefined, expires: null };
        if (this.isExpired(row.expires)) {
          this.purgeKey(key);
          return { value: undefined, expires: null };
        }
        try {
          return { value: Serializer.deserialize(row.value), expires: row.expires === undefined ? null : row.expires };
        } catch (error) {
          throw new ReadError(`Stored value for key "${key}" could not be read: ${error.message}`, { cause: error });
        }
      });
    } catch (error) {
      if (error instanceof ReadError || error instanceof TimeoutError) throw error;
      throw new ReadError(this.redact(error.message), { cause: error });
    }
  }

  /**
   * Set single value by key
   * @param {string} key Key to set
   * @param {any} value Value to store
   */
  async setValue(key, value, expires) {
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
          }, this.options.timeout);
          return;
        }

        if (this.hasExpiry) {
          this.prepare('INSERT OR REPLACE INTO data (key, value, expires) VALUES (?, ?, ?)')
            .run(key, serialized, expires === undefined ? null : expires);
        } else {
          const stmt = this.prepare('INSERT OR REPLACE INTO data (key, value) VALUES (?, ?)');
          stmt.run(key, serialized);
        }
      });
    } catch (error) {
      if (error instanceof WriteError || error instanceof TimeoutError) throw error;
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
          }, this.options.timeout);
          return;
        }

        const stmt = this.prepare('DELETE FROM data WHERE key = ?');
        stmt.run(key);
      });
    } catch (error) {
      if (error instanceof WriteError || error instanceof TimeoutError) throw error;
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

        const select = this.hasExpiry ? 'SELECT key, value, expires FROM data' : 'SELECT key, value FROM data';
        const rows = this.prepare(select).all();
        const data = Object.create(null);
        rows.forEach(row => {
          if (this.isExpired(row.expires)) {
            return;
          }
          try {
            data[row.key] = Serializer.deserialize(row.value);
          } catch (error) {
            throw new ReadError(`Stored value for key "${row.key}" could not be read: ${error.message}`, { cause: error });
          }
        });
        return data;
      });
    } catch (error) {
      if (error instanceof ReadError || error instanceof TimeoutError) throw error;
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
          }, this.options.timeout);
          return;
        }

        const transaction = this.db.transaction(() => {
          this.db.exec('DELETE FROM data');

          const insertStmt = this.hasExpiry
            ? this.prepare('INSERT INTO data (key, value, expires) VALUES (?, ?, NULL)')
            : this.prepare('INSERT INTO data (key, value) VALUES (?, ?)');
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
      if (error instanceof WriteError || error instanceof TimeoutError) throw error;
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
        prepared = entries.map(entry => [entry.key, Serializer.serialize(entry.value), entry.expires === undefined ? null : entry.expires]);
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
          }, this.options.timeout);
          return;
        }

        const transaction = this.db.transaction(() => {
          const stmt = this.hasExpiry
            ? this.prepare('INSERT OR REPLACE INTO data (key, value, expires) VALUES (?, ?, ?)')
            : this.prepare('INSERT OR REPLACE INTO data (key, value) VALUES (?, ?)');
          for (const entry of prepared) {
            if (this.hasExpiry) {
              stmt.run(entry[0], entry[1], entry[2]);
            } else {
              stmt.run(entry[0], entry[1]);
            }
          }
        });
        transaction();
      });
    } catch (error) {
      if (error instanceof WriteError || error instanceof TimeoutError) throw error;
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
          }, this.options.timeout);
          return;
        }

        const transaction = this.db.transaction(() => {
          const stmt = this.prepare('DELETE FROM data WHERE key = ?');
          keys.forEach(key => stmt.run(key));
        });
        transaction();
      });
    } catch (error) {
      if (error instanceof WriteError || error instanceof TimeoutError) throw error;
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
  async *streamEntries(yieldEvery = streamChunkSize, snapshot = false) {
    let snapshotOpen = false;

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

      if (snapshot && !this.db.inTransaction) {
        this.db.exec('BEGIN');
        snapshotOpen = true;
      }

      // Paging over the primary key rather than the rowid: an update replaces a
      // row with one at the end of the table, so a rowid scan can step over a
      // key it has not visited yet. Each page is bounded by size as well as by
      // count, so a page of large values cannot hold more than streamPageBytes.
      const sizesStmt = this.prepare('SELECT key, length(value) AS size FROM data WHERE key > ? ORDER BY key LIMIT ?');
      const selectStmt = this.prepare(
        this.hasExpiry
          ? 'SELECT key, value, expires FROM data WHERE key > ? AND key <= ? ORDER BY key LIMIT ?'
          : 'SELECT key, value FROM data WHERE key > ? AND key <= ? ORDER BY key LIMIT ?'
      );

      let lastKey = '';
      let count = 0;

      for (;;) {
        let page;
        let upperKey;

        try {
          const sizes = sizesStmt.all(lastKey, streamPageSize);

          if (sizes.length === 0) {
            break;
          }

          let bytes = 0;
          let take = 0;

          for (const row of sizes) {
            const size = row.size || 0;
            if (take > 0 && bytes + size > streamPageBytes) {
              break;
            }
            bytes += size;
            take++;
          }

          upperKey = sizes[take - 1].key;
          page = selectStmt.all(lastKey, upperKey, take);
          lastKey = upperKey;
        } catch (error) {
          throw new ReadError(`Stream iteration failed: ${this.redact(error.message)}`, { cause: error });
        }

        if (page.length === 0) {
          break;
        }

        for (const row of page) {
          lastKey = row.key;
          if (this.isExpired(row.expires)) {
            continue;
          }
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
      if (error instanceof ReadError || error instanceof TimeoutError) throw error;
      throw new ReadError(this.redact(error.message), { cause: error });
    } finally {
      if (snapshotOpen) {
        try {
          this.db.exec('COMMIT');
        } catch (error) {
          try {
            this.db.exec('ROLLBACK');
          } catch (rollbackError) {
            const { defaultLogger } = require('../utils/logger');
            defaultLogger.error('Snapshot release failed:', this.redact(rollbackError.message));
          }
        }
      }
    }
  }

  /**
   * Destroy connection and cleanup
   */
  async destroy() {
    this.isDestroyed = true;
    await this.waitForIdle();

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
    this.clearStatements();
    // The -wal and -shm files are owned by SQLite. Deleting them here would
    // discard committed transactions that another open connection still needs.
  }
}

module.exports = DatabaseConnection;
