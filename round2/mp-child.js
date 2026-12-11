'use strict';
const { QuantumDB } = require('../src/index.js');
const { defaultLogger } = require('../src/utils/logger.js');
defaultLogger.setEnabled(false);

const file = process.argv[2];
const role = process.argv[3];
const tag = process.argv[4];

(async () => {
  const db = new QuantumDB(file, { batch: role !== 'reader', batchSize: 20, batchDelay: 2, cache: role !== 'reader' });
  const out = [];
  if (role === 'writer') {
    for (let i = 0; i < 150; i++) await db.set(`${tag}:${i}`, { tag, i });
    await db.flush();
    out.push('wrote 150');
  } else if (role === 'reader') {
    let seen = 0;
    for (let i = 0; i < 300; i++) {
      const value = await db.get(`writer:${i % 150}`);
      if (value !== undefined) seen++;
      if (i % 50 === 0) await new Promise(r => setTimeout(r, 2));
    }
    out.push(`read ${seen}`);
  } else if (role === 'batch') {
    for (let round = 0; round < 20; round++) {
      const entries = [];
      for (let i = 0; i < 25; i++) entries.push({ key: `${tag}:${round}:${i}`, value: i });
      await db.bulkSet(entries);
      await db.flush();
    }
    out.push('bulk 500');
  } else if (role === 'watcher') {
    let events = 0;
    db.watch('*', () => { events++; });
    for (let i = 0; i < 100; i++) {
      await db.set(`${tag}:${i}`, i);
      await new Promise(r => setTimeout(r, 1));
    }
    await db.flush();
    out.push(`events ${events}`);
  } else if (role === 'backup') {
    const target = process.argv[5];
    for (let i = 0; i < 5; i++) {
      await db.backup(target);
      await new Promise(r => setTimeout(r, 3));
    }
    out.push('backups 5');
  }
  await db.destroy();
  require('node:fs').writeSync(1, `${role} ${out.join(' ')}\n`);
})().catch(error => {
  require('node:fs').writeSync(2, `${role} ERROR ${error.message}\n`);
  process.exit(1);
});
