/**
 * `npm run compare -- <experiment> [--metrics a,b] [--base hybrid] [--out <dir>]`: pairwise tests of the
 * validation method. For every configuration of the experiment, every metric and every other strategy, the runs of
 * the base strategy are compared with that strategy's runs by the two-sided Mann-Whitney U test. All p-values of
 * the experiment form one family and are adjusted with the Holm procedure. Writes tests.csv next to runs.jsonl.
 * Configurations are told apart by their name, which must be unique within an experiment.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from './args';
import { flatten } from './aggregate';
import { isMain } from './main';
import { DEFAULT_OUT_DIR, experimentDir } from './output';
import { holm, mannWhitney } from './stats';

export const DEFAULT_METRICS = ['lossRate', 'payloadBytes', 'stateBytes', 'stateBytesClientMean', 'syncCpuMs'];

interface Line {
  config: { name?: string; strategy?: string };
  metrics: Record<string, unknown>;
}

export interface TestRow {
  config: string;
  metric: string;
  base: string;
  other: string;
  baseMean: number;
  otherMean: number;
  u: number;
  p: number;
  pHolm: number;
}

const mean = (xs: readonly number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

export function compareRuns(lines: readonly Line[], metrics: readonly string[], base: string): TestRow[] {
  const groups = new Map<string, Map<string, Record<string, number>[]>>();
  for (const line of lines) {
    const name = String(line.config.name);
    const byStrategy = groups.get(name) ?? new Map<string, Record<string, number>[]>();
    const strategy = String(line.config.strategy);
    byStrategy.set(strategy, [...(byStrategy.get(strategy) ?? []), flatten(line.metrics)]);
    groups.set(name, byStrategy);
  }
  const rows: Omit<TestRow, 'pHolm'>[] = [];
  for (const [config, byStrategy] of groups) {
    const baseRuns = byStrategy.get(base);
    if (!baseRuns) continue;
    for (const metric of metrics) {
      const xs = baseRuns.map((r) => r[metric]).filter((x): x is number => x !== undefined);
      if (xs.length === 0) continue;
      for (const [other, runs] of byStrategy) {
        if (other === base) continue;
        const ys = runs.map((r) => r[metric]).filter((x): x is number => x !== undefined);
        if (ys.length === 0) continue;
        const t = mannWhitney(xs, ys);
        rows.push({ config, metric, base, other, baseMean: mean(xs), otherMean: mean(ys), u: t.u, p: t.p });
      }
    }
  }
  const adjusted = holm(rows.map((r) => r.p));
  return rows.map((r, i) => ({ ...r, pHolm: adjusted[i]! }));
}

const fmt = (x: number) => String(Number(x.toPrecision(6)));

export function toCsv(rows: readonly TestRow[]): string {
  const header = 'config,metric,base,other,baseMean,otherMean,u,p,pHolm';
  const body = rows.map((r) =>
    [r.config, r.metric, r.base, r.other, fmt(r.baseMean), fmt(r.otherMean), fmt(r.u), fmt(r.p), fmt(r.pHolm)].join(','),
  );
  return `${[header, ...body].join('\n')}\n`;
}

export function compare(experiment: string, metrics = DEFAULT_METRICS, base = 'hybrid', outDir = DEFAULT_OUT_DIR): string {
  const dir = experimentDir(experiment, outDir);
  const lines = readFileSync(join(dir, 'runs.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Line);
  const file = join(dir, 'tests.csv');
  writeFileSync(file, toCsv(compareRuns(lines, metrics, base)));
  return file;
}

if (isMain(import.meta.filename)) {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const experiment = positional[0];
  if (!experiment) {
    console.error('usage: npm run compare -- <experiment> [--metrics a,b] [--base hybrid] [--out <dir>]');
    process.exit(2);
  }
  const metrics = typeof flags.metrics === 'string' ? flags.metrics.split(',') : DEFAULT_METRICS;
  const base = typeof flags.base === 'string' ? flags.base : 'hybrid';
  console.log(`wrote ${compare(experiment, metrics, base, typeof flags.out === 'string' ? flags.out : undefined)}`);
}
