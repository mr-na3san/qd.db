'use strict';

/**
 * Round two: everything that is not hostile input.
 *
 *   node round2/run.js            run all checks, write round2/report.md
 *   node round2/run.js --quick    skip the soak and the mutation pass
 */
const fs = require('node:fs');
const path = require('node:path');
const { runDifferential } = require('./differential.js');
const { runCrash } = require('./crash.js');
const { runMultiprocess } = require('./multiprocess.js');
const { runSchemas } = require('./schemas.js');
const { runMutations } = require('./mutations.js');
const { runSoak } = require('./soak.js');

async function main() {
  const quick = process.argv.includes('--quick');
  const lines = ['# Round two report', '', `Generated: ${new Date().toISOString()}`, ''];
  let failures = 0;

  const differential = [];
  for (const run of [
    { label: 'sqlite, cache off', backend: 'sqlite', options: { cache: false } },
    { label: 'sqlite, cache on', backend: 'sqlite', options: {} },
    { label: 'sqlite, cache ttl 5ms', backend: 'sqlite', options: { cacheTTL: 5 } },
    { label: 'sqlite, batched', backend: 'sqlite', options: { batch: true, batchSize: 8, batchDelay: 2 } },
    { label: 'json, cache off', backend: 'json', options: { cache: false } }
  ]) {
    const result = await runDifferential({ operations: quick ? 2000 : 10000, seed: 2024, backend: run.backend, options: run.options });
    differential.push({ label: run.label, ok: result.ok, operations: result.operations, mismatches: result.mismatches.length });
    if (!result.ok) failures++;
  }
  lines.push('## Differential against a plain-JS model');
  lines.push('');
  lines.push('| Configuration | Operations | Mismatches |');
  lines.push('| --- | --- | --- |');
  for (const item of differential) lines.push(`| ${item.label} | ${item.operations} | ${item.mismatches} |`);
  lines.push('');

  const crash = await runCrash({ rounds: quick ? 3 : 30 });
  if (!crash.ok) failures++;
  const acked = crash.results.reduce((sum, item) => sum + item.acked, 0);
  lines.push('## Crash consistency');
  lines.push('');
  lines.push(`${crash.rounds} SIGKILLs, ${acked} acknowledged writes, ${crash.problems.length} problems.`);
  lines.push('');

  const multiprocess = await runMultiprocess();
  if (!multiprocess.ok) failures++;
  lines.push('## Five processes on one file');
  lines.push('');
  lines.push(multiprocess.ok ? 'No problems.' : multiprocess.problems.join('\n'));
  lines.push('');

  const schemas = await runSchemas();
  if (!schemas.ok) failures++;
  lines.push('## Databases with a foreign schema');
  lines.push('');
  lines.push('| Schema | read | write | stream | query | backup | restore |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const item of schemas.results) {
    lines.push(`| ${item.name} | ${item.read} | ${item.write} | ${item.stream} | ${item.query} | ${item.backup} | ${item.restore} |`);
  }
  lines.push('');

  if (!quick) {
    const mutations = await runMutations({ concurrency: 8 });
    if (!mutations.ok) failures++;
    lines.push('## Mutation testing');
    lines.push('');
    lines.push(`${mutations.results.length} mutations, ${mutations.results.filter(r => r.status === 'KILLED').length} killed, ${mutations.survived.length} survived.`);
    lines.push('');
    lines.push('| # | Mutation | Result |');
    lines.push('| --- | --- | --- |');
    for (const item of mutations.results) lines.push(`| ${item.id} | ${item.label} | ${item.status} |`);
    lines.push('');

    const soak = await runSoak({ operations: 1000000 });
    lines.push('## Soak');
    lines.push('');
    lines.push(`${soak.operations} operations in ${soak.ms}ms (${Math.round(soak.operations / soak.ms * 1000)}/s), ${soak.rows} rows, ${soak.watched} watcher events.`);
    lines.push('');
    lines.push('| ops | heap MB | rss MB | fds | watchers | cache |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const sample of soak.samples) {
      lines.push(`| ${sample.operations} | ${sample.heapUsedMB} | ${sample.rssMB} | ${sample.fds} | ${sample.watchers} | ${sample.cacheSize} |`);
    }
    lines.push('');
  }

  lines.push(failures === 0 ? 'All round-two checks passed.' : `${failures} round-two checks reported problems.`);
  fs.writeFileSync(path.join(__dirname, 'report.md'), lines.join('\n'), 'utf8');
  console.log(lines.join('\n'));
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
