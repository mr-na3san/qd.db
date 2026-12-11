'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { withSQLite } = require('./helpers');
const CacheManager = require('../src/core/cache.js');

describe('cache', () => {
  test('a second read is served from the cache', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('k', { a: 1 });
      await db.get('k');
      const before = db.getStats().cache.hits;
      await db.get('k');
      assert.strictEqual(db.getStats().cache.hits, before + 1);
    });
  });

  test('cache disabled reads the storage layer every time', async () => {
    await withSQLite({ batch: false, cache: false }, async db => {
      await db.set('k', 1);
      await db.get('k');
      assert.strictEqual(db.getStats().cache, null);
    });
  });

  test('TTL expires an entry', async () => {
    const cache = new CacheManager({ maxSize: 10, ttl: 30, maxMemoryMB: 1 });
    try {
      cache.set('k', 'v');
      assert.strictEqual(cache.get('k'), 'v');
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.strictEqual(cache.get('k'), undefined);
      assert.strictEqual(cache.getStats().expirations, 1);
      cache.destroy();
    } finally {
      cache.destroy();
    }
  });

  test('TTL expiry is invisible to the caller of get()', async () => {
    await withSQLite({ batch: false, cacheTTL: 40 }, async db => {
      await db.set('k', 'v');
      assert.strictEqual(await db.get('k'), 'v');
      await new Promise(resolve => setTimeout(resolve, 80));
      // The value is still in the database; only the cache entry expired.
      assert.strictEqual(await db.get('k'), 'v');
    });
  });

  test('a per-entry TTL overrides the default', async () => {
    const cache = new CacheManager({ maxSize: 10, ttl: 10000, maxMemoryMB: 1 });
    try {
      cache.set('short', 'v', 20);
      cache.set('long', 'v');
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.strictEqual(cache.get('short'), undefined);
      assert.strictEqual(cache.get('long'), 'v');
    } finally {
      cache.destroy();
    }
  });

  test('LRU eviction removes the least recently used entry', () => {
    const cache = new CacheManager({ maxSize: 3, maxMemoryMB: 10 });
    try {
      cache.set('a', 1);
      cache.set('b', 2);
      cache.set('c', 3);
      cache.get('a');
      cache.set('d', 4);

      assert.strictEqual(cache.has('b'), false, 'b was least recently used');
      assert.strictEqual(cache.has('a'), true);
      assert.strictEqual(cache.has('c'), true);
      assert.strictEqual(cache.has('d'), true);
      assert.strictEqual(cache.getStats().size, 3);
      assert.strictEqual(cache.getStats().evictions, 1);
    } finally {
      cache.destroy();
    }
  });

  test('the entry count never exceeds maxSize', () => {
    const cache = new CacheManager({ maxSize: 5, maxMemoryMB: 10 });
    try {
      for (let i = 0; i < 100; i++) {
        cache.set(`k${i}`, i);
      }
      assert.strictEqual(cache.getStats().size, 5);
    } finally {
      cache.destroy();
    }
  });

  test('updating an entry that grows past the memory limit evicts it', () => {
    const cache = new CacheManager({ maxSize: 100, maxMemoryMB: 0.002 });
    try {
      cache.set('k', 'a'.repeat(100));
      assert.strictEqual(cache.has('k'), true);
      cache.set('k', 'a'.repeat(200000));
      assert.strictEqual(cache.has('k'), false);
      assert.strictEqual(cache.getStats().size, 0);
    } finally {
      cache.destroy();
    }
  });

  test('a value larger than the whole budget is not cached', () => {
    const cache = new CacheManager({ maxSize: 100, maxMemoryMB: 0.001 });
    try {
      cache.set('big', 'x'.repeat(100000));
      assert.strictEqual(cache.has('big'), false);
      assert.strictEqual(Number(cache.getStats().memoryMB) < 0.001, true);
    } finally {
      cache.destroy();
    }
  });

  test('the memory limit holds under many writes', () => {
    const cache = new CacheManager({ maxSize: 1000, maxMemoryMB: 0.05 });
    try {
      for (let i = 0; i < 200; i++) {
        cache.set(`k${i}`, 'x'.repeat(200));
      }
      assert.strictEqual(Number(cache.getStats().memoryMB) <= 0.05, true);
    } finally {
      cache.destroy();
    }
  });

  test('delete and clear keep the counters consistent', () => {
    const cache = new CacheManager({ maxSize: 10, maxMemoryMB: 1 });
    try {
      cache.set('a', 'x'.repeat(100));
      cache.set('b', 'y'.repeat(100));
      cache.delete('a');
      cache.delete('a');
      assert.strictEqual(cache.getStats().size, 1);
      cache.clear();
      assert.strictEqual(cache.getStats().size, 0);
      assert.strictEqual(Number(cache.getStats().memoryMB), 0);
    } finally {
      cache.destroy();
    }
  });

  test('has() does not count as a hit', () => {
    const cache = new CacheManager({ maxSize: 10, maxMemoryMB: 1 });
    try {
      cache.set('a', 1);
      cache.has('a');
      assert.strictEqual(cache.getStats().hits, 0);
      assert.strictEqual(cache.getStats().misses, 0);
    } finally {
      cache.destroy();
    }
  });

  test('hit rate is reported as a percentage string', () => {
    const cache = new CacheManager({ maxSize: 10, maxMemoryMB: 1 });
    try {
      cache.set('a', 1);
      cache.get('a');
      cache.get('missing');
      assert.strictEqual(cache.getStats().hitRate, '50.00%');
    } finally {
      cache.destroy();
    }
  });

  test('constructor rejects nonsense options', () => {
    assert.throws(() => new CacheManager({ maxSize: 0 }), /maxSize/);
    assert.throws(() => new CacheManager({ ttl: -1 }), /ttl/);
    assert.throws(() => new CacheManager({ maxMemoryMB: -1 }), /maxMemoryMB/);
    assert.throws(() => new CacheManager({ namespace: 42 }), TypeError);
  });

  test('destroy stops the cleanup interval and empties the cache', () => {
    const cache = new CacheManager({ maxSize: 10, ttl: 1000, maxMemoryMB: 1 });
    cache.set('a', 1);
    cache.destroy();
    assert.strictEqual(cache.getStats().size, 0);
    assert.strictEqual(cache.cleanupInterval, null);
  });

  test('a write updates the cache so the next read is fresh', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('k', 'first');
      assert.strictEqual(await db.get('k'), 'first');
      await db.set('k', 'second');
      assert.strictEqual(await db.get('k'), 'second');
    });
  });

  test('warmCache loads matching keys only', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('user:1', 1);
      await db.set('user:2', 2);
      await db.set('config:1', 3);
      db.clearCache();

      await db.warmCache('user:*');
      assert.strictEqual(db.getStats().cache.size, 2);
    });
  });

  test('warmCache accepts an array, a RegExp and no argument', async () => {
    await withSQLite({ batch: false }, async db => {
      await db.set('a:1', 1);
      await db.set('b:1', 2);
      await db.set('c:1', 3);

      db.clearCache();
      await db.warmCache(['a:*', /^b:/]);
      assert.strictEqual(db.getStats().cache.size, 2);

      db.clearCache();
      await db.warmCache();
      assert.strictEqual(db.getStats().cache.size, 3);

      await assert.rejects(() => db.warmCache(42), TypeError);
      await assert.rejects(() => db.warmCache([42]), TypeError);
    });
  });
});
