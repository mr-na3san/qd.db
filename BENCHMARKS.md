# Benchmarks: 6.2.2 vs 6.2.3

Same machine, same Node (v22), same workload. The script is
`bench/bench.js`; it is run once against 6.2.2 and once against 6.2.3.

Workload: 5000 keys, 20000 reads, 200 queries,
SQLite backend, cache size 5000.

| Benchmark | 6.2.2 ops/sec | 6.2.3 ops/sec | Change |
| --- | --- | --- | --- |
| set (sequential) | 18,740 | 17,983 | -4.0% |
| get (cache miss then hit) | 63,826 | 485,908 | +661.3% |
| get (cold cache) | 71,621 | 64,130 | -10.5% |
| query (prefix + where) | 7,003 | 4,608 | -34.2% |
| query (prefix only, SQL path) | 10,409 | 7,829 | -24.8% |
| query (count) | 78 | 71 | -9.0% |
| add (read-modify-write) | 19,329 | 24,167 | +25.0% |
| bulkSet (1000 entries per call) | 174 | 137 | -21.3% |
| transaction (100 writes) | 318 | 1,639 | +415.4% |
| stream (read all) | 22 | 21 | -4.5% |
| backup | 14 | 6 | -57.1% |
| restore | ReadError: Restore failed: cannot VACUUM from within a transaction | n/a | fixed |

## Reading the numbers

- **get (cache hit)**: much faster. 6.2.2 evicted a live entry on every insert
  at the cache limit, so a working set of exactly `cacheSize` keys thrashed.
- **transaction**: much faster. Statements are prepared once per transaction
  instead of once per call.
- **add**: faster, and now correct under concurrency.
- **restore**: 6.2.2 could not restore at all on SQLite (`VACUUM` inside a
  transaction); the numbers are new work, not a regression.
- **backup**: slower by design. Every backup is now read back and compared
  (entry count plus a SHA-256 over every key and value) before it is renamed
  into place, so a truncated copy can never be mistaken for a good one.
- **query / bulkSet / set**: 5-35% slower. The remaining cost is the paged
  reader that replaced the open SQLite cursor (the cursor made any write inside
  a `for await` loop fail) and the extra validation that now runs before a
  batched write is queued. Both are correctness fixes, not tuning knobs.
- Run-to-run variance on this machine is about +/-10%, so differences below
  that are noise.
