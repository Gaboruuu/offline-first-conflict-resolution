/** Worker of parallel.ts: runs one job per message and answers with its runs.jsonl line. */
import type { RunConfig } from './config';
import { toJsonLine } from './output';
import { simulate } from './run';

process.on('message', (job: { index: number; experiment: string; config: RunConfig }) => {
  const { result } = simulate(job.config, job.experiment);
  process.send!({ index: job.index, line: toJsonLine(result) });
});
