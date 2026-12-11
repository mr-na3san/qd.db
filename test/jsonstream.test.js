'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { Readable } = require('node:stream');
const { readBackupStream } = require('../src/utils/jsonstream.js');

function streamOf(text, chunkSize = 7) {
  const chunks = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return Readable.from(chunks);
}

async function collect(text, chunkSize) {
  const entries = [];
  const header = await readBackupStream(streamOf(text, chunkSize), (key, raw) => {
    entries.push([key, raw]);
  });
  return { header, entries };
}

describe('incremental backup reader', () => {
  const sample = JSON.stringify({
    version: '6.2.3',
    timestamp: '2024-01-02T03:04:05.000Z',
    data: {
      'user:1': { name: 'Ahmed', tags: ['a', 'b'] },
      'user:2': 'plain string',
      count: 42,
      nested: { deep: { deeper: [1, 2, 3] } },
      escaped: 'quote " and backslash \\ and newline \n',
      empty: {}
    },
    entries: 6
  });

  test('reads every entry regardless of chunk boundaries', async () => {
    for (const chunkSize of [1, 3, 7, 16, 64, 1024]) {
      const { header, entries } = await collect(sample, chunkSize);
      assert.strictEqual(header.version, '6.2.3');
      assert.strictEqual(header.entries, 6);
      assert.strictEqual(entries.length, 6);
      assert.strictEqual(JSON.parse(entries[0][1]).name, 'Ahmed');
      assert.strictEqual(entries[4][1], JSON.stringify('quote " and backslash \\ and newline \n'));
    }
  });

  test('rejects truncated input', async () => {
    await assert.rejects(() => collect(sample.slice(0, sample.length - 10)), /Unexpected end|Expected/);
  });

  test('rejects invalid JSON values', async () => {
    const bad = '{"version":"6.2.3","timestamp":"2024-01-01T00:00:00.000Z","data":{"a":}}';
    await assert.rejects(() => collect(bad), /Invalid JSON|Expected/);
  });

  test('rejects trailing content', async () => {
    await assert.rejects(() => collect(`${sample}garbage`), /trailing/);
  });

  test('rejects a missing data section', async () => {
    await assert.rejects(
      () => collect('{"version":"6.2.3","timestamp":"2024-01-01T00:00:00.000Z"}'),
      /data/
    );
  });

  test('rejects a duplicated data section', async () => {
    await assert.rejects(
      () => collect('{"version":"6.2.3","data":{"a":1},"data":{"b":2}}'),
      /more than one/
    );
  });

  test('rejects a non-integer entries field', async () => {
    await assert.rejects(
      () => collect('{"version":"6.2.3","data":{},"entries":"many"}'),
      /entries/
    );
  });

  test('handles a value that spans many chunks', async () => {
    const long = 'x'.repeat(50000);
    const text = JSON.stringify({ version: '6.2.3', data: { big: long }, entries: 1 });
    const { entries } = await collect(text, 13);
    assert.strictEqual(JSON.parse(entries[0][1]).length, 50000);
  });

  test('handles an empty data object', async () => {
    const { header, entries } = await collect('{"version":"6.2.3","data":{},"entries":0}');
    assert.strictEqual(header.entries, 0);
    assert.strictEqual(entries.length, 0);
  });

  test('rejects an unterminated string', async () => {
    await assert.rejects(() => collect('{"version":"6.2.3","data":{"a":"unterminated}'));
  });
});
