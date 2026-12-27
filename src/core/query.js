const { validatePrefix } = require('../utils/helpers');

const validOperators = Object.freeze(new Set(['=', '==', '!=', '>', '>=', '<', '<=', 'contains', 'startsWith', 'endsWith', 'in', 'notIn']));
const limitedSortThreshold = 1000;
const reservedPathSegments = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));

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

class QueryBuilder {
  constructor(db) {
    this.db = db;
    this.filters = [];
    this.prefixFilter = null;
    this.regexFilter = null;
    this.limitValue = null;
    this.offsetValue = 0;
    this.sortField = null;
    this.sortOrder = 'asc';
    this.selectFields = null;
    this.preserveInsertionOrder = true;
  }

  /**
   * Filter by key prefix
   * @param {string} prefix Key prefix
   * @returns {QueryBuilder} this instance for chaining
   * @example
   * db.query().prefix('user:').get()
   */
  prefix(prefix) {
    if (typeof prefix !== 'string') {
      throw new TypeError('Prefix must be a string');
    }
    validatePrefix(prefix);
    this.prefixFilter = prefix;
    return this;
  }

  /**
   * Filter by key regex
   * @param {RegExp} pattern Regex pattern
   * @returns {QueryBuilder} this instance for chaining
   * @example
   * db.query().keyMatches(/^user:\d+$/).get()
   */
  keyMatches(pattern) {
    if (!(pattern instanceof RegExp)) {
      throw new TypeError('Pattern must be a RegExp');
    }
    this.regexFilter = statelessPattern(pattern);
    return this;
  }

  /**
   * Add where condition
   * @param {string} field Field name
   * @param {string} operator Operator (=, !=, >, <, >=, <=, contains, in)
   * @param {any} value Value to compare
   * @returns {QueryBuilder} this
   */
  where(field, operator, value) {
    if (typeof field !== 'string' || !field) {
      throw new TypeError('Field must be a non-empty string');
    }
    if (!validOperators.has(operator)) {
      throw new Error(`Invalid operator: ${operator}. Valid operators are: ${Array.from(validOperators).join(', ')}`);
    }
    if (value === undefined) {
      throw new TypeError('Value cannot be undefined');
    }
    if ((operator === 'in' || operator === 'notIn') && !Array.isArray(value)) {
      throw new TypeError(`Operator "${operator}" requires an array value`);
    }
    this.filters.push({ field, operator, value });
    return this;
  }

  /**
   * Add multiple where conditions
   * @param {Array<{field: string, operator: string, value: any}>} conditions Conditions
   * @returns {QueryBuilder} this
   */
  whereMultiple(conditions) {
    if (!Array.isArray(conditions)) {
      throw new TypeError('Conditions must be an array');
    }
    conditions.forEach((condition, index) => {
      if (!condition || typeof condition !== 'object') {
        throw new TypeError(`Condition at index ${index} must be an object`);
      }
      if (!condition.field || typeof condition.field !== 'string') {
        throw new TypeError(`Condition at index ${index} must have a valid field`);
      }
      if (!condition.operator || !validOperators.has(condition.operator)) {
        throw new Error(`Condition at index ${index} has invalid operator`);
      }
      if (condition.value === undefined) {
        throw new TypeError(`Condition at index ${index} must have a value`);
      }
      if ((condition.operator === 'in' || condition.operator === 'notIn') && !Array.isArray(condition.value)) {
        throw new TypeError(`Condition at index ${index} must have an array value`);
      }
    });
    this.filters.push(...conditions);
    return this;
  }

  /**
   * Select specific fields
   * @param {string[]} fields Fields to select
   * @returns {QueryBuilder} this
   */
  select(fields) {
    this.selectFields = Array.isArray(fields) ? fields : [fields];
    return this;
  }

  /**
   * Limit results
   * @param {number} n Limit
   * @returns {QueryBuilder} this
   */
  limit(n) {
    if (!Number.isInteger(n) || n < 1) {
      throw new TypeError('Limit must be a positive integer');
    }
    this.limitValue = n;
    return this;
  }

  /**
   * Offset results
   * @param {number} n Offset
   * @returns {QueryBuilder} this
   */
  offset(n) {
    if (!Number.isInteger(n) || n < 0) {
      throw new TypeError('Offset must be a non-negative integer');
    }
    this.offsetValue = n;
    return this;
  }

  /**
   * Sort results
   * @param {string} field Field to sort by
   * @param {string} order Order (asc or desc)
   * @returns {QueryBuilder} this
   */
  sort(field, order = 'asc') {
    if (typeof field !== 'string' || !field) {
      throw new TypeError('Sort field must be a non-empty string');
    }
    if (typeof order !== 'string') {
      throw new TypeError('Sort order must be either "asc" or "desc"');
    }
    const normalizedOrder = order.toLowerCase();
    if (normalizedOrder !== 'asc' && normalizedOrder !== 'desc') {
      throw new Error('Sort order must be either "asc" or "desc"');
    }
    this.sortField = field;
    this.sortOrder = normalizedOrder;
    return this;
  }

  /**
   * Check if value matches filter
   * @private
   */
  matchesFilter(data, filter) {
    const fieldValue = this.getNestedValue(data, filter.field);

    switch (filter.operator) {
      case '=':
      case '==':
        return fieldValue === filter.value;

      case '!=':
        return fieldValue !== filter.value;

      case '>':
        return fieldValue > filter.value;

      case '>=':
        return fieldValue >= filter.value;

      case '<':
        return fieldValue < filter.value;

      case '<=':
        return fieldValue <= filter.value;

      case 'contains':
        return fieldValue !== undefined && fieldValue !== null && String(fieldValue).includes(String(filter.value));

      case 'startsWith':
        return fieldValue !== undefined && fieldValue !== null && String(fieldValue).startsWith(String(filter.value));

      case 'endsWith':
        return fieldValue !== undefined && fieldValue !== null && String(fieldValue).endsWith(String(filter.value));

      case 'in':
        return Array.isArray(filter.value) && filter.value.includes(fieldValue);

      case 'notIn':
        return Array.isArray(filter.value) && !filter.value.includes(fieldValue);

      default:
        return false;
    }
  }

  /**
   * Get nested value from object.
   *
   * Property names that would walk up the prototype chain are ignored: a field
   * path like "constructor.prototype" must not reach anything outside the
   * stored record.
   * @private
   */
  getNestedValue(obj, path) {
    if (obj === null || obj === undefined) {
      return undefined;
    }

    if (typeof path !== 'string') {
      return undefined;
    }

    if (!path.includes('.')) {
      return reservedPathSegments.has(path) ? undefined : obj[path];
    }

    const parts = path.split('.');
    let current = obj;

    for (const part of parts) {
      if (current === null || current === undefined) {
        return undefined;
      }
      if (reservedPathSegments.has(part)) {
        return undefined;
      }
      current = current[part];
    }

    return current;
  }

  sortComparator(a, b, field, order) {
    const aVal = this.getNestedValue(a, field);
    const bVal = this.getNestedValue(b, field);

    if (aVal === bVal) return 0;
    if (aVal === null || aVal === undefined) return 1;
    if (bVal === null || bVal === undefined) return -1;

    const comparison = aVal < bVal ? -1 : 1;
    return order === 'asc' ? comparison : -comparison;
  }

  /**
   * Safely parse a stored string value.
   *
   * Values coming out of the storage layer are already typed, so this is only
   * used for legacy rows that hold raw JSON text. Re-parsing a real string
   * would turn "123" into a number and change what the caller gets back.
   * @private
   */
  parseValue(value) {
    if (value === null || typeof value !== 'string') {
      return value;
    }

    try {
      return JSON.parse(value);
    } catch (error) {
      return value;
    }
  }

  /**
   * Shape one row into a query result.
   * @private
   */
  toResult(key, data) {
    if (this.isPlainObject(data)) {
      return { key, ...data };
    }
    return { key, value: data };
  }

  isPlainObject(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return false;
    }

    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  /**
   * Apply select() to a result set.
   * @private
   */
  applySelection(results) {
    if (!this.selectFields) {
      return results;
    }

    return results.map(item => {
      const selected = { key: item.key };
      for (const field of this.selectFields) {
        // defineProperty keeps a field literally named "__proto__" from
        // rewriting the prototype of the result object.
        Object.defineProperty(selected, field, {
          value: this.getNestedValue(item, field),
          enumerable: true,
          writable: true,
          configurable: true
        });
      }
      return selected;
    });
  }

  async get() {
    if (typeof this.db.awaitTransaction === 'function') {
      await this.db.awaitTransaction();
    }

    if (this.canUseSQLOptimization()) {
      return this.getSQLOptimized();
    }

    return this.getByStreaming();
  }

  /**
   * The portable path: read every key and filter in JavaScript.
   * Kept separate from get() so a failed SQL attempt can fall back to it
   * without re-entering the SQL branch and looping forever.
   * @private
   */
  async getByStreaming() {
    if (typeof this.db.flush === 'function') {
      await this.db.flush();
    }

    let results = [];
    let processed = 0;
    const useLimitedSort = this.sortField && this.limitValue && this.limitValue < limitedSortThreshold;
    const needsFullScan = this.sortField || this.limitValue === null || (this.limitValue + this.offsetValue) > limitedSortThreshold;

    for await (const { key, value } of this.db.stream()) {
      if (this.prefixFilter && !key.startsWith(this.prefixFilter)) {
        continue;
      }

      if (this.regexFilter && !this.regexFilter.test(key)) {
        continue;
      }

      const data = value;

      let matches = true;
      for (const filter of this.filters) {
        if (!this.matchesFilter(data, filter)) {
          matches = false;
          break;
        }
      }

      if (!matches) continue;

      const result = this.toResult(key, data);

      if (useLimitedSort) {
        results.push(result);
        if (results.length > this.limitValue + this.offsetValue) {
          results.sort((a, b) => this.sortComparator(a, b, this.sortField, this.sortOrder));
          results = results.slice(0, this.limitValue + this.offsetValue);
        }
      } else {
        results.push(result);
        processed++;

        if (!needsFullScan && processed >= this.limitValue + this.offsetValue) {
          break;
        }
      }
    }

    if (this.sortField) {
      results.sort((a, b) => this.sortComparator(a, b, this.sortField, this.sortOrder));
    }

    if (this.offsetValue > 0) {
      results = results.slice(this.offsetValue);
    }

    if (this.limitValue !== null) {
      results = results.slice(0, this.limitValue);
    }

    return this.applySelection(results);
  }

  /**
   * The SQL path can only answer queries it can express exactly: a key prefix,
   * no field filters, and either no sort or a sort by key.
   * @private
   */
  canUseSQLOptimization() {
    try {
      return !this.db.db.isJSON &&
             this.db.db.db &&
             this.db.db.isConnected &&
             this.prefixFilter &&
             !this.regexFilter &&
             this.filters.length === 0 &&
             (!this.sortField || this.sortField === 'key');
    } catch {
      return false;
    }
  }

  async getSQLOptimized() {
    try {
      await this.db.db.connect();
      const sqlDb = this.db.db.db;

      if (!sqlDb) {
        return this.getByStreaming();
      }

      if (typeof this.db.flush === 'function') {
        await this.db.flush();
      }

      // LIKE narrows the scan using the key index, and substr() makes the
      // comparison case sensitive: SQLite's LIKE is not. A prefix is a literal,
      // so its wildcard characters are escaped rather than refused.
      const escapedPrefix = this.prefixFilter.replace(/[\\%_]/g, match => `\\${match}`);
      let query = "SELECT key, value FROM data WHERE key LIKE ? ESCAPE '\\' AND substr(key, 1, ?) = ?";
      const params = [escapedPrefix + '%', this.prefixFilter.length, this.prefixFilter];

      if (this.db.db.hasExpiry) {
        query += ' AND (expires IS NULL OR expires > ?)';
        params.push(Date.now());
      }

      if (this.sortField === 'key') {
        const safeOrder = this.sortOrder === 'desc' ? 'DESC' : 'ASC';
        query += ` ORDER BY key ${safeOrder}`;
      }

      if (this.limitValue !== null) {
        query += ' LIMIT ?';
        params.push(this.limitValue);

        if (this.offsetValue) {
          query += ' OFFSET ?';
          params.push(this.offsetValue);
        }
      } else if (this.offsetValue) {
        // SQLite only accepts OFFSET after a LIMIT; -1 means "no limit".
        query += ' LIMIT -1 OFFSET ?';
        params.push(this.offsetValue);
      }

      const Serializer = require('../utils/serializer');
      const rows = sqlDb.prepare(query).all(...params);

      const results = rows.map(row => this.toResult(row.key, Serializer.deserialize(row.value)));
      return this.applySelection(results);
    } catch (error) {
      const { defaultLogger } = require('../utils/logger');
      defaultLogger.warn(`SQL optimization failed, falling back to streaming: ${error.message}`);
      return this.getByStreaming();
    }
  }

  /**
   * Count matching results
   * @returns {Promise<number>} Count
   */
  async count() {
    if (typeof this.db.awaitTransaction === 'function') {
      await this.db.awaitTransaction();
    }

    if (typeof this.db.flush === 'function') {
      await this.db.flush();
    }

    let count = 0;

    for await (const { key, value } of this.db.stream()) {
      // Key filters
      if (this.prefixFilter && !key.startsWith(this.prefixFilter)) {
        continue;
      }

      if (this.regexFilter && !this.regexFilter.test(key)) {
        continue;
      }

      const data = value;

      // Apply filters
      let matches = true;
      for (const filter of this.filters) {
        if (!this.matchesFilter(data, filter)) {
          matches = false;
          break;
        }
      }

      if (matches) {
        count++;
      }
    }

    return count;
  }

  /**
   * Get first matching result
   * @returns {Promise<Object|null>} First result or null
   */
  async first() {
    const originalLimit = this.limitValue;
    this.limitValue = 1;
    try {
      const results = await this.get();
      return results[0] || null;
    } finally {
      this.limitValue = originalLimit;
    }
  }

  /**
   * Check if any results exist
   * @returns {Promise<boolean>} True if exists
   */
  async exists() {
    return (await this.first()) !== null;
  }

  /**
   * Get all values for a specific field
   * @param {string} field Field name
   * @returns {Promise<Array>} Values
   */
  async pluck(field) {
    const results = await this.get();
    return results.map(item => this.getNestedValue(item, field)).filter(v => v !== undefined);
  }
}

module.exports = QueryBuilder;
