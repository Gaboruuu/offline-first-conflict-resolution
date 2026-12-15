/**
 * `npm run experiments -- <config> [<config> ...] [--jobs <n>] [--strategy <list>] [--runs <n>]`
 *
 * Runs whole experiments on several worker processes. Every run is independent and deterministic (its seed fixes
 * everything but syncCpuMs), so the runs are distributed over `--jobs` workers (default: CPU count - 2) and the
 * results are written to sim/out/<experiment>/runs.jsonl in plan order, exactly as the sequential CLI would.
 * Afterwards summary.csv (aggregate.ts) and tests.csv (compare.ts) are rebuilt for each experiment.
 *
 * Note: syncCpuMs is measured while other workers run, so it is comparable between strategies of one experiment
 * but not an absolute figure.
 */
import { fork } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { aggregate } from './aggregate';
import { parseArgs } from './args';
import { planRuns } from './cli';
import { compare } from './compare';
import type { RunConfig } from './config';
import { isMain } from './main';
import { DEFAULT_OUT_DIR, experimentDir } from './output';

interface Job {
  index: number;
  experiment: string;
  config: RunConfig;
}

async function runAll(jobs: readonly Job[], workers: number): Promise<string[]> {
  const results = new Array<string>(jobs.length);
  let next = 0;
  let done = 0;
  const started = performance.now();
  const workerFile = join(import.meta.dirname, 'parallelWorker.ts');
  await Promise.all(
    Array.from({ length: Math.min(workers, jobs.length) }, () => {
      const child = fork(workerFile, [], { execArgv: ['--import', 'tsx'] });
      return new Promise<void>((resolve, reject) => {
        const send = () => {
          if (next >= jobs.length) {
            child.disconnect();
            resolve();
            return;
          }
          child.send(jobs[next++] as unknown as Parameters<typeof child.send>[0]);
        };
        child.on('message', (m: { index: number; line: string }) => {
          results[m.index] = m.line;
          done++;
          if (done % 25 === 0 || done === jobs.length) {
            const s = Math.round((performance.now() - started) / 1000);
            console.log(`${done}/${jobs.length} runs, ${s}s`);
          }
          send();
        });
        child.on('error', reject);
        child.on('exit', (code) => {
          if (code !== 0 && code !== null) reject(new Error(`worker exited with code ${code}`));
        });
        send();
      });
    }),
  );
  return results;
}

async function main(argv: readonly string[]): Promise<void> {
  const { flags, positional } = parseArgs(argv);
  if (positional.length === 0) {
    console.error('usage: npm run experiments -- <config> [<config> ...] [--jobs <n>] [--strategy <list>] [--runs <n>]');
    process.exitCode = 2;
    return;
  }
  const jobsFlag = typeof flags.jobs === 'string' ? Number(flags.jobs) : Math.max(1, availableParallelism() - 2);
  const { jobs: _j, ...planFlags } = flags;
  const jobs: Job[] = [];
  const experiments: string[] = [];
  for (const path of positional) {
    const plan = planRuns(path, planFlags);
    experiments.push(plan.experiment);
    for (const { config } of plan.runs) jobs.push({ index: jobs.length, experiment: plan.experiment, config });
  }
  console.log(`${jobs.length} runs on ${jobsFlag} workers`);
  const lines = await runAll(jobs, jobsFlag);
  for (const experiment of experiments) {
    const dir = experimentDir(experiment, DEFAULT_OUT_DIR);
    mkdirSync(dir, { recursive: true });
    const mine = jobs.filter((j) => j.experiment === experiment).map((j) => lines[j.index]!);
    writeFileSync(join(dir, 'runs.jsonl'), `${mine.join('\n')}\n`);
    console.log(`wrote ${aggregate(experiment)}`);
    console.log(`wrote ${compare(experiment)}`);
  }
}

if (isMain(import.meta.filename)) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    console.error(e);
    process.exitCode = 1;
  });
}
