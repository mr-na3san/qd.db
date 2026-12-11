'use strict';

/**
 * Run every JavaScript sample in README.md and record its real output.
 * A sample that throws fails the build.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const entry = path.join(root, 'src', 'index.js');

const blocks = [];
const pattern = /```js\n([\s\S]*?)```/g;
let match;
while ((match = pattern.exec(readme)) !== null) {
  blocks.push(match[1]);
}

const results = [];

for (const [index, block] of blocks.entries()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `qdb-readme-${index}-`));
  const source = block.replace(/require\('qd\.db'\)/g, `require(${JSON.stringify(entry)})`);
  const file = path.join(dir, 'sample.js');
  fs.writeFileSync(file, source, 'utf8');
  try {
    const stdout = execFileSync(process.execPath, [file], { cwd: dir, encoding: 'utf8', timeout: 60000 });
    results.push({ index: index + 1, ok: true, stdout: stdout.trimEnd() });
  } catch (error) {
    results.push({ index: index + 1, ok: false, stdout: (error.stdout || '').trimEnd(), error: error.stderr || error.message });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const failed = results.filter(result => !result.ok);
const lines = ['# README sample output', '', `Generated: ${new Date().toISOString()}`, `Node: ${process.version}`, `Samples: ${results.length}`, ''];

for (const result of results) {
  lines.push(`## Sample ${result.index}`);
  lines.push('');
  lines.push('```');
  lines.push(result.stdout || '(no output)');
  lines.push('```');
  lines.push('');
  if (!result.ok) {
    lines.push(`FAILED: ${result.error}`);
    lines.push('');
  }
}

fs.writeFileSync(path.join(__dirname, 'sample-output.md'), lines.join('\n'), 'utf8');

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(results, null, 2));
} else {
  console.log(`${results.length} samples, ${failed.length} failed`);
  for (const result of failed) console.log(`  sample ${result.index}: ${String(result.error).split('\n')[0]}`);
}
process.exitCode = failed.length === 0 ? 0 : 1;
