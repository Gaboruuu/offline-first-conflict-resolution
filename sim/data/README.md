# Public benchmark data

`npm run benchmarks` (in `sim/`, source `src/benchmarks.ts`) validates how the bench measures sizes against a
public benchmark suite.

| | |
|---|---|
| Suite | crdt-benchmarks by Kevin Jahns, <https://github.com/dmonad/crdt-benchmarks>, branch `main` |
| Licence | MIT (the B4 editing trace it bundles is by Martin Kleppmann) |
| Read on | 15 December 2026 (README results table, `js-lib/b1.js`, `js-lib/utils.js`, the Yjs and Automerge factories) |
| Published versions | Yjs 13.6.11, Automerge 2.1.10, N = 6000 |
| Our versions | Yjs 13.6.33, Automerge 3.5.0 (the versions of `packages/sync-core`) |

What is replayed: the B1 benchmarks whose operations the suite fully specifies (B1.1, B1.2, B1.3, B1.6, B1.8,
B1.9, B1.10), with the suite's method: one transaction (Yjs) or change (Automerge) per input item, Yjs V2 updates
and `encodeStateAsUpdateV2`, Automerge `saveIncremental` and `save`, characters from lib0's generator with seed 42.
No data file is downloaded: the published numbers are copied into `src/benchmarks.ts` (`PUBLISHED`).

Not replayed: the benchmarks with random positions (B1.4, B1.5, B1.7, B1.11, B2), whose positions depend on the
suite's shared generator state, B3, and the real editing trace B4, which would need the trace file itself.

Result (15 December 2026): Yjs sizes equal the published ones for every text benchmark and are within 0.04% for the
number benchmarks (random values, other varint lengths); Automerge document sizes are 0.0-5% smaller, as expected
from the newer version. The table is `paper/generated/benchmarks.tex`.
