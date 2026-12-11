'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

describe('packaging', () => {
  test('identity fields are unchanged', () => {
    assert.strictEqual(pkg.name, 'qd.db');
    assert.strictEqual(pkg.author, 'Mr. Na3san');
    assert.strictEqual(pkg.license, 'MIT');
    assert.strictEqual(
      pkg.description,
      'High-performance key-value database with JSON and SQLite support, featuring intelligent caching, batch operations, transactions, backup/restore, query builder, and real-time watchers'
    );
  });

  test('the version and its dependency set agree', () => {
    // 6.3.0 is the legacy build for Node 18 and 20; 6.4.0 is the current build
    // for Node 22 and later. The same source ships as both.
    if (pkg.version.startsWith('6.3.')) {
      assert.deepStrictEqual(pkg.dependencies, {
        'better-sqlite3': '^11.9.1',
        'write-file-atomic': '^5.0.1'
      });
      assert.strictEqual(pkg.engines.node, '>=18.0.0');
    } else if (pkg.version.startsWith('6.4.')) {
      assert.deepStrictEqual(pkg.dependencies, {
        'better-sqlite3': '^13.2.0',
        'write-file-atomic': '^8.0.0'
      });
      assert.strictEqual(pkg.engines.node, '>=22.0.0');
    } else {
      assert.fail(`unexpected version ${pkg.version}`);
    }
  });

  test('there are no development dependencies', () => {
    assert.strictEqual(pkg.devDependencies, undefined);
  });

  test('the entry points still resolve', () => {
    assert.strictEqual(pkg.main, 'src/index.js');
    assert.strictEqual(pkg.types, 'types/index.d.ts');
    assert.ok(fs.existsSync(path.join(root, pkg.main)));
    assert.ok(fs.existsSync(path.join(root, pkg.types)));
    assert.strictEqual(pkg.exports['.'].require.default, './src/index.js');
    assert.strictEqual(pkg.exports['.'].import.default, './src/index.js');
  });

  test('npm pack only ships the runtime files', () => {
    assert.deepStrictEqual(pkg.files, ['src/', 'types/', 'LICENSE', 'README.md', 'CHANGELOG.md']);
  });

  test('the LICENSE still credits Quantum Developers', () => {
    const license = fs.readFileSync(path.join(root, 'LICENSE'), 'utf8');
    assert.ok(license.includes('Quantum Developers'));
    assert.ok(license.includes('Mr. Na3san'));
    assert.ok(license.startsWith('MIT License'));
  });

  test('the README still credits Quantum Developers', () => {
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    assert.ok(readme.includes('Quantum Developers'));
    assert.ok(readme.includes('qd.db'));
  });

  test('every source file passes a syntax check', () => {
    const { execFileSync } = require('node:child_process');
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) files.push(full);
      }
    };
    walk(path.join(root, 'src'));

    for (const file of files) {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    }
    assert.ok(files.length >= 12);
  });

  test('the type definitions declare the runtime exports', () => {
    const types = fs.readFileSync(path.join(root, 'types/index.d.ts'), 'utf8');
    for (const name of ['InvalidKey', 'InvalidValue', 'ReadError', 'WriteError', 'NotArrayError', 'InvalidNumberError', 'TransactionError', 'TimeoutError', 'QuantumDB']) {
      assert.ok(types.includes(name), `${name} missing from the type definitions`);
    }
    const runtime = require('../src/index.js');
    for (const name of ['QuantumDB', 'InvalidKey', 'ReadError', 'TransactionError', 'Errors']) {
      assert.ok(runtime[name], `${name} missing from the runtime exports`);
    }
  });

  test('the changelog documents this release', () => {
    const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
    assert.ok(changelog.includes('## 6.2.3'));
  });
});
