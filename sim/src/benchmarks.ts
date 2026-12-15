/**
 * `npm run benchmarks`: validation of the byte measurement on public workloads.
 *
 * Replays the deterministic B1 workloads of the crdt-benchmarks suite (Kevin Jahns, github.com/dmonad/crdt-benchmarks,
 * MIT licence) with N = 6000 on the Yjs and Automerge versions used by the strategies, measuring sizes the way the
 * S3 adapters do: an update is the bytes a replica would send for one change (Yjs: the `update` event;
 * Automerge: `getLastLocalChange`), the document size is the full encoded state (Yjs: `encodeStateAsUpdate`;
 * Automerge: `save`). The published values (results table of the suite's README, Yjs 13.6.11 and Automerge 2.1.10)
 * are copied below; a large difference would point to a fault in how sizes are measured.
 *
 * Only the B1 benchmarks without random positions are replayed: their operations are fully specified by the
 * suite's description, so the same operations reach both implementations. B1.8-B1.10 insert pseudo-random numbers,
 * whose values (and so their varint lengths) cannot match the suite's generator exactly.
 * Writes sim/out/benchmarks/results.json and paper/generated/benchmarks.tex.
 */
import * as Automerge from '@automerge/automerge';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as lib0prng from 'lib0/prng';
import * as Y from 'yjs';
import { isMain } from './main';
import { DEFAULT_OUT_DIR } from './output';
import { Prng } from './prng';

export const N = 6000;

/** Published results (crdt-benchmarks README, N = 6000): [avgUpdateSize, docSize] in bytes. */
export const PUBLISHED: Record<string, { yjs: [number, number]; automerge: [number, number] }> = {
  'B1.1': { yjs: [27, 6031], automerge: [121, 3992] },
  'B1.2': { yjs: [6031, 6031], automerge: [6201, 3974] },
  'B1.3': { yjs: [27, 6041], automerge: [116, 3988] },
  'B1.6': { yjs: [6053, 38], automerge: [6338, 3993] },
  'B1.8': { yjs: [32, 35634], automerge: [125, 26985] },
  'B1.9': { yjs: [35657, 35657], automerge: [31199, 26953] },
  'B1.10': { yjs: [32, 35665], automerge: [120, 26987] },
};

export const TITLES: Record<string, string> = {
  'B1.1': 'Append N characters',
  'B1.2': 'Insert string of length N',
  'B1.3': 'Prepend N characters',
  'B1.6': 'Insert string, then delete it',
  'B1.8': 'Append N numbers',
  'B1.9': 'Insert array of N numbers',
  'B1.10': 'Prepend N numbers',
};

type Step =
  | { kind: 'text'; index: number; del: number; insert: string }
  | { kind: 'list'; index: number; insert: number[] };

/** The transactions of each benchmark; every transaction is one update. */
export function workload(name: string): Step[] {
  // Same generator and seed as the suite (lib0 prng, seed 42). The suite shares one generator across all B1
  // benchmarks, so only B1.1 sees exactly the suite's characters; the others get a fresh generator per benchmark.
  const gen = lib0prng.create(name === 'B1.1' ? 42 : 42 + Number(name.slice(3)));
  const chars = lib0prng.word(gen, N, N).split('');
  const p = new Prng(6000).fork(name);
  const numbers = Array.from({ length: N }, () => p.int(0, 0x7fffffff));
  switch (name) {
    case 'B1.1':
      return chars.map((c, i) => ({ kind: 'text', index: i, del: 0, insert: c }));
    case 'B1.2':
      return [{ kind: 'text', index: 0, del: 0, insert: chars.join('') }];
    case 'B1.3':
      return [...chars].reverse().map((c) => ({ kind: 'text', index: 0, del: 0, insert: c }));
    case 'B1.6':
      return [
        { kind: 'text', index: 0, del: 0, insert: chars.join('') },
        { kind: 'text', index: 0, del: N, insert: '' },
      ];
    case 'B1.8':
      return numbers.map((n, i) => ({ kind: 'list', index: i, insert: [n] }));
    case 'B1.9':
      return [{ kind: 'list', index: 0, insert: numbers }];
    case 'B1.10':
      return [...numbers].reverse().map((n) => ({ kind: 'list', index: 0, insert: [n] }));
  }
  throw new Error(`unknown benchmark ${name}`);
}

export interface Measured {
  avgUpdateSize: number;
  docSize: number;
}

export function runYjs(steps: readonly Step[]): Measured {
  // Yjs draws a random 32-bit clientID; a fixed one of the same magnitude keeps the run reproducible.
  const doc = new Y.Doc();
  doc.clientID = 3_000_000_001;
  const remote = new Y.Doc();
  remote.clientID = 3_000_000_002;
  let total = 0;
  let count = 0;
  doc.on('updateV2', (u: Uint8Array) => {
    total += u.length;
    Y.applyUpdateV2(remote, u);
  });
  const text = doc.getText('text');
  const list = doc.getArray<number>('array');
  doc.getMap('map');
  // As in the suite, every call is its own transaction and the average is over the input items.
  for (const s of steps) {
    if (s.kind === 'text') {
      if (s.insert) text.insert(s.index, s.insert);
      if (s.del > 0) text.delete(s.index, s.del);
    } else {
      list.insert(s.index, s.insert);
    }
  }
  if (remote.getText('text').toString() !== text.toString()) throw new Error('yjs replicas diverged');
  return { avgUpdateSize: Math.round(total / inputLength(steps)), docSize: Y.encodeStateAsUpdateV2(doc).length };
}

interface AmDoc {
  text: string;
  array: number[];
  map: Record<string, unknown>;
}

/** The suite averages over its input items: B1.6 is one item (insert, then delete). */
function inputLength(steps: readonly Step[]): number {
  return steps.length === 2 && steps[1]!.kind === 'text' && steps[1]!.del > 0 ? 1 : steps.length;
}

export function runAutomerge(steps: readonly Step[]): Measured {
  // As in the suite: one initial document, one change per call, updates by saveIncremental.
  const initial = Automerge.save(
    Automerge.change(Automerge.init<AmDoc>({ actor: '00' }), { time: 0 }, (d) => {
      d.array = [];
      d.map = {};
      d.text = '';
    }),
  );
  let doc = Automerge.load<AmDoc>(initial, { actor: '01' });
  let remote = Automerge.load<AmDoc>(initial, { actor: '02' });
  let total = 0;
  const change = (f: (d: AmDoc) => void) => {
    doc = Automerge.change(doc, { time: 0 }, f);
    const update = Automerge.saveIncremental(doc);
    total += update.length;
    remote = Automerge.loadIncremental(remote, update);
  };
  for (const s of steps) {
    if (s.kind === 'text') {
      if (s.insert) change((d) => Automerge.splice(d, ['text'], s.index, 0, s.insert));
      if (s.del > 0) change((d) => Automerge.splice(d, ['text'], s.index, s.del, ''));
    } else {
      change((d) => d.array.splice(s.index, 0, ...s.insert));
    }
  }
  if (remote.text !== doc.text) throw new Error('automerge replicas diverged');
  return { avgUpdateSize: Math.round(total / inputLength(steps)), docSize: Automerge.save(doc).length };
}

export interface BenchmarkRow {
  name: string;
  title: string;
  yjs: Measured;
  automerge: Measured;
  published: { yjs: [number, number]; automerge: [number, number] };
}

export function runBenchmarks(): BenchmarkRow[] {
  return Object.keys(PUBLISHED).map((name) => {
    const steps = workload(name);
    return { name, title: TITLES[name]!, yjs: runYjs(steps), automerge: runAutomerge(steps), published: PUBLISHED[name]! };
  });
}

const pct = (ours: number, theirs: number) => {
  const d = ((ours - theirs) / theirs) * 100;
  return `${d > 0 ? '+' : d < 0 ? '$-$' : '$\\pm$'}${Math.abs(d).toFixed(1)}`;
};

export function toLatex(rows: readonly BenchmarkRow[]): string {
  const out = [
    '% Generated by `npm run benchmarks` (sim/src/benchmarks.ts); do not edit.',
    '\\begin{tabular}{@{}lrrrrrr@{}}',
    '\\toprule',
    ' & \\multicolumn{3}{c}{Yjs: document size (B)} & \\multicolumn{3}{c}{Automerge: document size (B)} \\\\',
    '\\cmidrule(lr){2-4}\\cmidrule(l){5-7}',
    'Benchmark & ours & published & diff.\\ \\% & ours & published & diff.\\ \\% \\\\',
    '\\midrule',
  ];
  for (const r of rows) {
    out.push(
      `${r.name} ${r.title.replace('N', '$N$')} & ${r.yjs.docSize} & ${r.published.yjs[1]} & ${pct(r.yjs.docSize, r.published.yjs[1])} & ` +
        `${r.automerge.docSize} & ${r.published.automerge[1]} & ${pct(r.automerge.docSize, r.published.automerge[1])} \\\\`,
    );
  }
  out.push('\\bottomrule', '\\end{tabular}', '');
  return out.join('\n');
}

if (isMain(import.meta.filename)) {
  const rows = runBenchmarks();
  const dir = join(DEFAULT_OUT_DIR, 'benchmarks');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'results.json'), `${JSON.stringify(rows, null, 2)}\n`);
  const tex = join(import.meta.dirname, '..', '..', 'paper', 'generated', 'benchmarks.tex');
  writeFileSync(tex, toLatex(rows));
  for (const r of rows) {
    console.log(
      `${r.name.padEnd(6)} yjs upd ${r.yjs.avgUpdateSize}/${r.published.yjs[0]} doc ${r.yjs.docSize}/${r.published.yjs[1]}` +
        `  automerge upd ${r.automerge.avgUpdateSize}/${r.published.automerge[0]} doc ${r.automerge.docSize}/${r.published.automerge[1]}`,
    );
  }
  console.log(`wrote ${tex}`);
}
