'use strict';
// Writes as fast as it can and acknowledges each committed write on stdout.
const { QuantumDB } = require('../src/index.js');
const { defaultLogger } = require('../src/utils/logger.js');
defaultLogger.setEnabled(false);

const file = process.argv[2];
const mode = process.argv[3] || 'sequential';

(async () => {
  const db = new QuantumDB(file, { batch: mode === 'batched', batchDelay: 1, batchSize: 20, cache: false });
  let i = 0;
  for (;;) {
    const key = `k${i}`;
    const value = { i, text: `payload-${i}`, list: [i, i + 1, i + 2] };
    await db.set(key, value);
    if (i % 10 === 0) await db.flush();
    require('node:fs').writeSync(1, `ACK ${i}\n`);
    i++;
    if (i > 200000) break;
  }
})().catch(error => {
  require('node:fs').writeSync(2, `CHILD ERROR ${error.message}\n`);
  process.exit(1);
});
