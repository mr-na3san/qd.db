const { AsyncLocalStorage } = require('node:async_hooks');
const DatabaseConnection = require('./core/database');
const CacheManager = require('./core/cache');
const BatchManager = require('./core/batch');
const BackupManager = require('./core/backup');
const WatcherManager = require('./core/watcher');
const QueryBuilder = require('./core/query');
const operations = require('./core/operations');
const { TransactionError, NotArrayError, InvalidNumberError, InvalidValue, WriteError, TimeoutError } = require('./utils/errors');
const { validateKey, validateValue, redactPaths } = require('./utils/helpers');
const Serializer = require('./utils/serializer');

const allowedOptions = new Set([
  'cache', 'cacheSize', 'cacheTTL', 'cacheMaxMemoryMB',
  'batch', 'batchSize', 'batchDelay', 'operationTimeout',
  'keepConnectionOpen', 'timeout', 'walMode', 'maxFileSizeMb'
]);

const now = () => Number(process.hrtime.bigint()) / 1e6;
const externalWatchIntervalMs = 250;

class QuantumDB {
  /**
   * Create new QuantumDB instance
   * @param {string} [filename='quantum.sqlite'] Database file path
   * @param {Object} [options={}] Database options
   * @param {boolean} [options.cache=true] Enable cache
   * @param {number} [options.cacheSize=1000] Maximum cache entries
   * @param {number} [options.cacheTTL=0] Cache TTL in milliseconds (0 = no expiry)
   * @param {number} [options.cacheMaxMemoryMB=100] Maximum cache memory in MB
   * @param {boolean} [options.batch=true] Enable batch operations
   * @param {number} [options.batchSize=100] Maximum batch size
   * @param {number} [options.batchDelay=50] Batch delay in ms
   * @param {number} [options.operationTimeout=30000] Batch operation timeout in ms
   * @param {boolean} [options.keepConnectionOpen=true] Keep SQLite connection open
   * @param {number} [options.timeout=5000] Operation timeout in ms
   */
  constructor(filename = 'quantum.sqlite', options = {}) {
    if (typeof filename !== 'string' || filename.trim() === '') {
      throw new TypeError('Filename must be a non-empty string');
    }

    if (filename.length > 255) {
      throw new Error('Filename must be 255 characters or less');
    }

    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Options must be an object');
    }

    // A null byte cannot appear in a path on any platform. Everything else that
    // used to be rejected here (":" on POSIX, for example) is a legal filename
    // character, and rejecting it made valid paths unusable.
    if (filename.includes('\u0000')) {
      throw new Error('Filename contains invalid characters');
    }

    const base = require('path').basename(filename);

    if (filename !== ':memory:' && (base.trim() === '' || base === '.' || base === '..')) {
      throw new Error('Filename must name a file');
    }

    let stats = null;

    try {
      stats = require('node:fs').statSync(filename);
    } catch (error) {
      stats = null;
    }

    if (stats && stats.isDirectory()) {
      throw new Error('Filename must name a file, not a directory');
    }

    if (process.platform === 'win32' && filename !== ':memory:' && /[<>:"|?*]/.test(filename)) {
      throw new Error('Filename contains invalid characters');
    }

    this.validateOptions(options);

    this.stats = {
      reads: 0,
      writes: 0,
      deletes: 0,
      startTime: Date.now(),
      errors: 0,
      totalReadTime: 0,
      totalWriteTime: 0,
      totalDeleteTime: 0,
      bytesRead: 0,
      bytesWritten: 0
    };

    this.destroyed = false;
    this.activeTransaction = null;
    // Writes that are queued but not yet on disk. Reads consult this first so a
    // caller always sees its own writes, and so read-modify-write helpers such
    // as add() and push() cannot lose an update to a write still in the queue.
    this.pendingWrites = new Map();
    this.keyLocks = new Map();
    this.transactionLock = Promise.resolve();
    this.transactionQueue = 0;
    this.transactionContext = new AsyncLocalStorage();
    this.externalTimer = null;
    this.externalVersion = null;
    this.externalStarting = false;
    this.externalSeq = 0;

    this.db = new DatabaseConnection(filename, {
      keepConnectionOpen: options.keepConnectionOpen ?? true,
      timeout: options.timeout ?? 5000,
      walMode: options.walMode ?? true,
      maxFileSizeMb: options.maxFileSizeMb,
      onError: () => {
        this.stats.errors++;
      }
    });

    this.options = {
      cache: options.cache ?? true,
      cacheSize: options.cacheSize ?? 1000,
      cacheTTL: options.cacheTTL ?? 0,
      cacheMaxMemoryMB: options.cacheMaxMemoryMB ?? 100,
      batch: options.batch ?? true,
      batchSize: options.batchSize ?? 100,
      batchDelay: options.batchDelay ?? 50,
      operationTimeout: options.operationTimeout ?? 30000,
      keepConnectionOpen: options.keepConnectionOpen ?? true,
      timeout: options.timeout ?? 5000
    };

    this.cache = this.options.cache
      ? new CacheManager({
          maxSize: this.options.cacheSize,
          ttl: this.options.cacheTTL,
          maxMemoryMB: this.options.cacheMaxMemoryMB
        })
      : null;

    if (this.options.batch) {
      this.writeBatch = new BatchManager(
        async (ops) => {
          const entries = ops.map(op => ({ key: op.key, value: op.value, expires: op.expires }));
          await this.db.batchSet(entries);
        },
        this.options.batchSize,
        this.options.batchDelay,
        this.options.operationTimeout
      );
    } else {
      this.writeBatch = null;
    }

    this.backupManager = new BackupManager(this.db);
    this.watcherManager = new WatcherManager({ maxWatchers: 1000 });
    this.restoreInFlight = null;
  }

  /**
   * Validate options
   * @private
   */
  validateOptions(options) {
    const unknownOptions = Object.keys(options).filter(
      key => !allowedOptions.has(key)
    );

    if (unknownOptions.length > 0) {
      throw new Error(`Unknown options: ${unknownOptions.join(', ')}. Allowed options: ${Array.from(allowedOptions).join(', ')}`);
    }

    if (options.cache !== undefined && typeof options.cache !== 'boolean') {
      throw new TypeError('cache must be a boolean');
    }

    if (options.batch !== undefined && typeof options.batch !== 'boolean') {
      throw new TypeError('batch must be a boolean');
    }

    if (options.keepConnectionOpen !== undefined && typeof options.keepConnectionOpen !== 'boolean') {
      throw new TypeError('keepConnectionOpen must be a boolean');
    }

    if (options.walMode !== undefined && typeof options.walMode !== 'boolean') {
      throw new TypeError('walMode must be a boolean');
    }

    if (options.cacheSize !== undefined && (!Number.isInteger(options.cacheSize) || options.cacheSize < 1)) {
      throw new TypeError('cacheSize must be a positive integer');
    }

    if (options.cacheTTL !== undefined && (!Number.isInteger(options.cacheTTL) || options.cacheTTL < 0)) {
      throw new TypeError('cacheTTL must be a non-negative integer');
    }

    if (options.cacheMaxMemoryMB !== undefined && (typeof options.cacheMaxMemoryMB !== 'number' || options.cacheMaxMemoryMB <= 0)) {
      throw new TypeError('cacheMaxMemoryMB must be a positive number');
    }

    if (options.batchSize !== undefined && (!Number.isInteger(options.batchSize) || options.batchSize < 1)) {
      throw new TypeError('batchSize must be a positive integer');
    }

    if (options.batchDelay !== undefined && (typeof options.batchDelay !== 'number' || options.batchDelay < 0)) {
      throw new TypeError('batchDelay must be a non-negative number');
    }

    if (options.operationTimeout !== undefined && (!Number.isInteger(options.operationTimeout) || options.operationTimeout < 1)) {
      throw new TypeError('operationTimeout must be a positive integer');
    }

    if (options.timeout !== undefined && (!Number.isInteger(options.timeout) || options.timeout < 1)) {
      throw new TypeError('timeout must be a positive integer');
    }

    if (options.maxFileSizeMb !== undefined && (typeof options.maxFileSizeMb !== 'number' || !Number.isFinite(options.maxFileSizeMb) || options.maxFileSizeMb <= 0)) {
      throw new TypeError('maxFileSizeMb must be a positive number');
    }
  }

  /**
   * Refuse work once the database has been closed.
   * @private
   */
  assertUsable() {
    if (this.destroyed) {
      throw new Error('Database has been destroyed');
    }
  }

  /**
   * Deep copy a value so nothing outside the database holds a reference to it.
   * @private
   */
  resolveExpiry(options) {
    if (options === undefined || options === null) {
      return null;
    }

    if (typeof options !== 'object' || Array.isArray(options)) {
      throw new InvalidValue('Options must be an object');
    }

    const ttl = options.ttl;

    if (ttl === undefined) {
      return null;
    }

    if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) {
      throw new InvalidValue('ttl must be a positive number of milliseconds');
    }

    if (this.db.isJSON) {
      throw new InvalidValue('ttl is only supported with the SQLite backend');
    }

    return Date.now() + ttl;
  }

  snapshotValue(value) {
    try {
      return Serializer.clone(value);
    } catch (error) {
      throw new WriteError(error.message, { cause: error });
    }
  }

  /**
   * Transaction the current async call belongs to, if any. A transaction opened
   * by another part of the program is not this caller's transaction, so its
   * work must not be written into it.
   * @private
   */
  currentTransaction() {
    const context = this.transactionContext.getStore();
    return context && context === this.activeTransaction ? context : null;
  }

  /**
   * Wait for an open transaction to finish before touching the connection.
   * @private
   */
  transactionWait() {
    if (this.currentTransaction() || this.transactionQueue === 0) {
      return null;
    }

    return this.transactionLock.then(() => {}, () => {});
  }

  async awaitTransaction() {
    const wait = this.transactionWait();

    if (wait) {
      await wait;
    }
  }

  /**
   * Run a read-modify-write sequence for one key without letting another one
   * for the same key interleave with it.
   * @private
   */
  async withKeyLock(key, task) {
    const previous = this.keyLocks.get(key) || Promise.resolve();

    const run = () => task().then(
      value => ({ ok: true, value }),
      error => ({ ok: false, error })
    );

    // Run after the previous holder whether it succeeded or failed.
    const current = previous.then(run, run);
    const settled = current.then(() => {}, () => {});
    this.keyLocks.set(key, settled);

    const outcome = await current;

    if (this.keyLocks.get(key) === settled) {
      this.keyLocks.delete(key);
    }

    if (!outcome.ok) {
      throw outcome.error;
    }
    return outcome.value;
  }

  cacheLifetime(expires) {
    const remaining = expires ? Math.max(1, expires - Date.now()) : null;
    const limit = this.options.cacheTTL > 0 ? this.options.cacheTTL : null;

    if (remaining === null) {
      return limit === null ? undefined : limit;
    }

    return limit === null ? remaining : Math.min(remaining, limit);
  }

  /**
   * Value a watcher should report as "before" this change. Reads the queued
   * write first, then the cache; it never goes to disk, so writes stay cheap.
   * @private
   */
  peekCached(key) {
    const queued = this.pendingWrites.get(key);
    if (queued) {
      if (queued.operation === 'delete') {
        return undefined;
      }
      return queued.expires && queued.expires <= Date.now() ? undefined : Serializer.clone(queued.value);
    }
    if (this.cache && this.cache.has(key)) {
      return this.cache.get(key);
    }
    return undefined;
  }

  /**
   * Write one key without emitting a "set" event. Used by the helpers that emit
   * their own event type.
   * @private
   */
  async writeValue(key, value, snapshot, expires) {
    if (!snapshot) {
      value = this.snapshotValue(value);
    }

    const transaction = this.currentTransaction();

    if (transaction) {
      // The caller emits the event for this write (set, push, add, ...), so the
      // proxy must not record a second one.
      transaction.suppressRecord = true;
      try {
        transaction.proxy.set(key, value, { expires });
      } finally {
        transaction.suppressRecord = false;
      }
      return;
    }

    if (this.writeBatch) {
      const token = { operation: 'set', value, expires };
      this.pendingWrites.set(key, token);
      try {
        await this.writeBatch.add({ key, value, expires });
        if (this.cache) {
          this.cache.set(key, value, this.cacheLifetime(expires));
        }
      } finally {
        if (this.pendingWrites.get(key) === token) {
          this.pendingWrites.delete(key);
        }
      }
      return;
    }

    await operations.set(this.db, key, value, null, expires);
    if (this.cache) {
      this.cache.set(key, value, this.cacheLifetime(expires));
    }
  }

  /**
   * Emit a change event. Events raised inside a transaction are held until the
   * transaction commits, so a rollback never reports a change that did not happen.
   * @private
   */
  notify(event, key, value, oldValue, options) {
    const transaction = this.currentTransaction();

    if (transaction) {
      transaction.events.push({ event, key, value, oldValue });
      return;
    }
    this.db.recordChange(key, event);
    this.watcherManager.notify(event, key, value, oldValue, options);
  }

  /**
   * Watch the file for writes made by another process. The check is a
   * data_version pragma that runs only while a watcher or listener exists.
   * @private
   */
  async startExternalWatch() {
    if (this.externalTimer || this.externalStarting || this.db.isJSON || this.destroyed) {
      return;
    }

    this.externalStarting = true;

    try {
      await this.db.connect();
      this.externalSeq = this.db.lastChangeSeq;
      this.externalVersion = this.db.dataVersion();

      if (this.destroyed || !this.watcherManager.hasWatchers()) {
        return;
      }

      this.externalTimer = setInterval(() => {
        this.pollExternalChanges().catch(() => {});
      }, externalWatchIntervalMs);

      if (this.externalTimer.unref) {
        this.externalTimer.unref();
      }
    } finally {
      this.externalStarting = false;
    }
  }

  stopExternalWatch() {
    if (this.externalTimer) {
      clearInterval(this.externalTimer);
      this.externalTimer = null;
    }
  }

  async pollExternalChanges() {
    if (this.destroyed || !this.watcherManager.hasWatchers()) {
      this.stopExternalWatch();
      return;
    }

    await this.db.connect();

    const version = this.db.dataVersion();

    if (version === this.externalVersion) {
      return;
    }

    this.externalVersion = version;

    const rows = this.db.changesSince(this.externalSeq);

    if (rows.length === 0) {
      return;
    }

    this.externalSeq = rows[rows.length - 1].seq;

    for (const row of rows) {
      this.watcherManager.notify(row.event, row.key, undefined, undefined);
    }
  }

  /**
   * Get value by key
   * @param {string} key Key to retrieve
   * @param {any} [defaultValue] Default value if key doesn't exist
   * @returns {Promise<any>} Retrieved value
   */
  async get(key, defaultValue) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }

    this.stats.reads++;
    const startedAt = now();

    try {
      let value;

      const queued = this.pendingWrites.get(key);
      if (queued) {
        validateKey(key);
        value = queued.operation === 'delete' ? undefined : Serializer.clone(queued.value);
        if (queued.expires && queued.expires <= Date.now()) {
          value = undefined;
        }
      } else if (this.currentTransaction()) {
        validateKey(key);
        value = await this.currentTransaction().proxy.get(key);
      } else {
        // operations.get validates the key itself.
        value = await operations.get(this.db, key, this.cache, expires => this.cacheLifetime(expires));
      }

      return value !== undefined ? value : defaultValue;
    } finally {
      this.stats.totalReadTime += now() - startedAt;
    }
  }

  /**
   * Set value by key
   * @param {string} key Key to set
   * @param {any} value Value to store
   * @returns {Promise<void>}
   */
  async set(key, value, options) {
    this.assertUsable();
    // Validation has to happen here, before the value is queued: a queued write
    // used to reach the storage layer without ever being checked.
    validateKey(key);
    validateValue(value);

    // The value is snapshotted before the first await, so a caller that changes
    // the object right after calling set() cannot change what is stored.
    const snapshot = this.snapshotValue(value);
    const expires = this.resolveExpiry(options);
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }

    this.stats.writes++;
    const startedAt = now();

    try {
      const oldValue = this.peekCached(key);
      await this.writeValue(key, snapshot, true, expires);
      this.notify('set', key, snapshot, oldValue);
    } finally {
      this.stats.totalWriteTime += now() - startedAt;
    }
  }

  async push(key, value) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }
    validateKey(key);
    validateValue(value);

    this.stats.writes++;
    const startedAt = now();

    try {
      await this.withKeyLock(key, async () => {
        if (this.pendingWrites.has(key)) {
          await this.flush();
        }
        const oldValue = await this.get(key);
        if (oldValue !== undefined && !Array.isArray(oldValue)) {
          throw new NotArrayError();
        }
        const array = oldValue === undefined ? [] : [...oldValue];
        array.push(value);
        await this.writeValue(key, array, false, await this.db.expiryOf(key));
        this.notify('push', key, value, oldValue);
      });
    } finally {
      this.stats.totalWriteTime += now() - startedAt;
    }
  }

  async pull(key, value) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }
    validateKey(key);
    validateValue(value);

    this.stats.writes++;
    const startedAt = now();

    try {
      await this.withKeyLock(key, async () => {
        if (this.pendingWrites.has(key)) {
          await this.flush();
        }
        const oldValue = await this.get(key);
        if (oldValue === undefined) {
          return;
        }
        if (!Array.isArray(oldValue)) {
          throw new NotArrayError();
        }
        const filtered = oldValue.filter(item => item !== value);
        await this.writeValue(key, filtered, false, await this.db.expiryOf(key));
        this.notify('pull', key, value, oldValue);
      });
    } finally {
      this.stats.totalWriteTime += now() - startedAt;
    }
  }

  /**
   * Delete key
   * @param {string} key Key to delete
   */
  async delete(key) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }
    validateKey(key);

    this.stats.deletes++;
    const startedAt = now();

    try {
      const transaction = this.currentTransaction();

      if (transaction) {
        const oldValue = await this.get(key);
        transaction.proxy.delete(key);
        this.notify('delete', key, undefined, oldValue);
        return;
      }

      // A write for this key may still be in the queue; deleting first would
      // let that write put the key back afterwards.
      await this.flush();

      const oldValue = await this.get(key);
      await operations.deleteKey(this.db, key, null);
      if (this.cache) {
        this.cache.delete(key);
      }
      this.notify('delete', key, undefined, oldValue);
    } finally {
      this.stats.totalDeleteTime += now() - startedAt;
    }
  }

  /**
   * Delete multiple keys
   * @param {string[]} keys Keys to delete
   */
  async bulkDelete(keys) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }

    if (!Array.isArray(keys)) {
      throw new InvalidValue('Keys must be an array');
    }
    keys.forEach(key => validateKey(key));

    this.stats.deletes += keys.length;
    const startedAt = now();

    try {
      const transaction = this.currentTransaction();

      if (transaction) {
        for (const key of keys) {
          const oldValue = await this.get(key);
          transaction.proxy.delete(key);
          this.notify('delete', key, undefined, oldValue);
        }
        return;
      }

      await this.flush();
      await operations.bulkDelete(this.db, keys, null);
      if (this.cache) {
        keys.forEach(key => this.cache.delete(key));
      }
      keys.forEach(key => {
        this.notify('delete', key, undefined);
      });
    } finally {
      this.stats.totalDeleteTime += now() - startedAt;
    }
  }

  /**
   * Set multiple key-value pairs
   * @param {Array<{key: string, value: any}>} entries Entries to set
   */
  async bulkSet(entries) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }

    if (!Array.isArray(entries)) {
      throw new TypeError('Entries must be an array');
    }

    if (this.currentTransaction()) {
      entries.forEach(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new InvalidValue('Each entry must be an object with key and value');
        }
        if (entry.value === undefined) {
          throw new InvalidValue('Each entry must have key and value');
        }
        validateKey(entry.key);
        validateValue(entry.value);
      });
    }

    this.stats.writes += entries.length;
    const startedAt = now();

    try {
      const transaction = this.currentTransaction();

      if (transaction) {
        for (const { key, value } of entries) {
          const oldValue = this.peekCached(key);
          transaction.proxy.set(key, value);
          this.notify('set', key, value, oldValue);
        }
        return;
      }

      // Flush first so queued writes for these keys cannot land after the bulk
      // write and silently win.
      await this.flush();
      await operations.bulkSet(this.db, entries, null);
      if (this.cache) {
        entries.forEach(({ key, value }) => {
          this.cache.set(key, value);
        });
      }
      entries.forEach(({ key, value }) => {
        this.notify('set', key, value);
      });
    } finally {
      this.stats.totalWriteTime += now() - startedAt;
    }
  }

  /**
   * Get all key-value pairs
   * @returns {Promise<Array<{key: string, value: any}>>} All entries
   */
  async getAll() {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }
    await this.flush();
    this.stats.reads++;
    const startedAt = now();
    try {
      return await operations.getAll(this.db);
    } finally {
      this.stats.totalReadTime += now() - startedAt;
    }
  }

  /**
   * Clear all data
   */
  async clear() {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }

    this.stats.deletes++;
    const startedAt = now();

    try {
      const transaction = this.currentTransaction();

      if (transaction) {
        const keys = transaction.allKeys();
        for (const key of keys) {
          transaction.proxy.delete(key);
        }
        this.notify('clear', '*');
        return;
      }

      await this.flush();
      await operations.clearAll(this.db, null);
      if (this.cache) {
        this.cache.clear();
      }
      this.notify('clear', '*');
    } finally {
      this.stats.totalDeleteTime += now() - startedAt;
    }
  }

  /**
   * Increment numeric value
   * @param {string} key Key of numeric value
   * @param {number} [amount=1] Amount to increment
   * @returns {Promise<number>} New value
   */
  async add(key, amount = 1) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }
    validateKey(key);
    if (typeof amount !== 'number' || !Number.isFinite(amount)) {
      throw new InvalidNumberError('Amount must be a finite number');
    }

    this.stats.writes++;
    const startedAt = now();

    try {
      return await this.withKeyLock(key, async () => {
        const current = await this.get(key);
        if (current !== undefined && typeof current !== 'number') {
          throw new InvalidNumberError('Current value must be a number');
        }
        if (!this.currentTransaction() && !this.db.isJSON) {
          if (this.pendingWrites.has(key)) {
            await this.flush();
          }

          const next = await this.db.addNumber(key, amount);
          if (this.cache) {
            this.cache.set(key, next, this.cacheLifetime(await this.db.expiryOf(key)));
          }
          this.notify('add', key, next, current);
          return next;
        }

        const newValue = (current === undefined ? 0 : current) + amount;
        await this.writeValue(key, newValue, false, await this.db.expiryOf(key));
        this.notify('add', key, newValue, current);
        return newValue;
      });
    } finally {
      this.stats.totalWriteTime += now() - startedAt;
    }
  }

  /**
   * Decrement numeric value
   * @param {string} key Key of numeric value
   * @param {number} [amount=1] Amount to decrement
   * @returns {Promise<number>} New value
   */
  async subtract(key, amount = 1) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }
    validateKey(key);
    if (typeof amount !== 'number' || !Number.isFinite(amount)) {
      throw new InvalidNumberError('Amount must be a finite number');
    }

    this.stats.writes++;
    const startedAt = now();

    try {
      return await this.withKeyLock(key, async () => {
        const current = await this.get(key);
        if (current !== undefined && typeof current !== 'number') {
          throw new InvalidNumberError('Current value must be a number');
        }
        if (!this.currentTransaction() && !this.db.isJSON) {
          if (this.pendingWrites.has(key)) {
            await this.flush();
          }

          const next = await this.db.addNumber(key, -amount);
          if (this.cache) {
            this.cache.set(key, next, this.cacheLifetime(await this.db.expiryOf(key)));
          }
          this.notify('subtract', key, next, current);
          return next;
        }

        const newValue = (current === undefined ? 0 : current) - amount;
        await this.writeValue(key, newValue, false, await this.db.expiryOf(key));
        this.notify('subtract', key, newValue, current);
        return newValue;
      });
    } finally {
      this.stats.totalWriteTime += now() - startedAt;
    }
  }

  /**
   * Check if key exists
   * @param {string} key Key to check
   * @returns {Promise<boolean>} True if key exists
   */
  async has(key) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }
    validateKey(key);

    const queued = this.pendingWrites.get(key);
    if (queued) {
      if (queued.operation === 'delete') {
        return false;
      }
      return !(queued.expires && queued.expires <= Date.now());
    }

    if (this.currentTransaction()) {
      return (await this.currentTransaction().proxy.get(key)) !== undefined;
    }

    return operations.has(this.db, key, this.cache);
  }

  /**
   * Find keys matching pattern
   * @param {RegExp} pattern Pattern to match
   * @returns {Promise<string[]>} Matching keys
   */
  async findKeys(pattern) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }
    await this.flush();
    return operations.findKeys(this.db, pattern);
  }

  /**
   * Find keys starting with prefix
   * @param {string} prefix Prefix to match
   * @returns {Promise<string[]>} Matching keys
   */
  async startsWith(prefix) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }
    await this.flush();
    return operations.startsWith(this.db, prefix);
  }

  /**
   * Stream all entries (for large datasets)
   * @returns {AsyncGenerator<{key: string, value: any}>} Entry generator
   */
  async *stream() {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }
    await this.flush();
    for await (const entry of operations.streamAll(this.db)) {
      yield entry;
    }
  }

  async transaction(callback) {
    this.assertUsable();

    if (typeof callback !== 'function') {
      throw new TypeError('Callback must be a function');
    }

    if (this.db.isJSON) {
      throw new TransactionError('Transactions are only supported with SQLite backend');
    }

    // A transaction started from inside another one joins it instead of opening
    // a second BEGIN, which SQLite rejects and which used to leave the outer
    // transaction unusable.
    const active = this.currentTransaction();

    if (active) {
      return callback(active.proxy);
    }

    // Only one transaction can be open on the connection at a time, so a second
    // caller waits instead of racing into a second BEGIN.
    const run = () => this.runTransaction(callback);
    this.transactionQueue += 1;
    const current = this.transactionLock.then(run, run);
    this.transactionLock = current.then(() => {}, () => {});
    this.transactionLock.then(
      () => {
        this.transactionQueue -= 1;
      },
      () => {
        this.transactionQueue -= 1;
      }
    );
    return current;
  }

  async runTransaction(callback) {
    if (this.writeBatch) {
      await this.writeBatch.flush();
    }

    await this.db.connect();
    const sqlDb = this.db.db;

    if (!sqlDb) {
      throw new TransactionError('Database connection not available');
    }

    const modifiedKeys = new Map();
    const cacheBackup = new Map();

    let stmtCache;
    try {
      stmtCache = this.createStatementCache();
      sqlDb.prepare('BEGIN IMMEDIATE').run();
      this.db.inTransaction = true;
    } catch (error) {
      if (error && (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')) {
        throw new TimeoutError(`Transaction timed out waiting for the database lock: ${this.redactError(error.message)}`, { cause: error });
      }
      throw new TransactionError(this.redactError(error.message), { cause: error });
    }

    const context = {
      proxy: null,
      events: [],
      suppressRecord: false,
      allKeys: () => stmtCache.keys.all().map(row => row.key)
    };
    context.proxy = this.createTransactionProxy(stmtCache, modifiedKeys, cacheBackup, context);

    this.activeTransaction = context;
    let began = true;

    try {
      const result = await this.transactionContext.run(context, () => Promise.resolve(callback(context.proxy)));

      sqlDb.prepare('COMMIT').run();
      began = false;
      this.activeTransaction = null;
      this.db.inTransaction = false;

      this.applyCacheUpdates(modifiedKeys);
      context.events.forEach(({ event, key, value, oldValue }) => {
        this.db.recordChange(key, event);
        this.watcherManager.notify(event, key, value, oldValue);
      });

      return result;
    } catch (error) {
      this.activeTransaction = null;
      this.db.inTransaction = false;

      if (began) {
        try {
          sqlDb.prepare('ROLLBACK').run();
        } catch (rollbackError) {
          // The original failure is the one worth reporting; a rollback that
          // cannot run must not replace it.
          const { defaultLogger } = require('./utils/logger');
          defaultLogger.error('Transaction rollback failed:', this.redactError(rollbackError.message));
        }
      }

      this.restoreCacheBackup(cacheBackup);

      if (error instanceof TransactionError || error instanceof TimeoutError) {
        throw error;
      }
      if (error && (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')) {
        throw new TimeoutError(`Transaction timed out waiting for the database lock: ${this.redactError(error.message)}`, { cause: error });
      }
      throw new TransactionError(this.redactError(error && error.message ? error.message : String(error)), { cause: error });
    }
  }

  /**
   * Strip filesystem paths out of an error message before it is rethrown.
   * @private
   */
  redactError(message) {
    return redactPaths(message, [this.db.filePath]);
  }

  createStatementCache() {
    return {
      select: this.db.prepare(this.db.hasExpiry ? 'SELECT value, expires FROM data WHERE key = ?' : 'SELECT value FROM data WHERE key = ?'),
      insert: this.db.prepare(this.db.hasExpiry
        ? 'INSERT OR REPLACE INTO data (key, value, expires) VALUES (?, ?, ?)'
        : 'INSERT OR REPLACE INTO data (key, value) VALUES (?, ?)'),
      delete: this.db.prepare('DELETE FROM data WHERE key = ?'),
      keys: this.db.prepare('SELECT key FROM data')
    };
  }

  createTransactionProxy(stmtCache, modifiedKeys, cacheBackup, context) {
    const rememberCache = (key) => {
      if (this.cache && !cacheBackup.has(key)) {
        const oldValue = this.cache.get(key);
        cacheBackup.set(key, { exists: oldValue !== undefined, value: oldValue });
      }
    };

    return {
      get: async (key) => {
        validateKey(key);
        const row = stmtCache.select.get(key);
        if (!row) return undefined;
        if (typeof row.expires === 'number' && row.expires <= Date.now()) {
          return undefined;
        }
        return Serializer.deserialize(row.value);
      },
      set: (key, value, options) => {
        validateKey(key);
        validateValue(value);

        const expires = options && options.expires !== undefined ? options.expires : this.resolveExpiry(options);

        rememberCache(key);

        if (this.db.hasExpiry) {
          stmtCache.insert.run(key, Serializer.serialize(value), expires);
        } else {
          stmtCache.insert.run(key, Serializer.serialize(value));
        }
        modifiedKeys.set(key, { operation: 'set', value, expires });

        if (context && !context.suppressRecord) {
          context.events.push({ event: 'set', key, value, oldValue: undefined });
        }
      },
      delete: (key) => {
        validateKey(key);

        rememberCache(key);

        stmtCache.delete.run(key);
        modifiedKeys.set(key, { operation: 'delete' });

        if (context && !context.suppressRecord) {
          context.events.push({ event: 'delete', key, value: undefined, oldValue: undefined });
        }
      }
    };
  }

  applyCacheUpdates(modifiedKeys) {
    if (!this.cache) return;

    for (const [key, data] of modifiedKeys) {
      if (data.operation === 'set') {
        this.cache.set(key, data.value, this.cacheLifetime(data.expires));
      } else if (data.operation === 'delete') {
        this.cache.delete(key);
      }
    }
  }

  restoreCacheBackup(cacheBackup) {
    if (!this.cache) return;

    for (const [key, backup] of cacheBackup) {
      if (backup.exists) {
        this.cache.set(key, backup.value);
      } else {
        this.cache.delete(key);
      }
    }
  }

  /**
   * Watch key pattern for changes
   * @param {string|RegExp} pattern Key pattern to watch
   * @param {Function} callback Callback function
   * @returns {number} Watcher ID
   */
  watch(pattern, callback) {
    this.assertUsable();
    const id = this.watcherManager.watch(pattern, callback);
    this.startExternalWatch().catch(() => {});
    return id;
  }

  /**
   * Remove watcher
   * @param {number} id Watcher ID
   * @returns {boolean} True if watcher was removed
   */
  unwatch(id) {
    this.assertUsable();
    const removed = this.watcherManager.unwatch(id);

    if (!this.watcherManager.hasWatchers()) {
      this.stopExternalWatch();
    }

    return removed;
  }

  /**
   * Listen to database events
   * @param {string} event Event name (set, delete, push, pull, add, subtract, clear)
   * @param {Function} callback Event callback
   */
  on(event, callback) {
    this.assertUsable();
    this.watcherManager.on(event, callback);
    this.startExternalWatch().catch(() => {});
  }

  /**
   * Remove event listener
   * @param {string} event Event name
   * @param {Function} callback Event callback
   */
  off(event, callback) {
    this.assertUsable();
    this.watcherManager.off(event, callback);

    if (!this.watcherManager.hasWatchers()) {
      this.stopExternalWatch();
    }
  }

  /**
   * Create backup of database
   * @param {string} backupPath Path to backup file
   * @returns {Promise<Object>} Backup metadata
   */
  async backup(backupPath) {
    this.assertUsable();

    const create = async () => {
      if (this.writeBatch) {
        await this.writeBatch.flush();
      }
      return this.backupManager.createBackup(backupPath);
    };

    if (this.currentTransaction()) {
      return create();
    }

    return this.runExclusive(create);
  }

  /**
   * Restore database from backup
   * @param {string} backupPath Path to backup file
   * @param {Object} [options] Restore options
   * @param {boolean} [options.merge=false] Merge with existing data
   * @returns {Promise<Object>} Restore metadata
   */
  async restore(backupPath, options) {
    this.assertUsable();

    if (this.currentTransaction()) {
      throw new TransactionError('restore() cannot run inside a transaction');
    }

    const restore = this.performRestore(backupPath, options);
    this.restoreInFlight = restore;

    try {
      return await restore;
    } finally {
      if (this.restoreInFlight === restore) {
        this.restoreInFlight = null;
      }
    }
  }

  /**
   * Take the exclusive slot a transaction takes, so nothing else can run on the
   * connection while the restore owns it, then write the backup.
   * @private
   */
  async performRestore(backupPath, options) {
    const run = async () => {
      if (this.writeBatch) {
        await this.writeBatch.flush();
      }

      const previous = this.db.inTransaction;
      this.db.inTransaction = true;

      try {
        return await this.runRestore(backupPath, options);
      } catch (error) {
        if (this.cache) {
          this.cache.clear();
        }
        throw error;
      } finally {
        this.db.inTransaction = previous;
      }
    };

    return this.runExclusive(run);
  }

  /**
   * Run work that needs the connection to itself, in the queue transactions use.
   * @private
   */
  runExclusive(run) {
    this.transactionQueue += 1;
    const current = this.transactionLock.then(run, run);
    this.transactionLock = current.then(() => {}, () => {});
    this.transactionLock.then(
      () => {
        this.transactionQueue -= 1;
      },
      () => {
        this.transactionQueue -= 1;
      }
    );

    return current;
  }

  /**
   * Complete one restore and report it to watchers.
   * @private
   */
  async runRestore(backupPath, options) {
    try {
      return await this.completeRestore(backupPath, options);
    } finally {
      this.backupManager.releaseRestoreKeys();
    }
  }

  /**
   * Write the backup and report it to watchers.
   * @private
   */
  async completeRestore(backupPath, options) {
    const merge = Boolean(options && options.merge);
    const result = await this.backupManager.restore(backupPath, options);

    if (this.cache) {
      this.cache.clear();
    }

    if (merge) {
      // A merge wrote only the keys the backup held, and the backup is the only
      // record of which ones those were. The data is committed by now, so a
      // failure to read the file back must not report the restore as failed.
      for await (const entry of this.backupManager.restoredKeys()) {
        this.notify('set', entry.key, entry.value, undefined, { unlimited: true });
      }

      return result;
    }

    this.notify('clear', '*');

    for await (const entry of this.db.streamEntries(undefined, true)) {
      this.notify('set', entry.key, entry.value, undefined, { unlimited: true });
    }

    return result;
  }

  /**
   * Walk the restored rows in key order, a page at a time, so a large restore
   * never holds the whole database in memory.
   * @private
   */
  /**
   * List available backups
   * @param {string} backupDir Directory containing backups
   * @returns {Promise<Array>} List of backup metadata
   */
  async listBackups(backupDir) {
    this.assertUsable();
    return this.backupManager.listBackups(backupDir);
  }

  /**
   * Warm cache with keys
   * @param {Array<string>|string} patterns Key patterns to warm
   */
  async warmCache(patterns) {
    this.assertUsable();
    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }
    if (!this.cache) return;

    if (patterns !== null && patterns !== undefined &&
        typeof patterns !== 'string' && !Array.isArray(patterns) && !(patterns instanceof RegExp)) {
      throw new TypeError('Patterns must be a string, a RegExp, an array of those, or null/undefined');
    }

    if (Array.isArray(patterns)) {
      for (const pattern of patterns) {
        if (typeof pattern !== 'string' && !(pattern instanceof RegExp)) {
          throw new TypeError('Each pattern must be a string or RegExp');
        }
      }
    }

    if (this.writeBatch) {
      await this.writeBatch.flush();
    }

    await this.db.connect();
    const allData = !this.db.isJSON && this.db.db && !this.currentTransaction()
      ? await this.readDataWithTransaction()
      : await this.db.readData();

    const entries = Object.entries(allData);
    const expiries = await this.db.readExpiries();
    const lifetimeOf = (key) => this.cacheLifetime(expiries.get(key));

    if (!patterns) {
      const toCache = entries.slice(0, this.options.cacheSize);
      toCache.forEach(([key, value]) => {
        this.cache.set(key, value, lifetimeOf(key));
      });
      return;
    }

    const matchers = this.createPatternMatchers(patterns);

    for (const [key, value] of entries) {
      if (this.matchesAnyPattern(key, matchers)) {
        this.cache.set(key, value, lifetimeOf(key));
      }
    }
  }

  async readDataWithTransaction() {
    const sqlDb = this.db.db;
    sqlDb.prepare('BEGIN DEFERRED').run();
    try {
      const select = this.db.hasExpiry ? 'SELECT key, value, expires FROM data' : 'SELECT key, value FROM data';
      const rows = sqlDb.prepare(select).all();
      const data = Object.create(null);
      const { ReadError } = require('./utils/errors');
      rows.forEach(row => {
        if (typeof row.expires === 'number' && row.expires <= Date.now()) {
          return;
        }
        try {
          data[row.key] = Serializer.deserialize(row.value);
        } catch (error) {
          throw new ReadError(`Stored value for key "${row.key}" could not be read: ${error.message}`, { cause: error });
        }
      });
      sqlDb.prepare('COMMIT').run();
      return data;
    } catch (error) {
      try {
        sqlDb.prepare('ROLLBACK').run();
      } catch (rollbackError) {
        // Nothing left to roll back; the read error is the useful one.
      }
      throw error;
    }
  }

  createPatternMatchers(patterns) {
    const patternsArray = Array.isArray(patterns) ? patterns : [patterns];
    return patternsArray.map(p => this.createSinglePatternMatcher(p));
  }

  createSinglePatternMatcher(pattern) {
    if (typeof pattern === 'string' && pattern.includes('*')) {
      const regexPattern = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      return new RegExp(`^${regexPattern}$`);
    }
    if (pattern instanceof RegExp && (pattern.global || pattern.sticky)) {
      return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
    }
    return pattern;
  }

  matchesAnyPattern(key, matchers) {
    for (const matcher of matchers) {
      if (this.matchesSinglePattern(key, matcher)) {
        return true;
      }
    }
    return false;
  }

  matchesSinglePattern(key, matcher) {
    if (typeof matcher === 'string') {
      return key === matcher || key.startsWith(matcher);
    }
    if (matcher instanceof RegExp) {
      return matcher.test(key);
    }
    return false;
  }

  /**
   * Create query builder
   * @returns {QueryBuilder} Query builder instance
   */
  query() {
    this.assertUsable();
    return new QueryBuilder(this);
  }

  /**
   * Run a statement the caller wrote against the same connection.
   * @param {string} query SQL text
   * @param {Array} [params] Bound parameters
   * @returns {Promise<Object>} `{ rows }` for a statement that returns rows, or `{ changes, lastInsertRowid }`
   */
  async sql(query, params = []) {
    this.assertUsable();

    if (typeof query !== 'string' || !query.trim()) {
      throw new InvalidValue('Query must be a non-empty string');
    }

    if (!Array.isArray(params)) {
      throw new InvalidValue('Parameters must be an array');
    }

    if (this.db.isJSON) {
      throw new InvalidValue('sql() is only supported with the SQLite backend');
    }

    const wait = this.transactionWait();
    if (wait) {
      await wait;
    }

    const { result, write } = await this.db.rawSql(query, params);

    if (write && this.cache) {
      this.cache.clear();
    }

    return result;
  }

  /**
   * Flush pending batch operations
   * @returns {Promise<void>}
   */
  async flush() {
    this.assertUsable();
    if (this.writeBatch) {
      await this.writeBatch.flush();
    }
  }

  /**
   * Get database statistics
   * @returns {Object} Database stats
   */
  getStats() {
    this.assertUsable();
    const uptime = Date.now() - this.stats.startTime;
    const avgReadTime = this.stats.reads > 0 ? (this.stats.totalReadTime / this.stats.reads).toFixed(2) : 0;
    const avgWriteTime = this.stats.writes > 0 ? (this.stats.totalWriteTime / this.stats.writes).toFixed(2) : 0;
    const avgDeleteTime = this.stats.deletes > 0 ? (this.stats.totalDeleteTime / this.stats.deletes).toFixed(2) : 0;

    return {
      reads: this.stats.reads,
      writes: this.stats.writes,
      deletes: this.stats.deletes,
      errors: this.stats.errors,
      uptime: Math.floor(uptime / 1000) + 's',
      cache: this.cache ? this.cache.getStats() : null,
      batchQueue: this.writeBatch ? this.writeBatch.size() : 0,
      watchers: this.watcherManager.getWatcherCount(),
      performance: {
        avgReadTimeMs: parseFloat(avgReadTime),
        avgWriteTimeMs: parseFloat(avgWriteTime),
        avgDeleteTimeMs: parseFloat(avgDeleteTime),
        totalReadTimeMs: parseFloat(this.stats.totalReadTime.toFixed(3)),
        totalWriteTimeMs: parseFloat(this.stats.totalWriteTime.toFixed(3)),
        totalDeleteTimeMs: parseFloat(this.stats.totalDeleteTime.toFixed(3))
      },
      throughput: {
        bytesRead: this.stats.bytesRead,
        bytesWritten: this.stats.bytesWritten,
        readsPerSecond: uptime > 0 ? ((this.stats.reads / uptime) * 1000).toFixed(2) : 0,
        writesPerSecond: uptime > 0 ? ((this.stats.writes / uptime) * 1000).toFixed(2) : 0
      }
    };
  }

  /**
   * Reset statistics
   */
  resetStats() {
    this.assertUsable();
    this.stats = {
      reads: 0,
      writes: 0,
      deletes: 0,
      startTime: Date.now(),
      errors: 0,
      totalReadTime: 0,
      totalWriteTime: 0,
      totalDeleteTime: 0,
      bytesRead: 0,
      bytesWritten: 0
    };
    if (this.cache) {
      this.cache.resetStats();
    }
  }

  /**
   * Clear cache
   */
  clearCache() {
    this.assertUsable();
    if (this.cache) {
      this.cache.clear();
    }
  }

  /**
   * Destroy database connection
   * @param {Object} [options] Destroy options
   * @param {boolean} [options.flush=true] Flush pending operations before destroy
   */
  async destroy(options = {}) {
    if (this.destroyed) {
      return;
    }

    if (this.currentTransaction()) {
      throw new TransactionError('destroy() cannot run inside a transaction');
    }

    if (this.restoreInFlight) {
      try {
        await this.restoreInFlight;
      } catch (error) {
        // The restore's own caller reports its failure.
      }
    }

    this.destroyed = true;

    const shouldFlush = !options || options.flush !== false;
    let flushError = null;

    try {
      if (this.transactionQueue > 0 || this.activeTransaction) {
        try {
          await this.transactionLock;
        } catch (error) {
          // The transaction's own caller reports its failure.
        }
      }

      if (this.writeBatch) {
        if (shouldFlush) {
          try {
            await this.writeBatch.flush();
          } catch (error) {
            flushError = error;
          }
        }
        // Anything still queued is rejected rather than left pending forever.
        this.writeBatch.close(new Error('Database was destroyed before the operation was written'));
      }

      this.pendingWrites.clear();

      if (this.cache) {
        this.cache.destroy();
      }

      this.stopExternalWatch();
      this.watcherManager.clearWatchers();
      await this.db.destroy();
    } finally {
      this.activeTransaction = null;
    }

    if (flushError) {
      throw flushError;
    }
  }
}

module.exports = QuantumDB;
