const {
  InvalidValue,
  ReadError,
  WriteError,
  NotArrayError,
  InvalidNumberError,
  TimeoutError
} = require('../utils/errors');

const { validateKey, validatePrefix, validateValue } = require('../utils/helpers');

/**
 * Build a RegExp that is safe to test repeatedly. A global or sticky pattern
 * keeps its lastIndex between calls, which makes every other match fail.
 * @param {RegExp} pattern Pattern to normalize
 * @returns {RegExp} Pattern without state
 */
function statelessPattern(pattern) {
  if (!pattern.global && !pattern.sticky) {
    return pattern;
  }
  return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
}

/**
 * Get value by key with cache support
 * @param {DatabaseConnection} db Database instance
 * @param {string} key Key to retrieve
 * @param {CacheManager} cache Cache instance
 * @returns {Promise<any>} Retrieved value
 */
async function get(db, key, cache = null, lifetime = null) {
  validateKey(key);

  if (cache && cache.has(key)) {
    return cache.get(key);
  }

  try {
    const row = await db.getValue(key);
    const value = row.value;

    if (cache && value !== undefined) {
      cache.set(key, value, lifetime ? lifetime(row.expires) : (row.expires ? Math.max(1, row.expires - Date.now()) : undefined));
    }

    return value;
  } catch (error) {
    if (error instanceof ReadError || error instanceof TimeoutError) throw error;
    throw new ReadError(error.message, { cause: error });
  }
}

/**
 * Set value by key with cache support
 * @param {DatabaseConnection} db Database instance
 * @param {string} key Key to set
 * @param {any} value Value to store
 * @param {CacheManager} cache Cache instance
 */
async function set(db, key, value, cache = null, expires = null) {
  // Callers validate before they reach this point (QuantumDB.set validates
  // before a write is queued, and the helpers validate their own arguments).
  try {
    await db.setValue(key, value, expires === null ? undefined : expires);
    if (cache) {
      cache.set(key, value, expires ? Math.max(1, expires - Date.now()) : undefined);
    }
  } catch (error) {
    if (error instanceof WriteError || error instanceof TimeoutError) throw error;
    throw new WriteError(error.message, { cause: error });
  }
}

/**
 * Push value to array
 * @param {DatabaseConnection} db Database instance
 * @param {string} key Array key
 * @param {any} value Value to push
 * @param {CacheManager} cache Cache instance
 */
async function push(db, key, value, cache = null) {
  validateKey(key);
  validateValue(value);

  try {
    const current = await get(db, key, cache);
    if (current !== undefined && !Array.isArray(current)) {
      throw new NotArrayError();
    }
    const array = current === undefined ? [] : [...current];
    array.push(value);
    await set(db, key, array, cache);
  } catch (error) {
    if (error instanceof NotArrayError || error instanceof InvalidValue) throw error;
    throw new WriteError(error.message, { cause: error });
  }
}

/**
 * Remove value from array
 * @param {DatabaseConnection} db Database instance
 * @param {string} key Array key
 * @param {any} value Value to remove
 * @param {CacheManager} cache Cache instance
 */
async function pull(db, key, value, cache = null) {
  validateKey(key);
  validateValue(value);

  try {
    const array = await get(db, key, cache);
    if (array === undefined) return;
    if (!Array.isArray(array)) throw new NotArrayError();
    const filtered = array.filter(item => item !== value);
    await set(db, key, filtered, cache);
  } catch (error) {
    if (error instanceof NotArrayError || error instanceof InvalidValue) throw error;
    throw new WriteError(error.message, { cause: error });
  }
}

/**
 * Delete key from database
 * @param {DatabaseConnection} db Database instance
 * @param {string} key Key to delete
 * @param {CacheManager} cache Cache instance
 */
async function deleteKey(db, key, cache = null) {
  validateKey(key);

  try {
    await db.deleteValue(key);
    if (cache) {
      cache.delete(key);
    }
  } catch (error) {
    if (error instanceof WriteError || error instanceof TimeoutError) throw error;
    throw new WriteError(error.message, { cause: error });
  }
}

/**
 * Delete multiple keys
 * @param {DatabaseConnection} db Database instance
 * @param {string[]} keys Keys to delete
 * @param {CacheManager} cache Cache instance
 */
async function bulkDelete(db, keys, cache = null) {
  if (!Array.isArray(keys)) throw new InvalidValue('Keys must be an array');
  keys.forEach(key => validateKey(key));

  try {
    await db.batchDelete(keys);
    if (cache) {
      keys.forEach(key => cache.delete(key));
    }
  } catch (error) {
    if (error instanceof WriteError || error instanceof TimeoutError) throw error;
    throw new WriteError(error.message, { cause: error });
  }
}

/**
 * Set multiple key-value pairs
 * @param {DatabaseConnection} db Database instance
 * @param {Array<{key: string, value: any}>} entries Entries to set
 * @param {CacheManager} cache Cache instance
 */
async function bulkSet(db, entries, cache = null) {
  if (!Array.isArray(entries)) throw new InvalidValue('Entries must be an array');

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

  try {
    await db.batchSet(entries);
    if (cache) {
      entries.forEach(({ key, value }) => cache.set(key, value));
    }
  } catch (error) {
    if (error instanceof WriteError || error instanceof TimeoutError) throw error;
    throw new WriteError(error.message, { cause: error });
  }
}

/**
 * Get all key-value pairs
 * @param {DatabaseConnection} db Database instance
 * @returns {Promise<Array<{key: string, value: any}>>} All entries
 */
async function getAll(db) {
  try {
    const data = await db.readData();
    return Object.entries(data).map(([key, value]) => ({ key, value }));
  } catch (error) {
    if (error instanceof ReadError || error instanceof TimeoutError) throw error;
    throw new ReadError(error.message, { cause: error });
  }
}

/**
 * Clear all data
 * @param {DatabaseConnection} db Database instance
 * @param {CacheManager} cache Cache instance
 */
async function clearAll(db, cache = null) {
  try {
    await db.writeData(Object.create(null));
    if (cache) {
      cache.clear();
    }
  } catch (error) {
    if (error instanceof WriteError || error instanceof TimeoutError) throw error;
    throw new WriteError(error.message, { cause: error });
  }
}

/**
 * Increment numeric value
 * @param {DatabaseConnection} db Database instance
 * @param {string} key Key of numeric value
 * @param {number} [amount=1] Amount to increment
 * @param {CacheManager} cache Cache instance
 */
async function add(db, key, amount = 1, cache = null) {
  validateKey(key);
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new InvalidNumberError('Amount must be a finite number');
  }

  try {
    const current = await get(db, key, cache);
    if (current !== undefined && typeof current !== 'number') {
      throw new InvalidNumberError('Current value must be a number');
    }
    const newValue = (current === undefined ? 0 : current) + amount;
    await set(db, key, newValue, cache);
    return newValue;
  } catch (error) {
    if (error instanceof InvalidNumberError || error instanceof InvalidValue) throw error;
    throw new WriteError(error.message, { cause: error });
  }
}

/**
 * Decrement numeric value
 * @param {DatabaseConnection} db Database instance
 * @param {string} key Key of numeric value
 * @param {number} [amount=1] Amount to decrement
 * @param {CacheManager} cache Cache instance
 */
async function subtract(db, key, amount = 1, cache = null) {
  validateKey(key);
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new InvalidNumberError('Amount must be a finite number');
  }

  try {
    const current = await get(db, key, cache);
    if (current !== undefined && typeof current !== 'number') {
      throw new InvalidNumberError('Current value must be a number');
    }
    const newValue = (current === undefined ? 0 : current) - amount;
    await set(db, key, newValue, cache);
    return newValue;
  } catch (error) {
    if (error instanceof InvalidNumberError || error instanceof InvalidValue) throw error;
    throw new WriteError(error.message, { cause: error });
  }
}

/**
 * Check if key exists
 * @param {DatabaseConnection} db Database instance
 * @param {string} key Key to check
 * @param {CacheManager} cache Cache instance
 * @returns {Promise<boolean>} True if key exists
 */
async function has(db, key, cache = null) {
  validateKey(key);

  if (cache && cache.has(key)) {
    return true;
  }

  try {
    const row = await db.getValue(key);
    return row.value !== undefined;
  } catch (error) {
    if (error instanceof ReadError || error instanceof TimeoutError) throw error;
    throw new ReadError(error.message, { cause: error });
  }
}

/**
 * Find keys matching pattern
 * @param {DatabaseConnection} db Database instance
 * @param {RegExp} pattern Pattern to match
 * @returns {Promise<string[]>} Matching keys
 */
async function findKeys(db, pattern) {
  if (!(pattern instanceof RegExp)) throw new InvalidValue('Pattern must be a RegExp');
  const matcher = statelessPattern(pattern);

  try {
    const keys = [];
    for await (const { key } of db.streamEntries()) {
      if (matcher.test(key)) {
        keys.push(key);
      }
    }
    return keys;
  } catch (error) {
    if (error instanceof ReadError || error instanceof TimeoutError) throw error;
    throw new ReadError(error.message, { cause: error });
  }
}

/**
 * Find keys starting with prefix
 * @param {DatabaseConnection} db Database instance
 * @param {string} prefix Prefix to match
 * @returns {Promise<string[]>} Matching keys
 */
async function startsWith(db, prefix) {
  validatePrefix(prefix);

  try {
    const keys = [];
    for await (const { key } of db.streamEntries()) {
      if (key.startsWith(prefix)) {
        keys.push(key);
      }
    }
    return keys;
  } catch (error) {
    if (error instanceof ReadError || error instanceof TimeoutError) throw error;
    throw new ReadError(error.message, { cause: error });
  }
}

/**
 * Stream all entries
 * @param {DatabaseConnection} db Database instance
 * @returns {AsyncGenerator} Entry generator
 */
async function* streamAll(db) {
  try {
    for await (const entry of db.streamEntries()) {
      yield entry;
    }
  } catch (error) {
    if (error instanceof ReadError || error instanceof TimeoutError) throw error;
    throw new ReadError(error.message, { cause: error });
  }
}

module.exports = {
  get,
  set,
  push,
  pull,
  deleteKey,
  bulkDelete,
  bulkSet,
  getAll,
  clearAll,
  add,
  subtract,
  has,
  findKeys,
  startsWith,
  streamAll
};
