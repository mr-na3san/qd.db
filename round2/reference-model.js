'use strict';

/**
 * A deliberately simple model of what the database promises: a Map with the
 * documented semantics for numbers and arrays, and the documented key and
 * value rules. It knows nothing about SQLite, caching, batching or JSON.
 */
class ReferenceModel {
  constructor() {
    this.map = new Map();
    this.reserved = new Set(['__proto__', 'constructor', 'prototype']);
    this.invalidChars = /["';\\\/\x00-\x1F\x7F]/;
  }

  keyError(key) {
    if (typeof key !== 'string' || !key.trim()) return 'InvalidKey';
    if (key.length > 256) return 'InvalidKey';
    if (this.reserved.has(key)) return 'InvalidKey';
    if (this.invalidChars.test(key)) return 'InvalidKey';
    if (!/^[\x20-\x7e]*$/.test(key) && key.normalize('NFC') !== key) return 'InvalidKey';
    return null;
  }

  valueError(value) {
    if (value === undefined) return 'InvalidValue';
    if (typeof value === 'function' || typeof value === 'symbol') return 'InvalidValue';
    return null;
  }

  get(key) {
    const error = this.keyError(key);
    if (error) return { error };
    return { value: this.map.has(key) ? structuredClone(this.map.get(key)) : undefined };
  }

  set(key, value) {
    const error = this.keyError(key) || this.valueError(value);
    if (error) return { error };
    this.map.set(key, structuredClone(value));
    return { value: undefined };
  }

  delete(key) {
    const error = this.keyError(key);
    if (error) return { error };
    this.map.delete(key);
    return { value: undefined };
  }

  has(key) {
    const error = this.keyError(key);
    if (error) return { error };
    return { value: this.map.has(key) };
  }

  add(key, amount) {
    const error = this.keyError(key);
    if (error) return { error };
    if (typeof amount !== 'number' || !Number.isFinite(amount)) return { error: 'InvalidNumberError' };
    const current = this.map.has(key) ? this.map.get(key) : undefined;
    if (current !== undefined && typeof current !== 'number') return { error: 'InvalidNumberError' };
    const next = (current === undefined ? 0 : current) + amount;
    this.map.set(key, next);
    return { value: next };
  }

  subtract(key, amount) {
    const result = this.add(key, typeof amount === 'number' ? -amount : amount);
    if (result.error) return result;
    return { value: result.value };
  }

  push(key, value) {
    const error = this.keyError(key) || this.valueError(value);
    if (error) return { error };
    const current = this.map.get(key);
    if (current !== undefined && !Array.isArray(current)) return { error: 'NotArrayError' };
    const next = current === undefined ? [] : structuredClone(current);
    next.push(structuredClone(value));
    this.map.set(key, next);
    return { value: undefined };
  }

  pull(key, value) {
    const error = this.keyError(key) || this.valueError(value);
    if (error) return { error };
    const current = this.map.get(key);
    if (!Array.isArray(current)) return { error: 'NotArrayError' };
    this.map.set(key, current.filter(item => JSON.stringify(item) !== JSON.stringify(value)));
    return { value: undefined };
  }

  bulkSet(entries) {
    for (const entry of entries) {
      const error = this.keyError(entry && entry.key) || this.valueError(entry && entry.value);
      if (error) return { error };
    }
    for (const entry of entries) this.map.set(entry.key, structuredClone(entry.value));
    return { value: undefined };
  }

  bulkDelete(keys) {
    for (const key of keys) {
      const error = this.keyError(key);
      if (error) return { error };
    }
    for (const key of keys) this.map.delete(key);
    return { value: undefined };
  }

  clear() {
    this.map.clear();
    return { value: undefined };
  }

  snapshot() {
    return [...this.map.entries()]
      .map(([key, value]) => [key, value])
      .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }
}

module.exports = { ReferenceModel };
