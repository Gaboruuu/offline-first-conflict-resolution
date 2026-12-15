/**
 * `npm run e2e`: replays the scripted scenarios C1-C6 against the real server process over HTTP and compares the
 * result with the simulator (the automated part of the device validation, Phase 11).
 *
 * For every strategy one server is started (`node --import tsx server/src/index.js`, its own SQLite file,
 * ALLOW_RESET=1) and reset before each scenario. Clients are sync-core replicas in this process, with the
 * scenario's virtual clocks and skews; a session is the HTTP loop of the app (POST /sync until neither side has a
 * message). The initial data is created by an extra client `seed` and downloaded by c1-c3 (the simulator creates it
 * on the server itself, so replica ids and some stamps differ). The server stamps with its real clock.
 *
 * Compared: the final GET /state of the server against the simulator's final server read() and conflicts(),
 * and the bytes of the scenario's sessions (setup excluded) against the simulator's payload.
 * Writes sim/out/e2e/results.json and paper/generated/e2e.tex.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALL_STRATEGIES,
  deepEqual,
  fromBase64,
  getStrategy,
  toBase64,
  type Env,
  type Replica,
  type StrategyName,
} from '../../packages/sync-core/src/index';
import { parseConfig, type ScriptedConfig } from './config';
import { isMain } from './main';
import { DEFAULT_OUT_DIR } from './output';
import { simulate } from './run';
import { resolveIncludes } from './scenario';
import { T0 } from './world';

const ROOT = join(import.meta.dirname, '..', '..');
const SCENARIOS = join(ROOT, 'sim', 'scenarios', 'case-study');

export interface E2eRow {
  scenario: string;
  strategy: StrategyName;
  sameState: boolean;
  httpBytes: number;
  simBytes: number;
  requests: number;
}

function loadScenarios(): ScriptedConfig[] {
  return readdirSync(SCENARIOS)
    .filter((f) => /^C\d+.*\.json$/.test(f))
    .sort()
    .map((f) => {
      const raw = resolveIncludes(JSON.parse(readFileSync(join(SCENARIOS, f), 'utf8')), SCENARIOS);
      return parseConfig(raw) as ScriptedConfig;
    });
}

async function startServer(strategy: StrategyName, port: number, dir: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.js'], {
    cwd: join(ROOT, 'server'),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      STRATEGY: strategy,
      ALLOW_RESET: '1',
      DB_FILE: join(dir, `${strategy}.db`),
      DATA_FILE: join(dir, `${strategy}.json`),
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return child;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error(`server for ${strategy} did not start`);
}

class HttpClient {
  bytes = 0;
  requests = 0;
  online = true;
  readonly replica: Replica;
  private t = 0;

  constructor(
    readonly id: string,
    private readonly strategy: StrategyName,
    private readonly base: string,
    skewMs: number,
    ids: () => string,
  ) {
    const env: Env = { now: () => Math.floor(T0 + this.t + skewMs), newId: ids };
    this.replica = getStrategy(strategy).create(id, env);
  }

  at(t: number): void {
    this.t = t;
  }

  async sync(count: boolean): Promise<void> {
    if (!this.online) return;
    for (let round = 0; round < 20; round++) {
      const out = this.replica.syncMessage('server');
      const res = await fetch(`${this.base}/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ strategy: this.strategy, replicaId: this.id, message: out ? toBase64(out) : null }),
      });
      if (!res.ok) throw new Error(`POST /sync ${res.status}: ${await res.text()}`);
      const body = (await res.json()) as { message: string | null };
      const back = body.message === null ? null : fromBase64(body.message);
      if (count) {
        this.requests++;
        this.bytes += (out?.length ?? 0) + (back?.length ?? 0);
      }
      if (back) this.replica.receive('server', back);
      if (!out && !back) return;
    }
    throw new Error('HTTP session did not quiesce');
  }
}

async function replay(config: ScriptedConfig, base: string): Promise<{ state: unknown; bytes: number; requests: number }> {
  let n = 0;
  const ids = () => `00000000-0000-4000-a000-${String(++n).padStart(12, '0')}`;
  const res = await fetch(`${base}/admin/reset`, { method: 'POST' });
  if (!res.ok) throw new Error(`reset failed: ${res.status}`);
  const seed = new HttpClient('seed', config.strategy, base, 0, ids);
  for (const op of config.initial) seed.replica.apply(op);
  await seed.sync(false);
  const clients = new Map(
    config.clients.map((id) => [id, new HttpClient(id, config.strategy, base, config.skewMs[id] ?? 0, ids)]),
  );
  for (const c of clients.values()) await c.sync(false);
  for (const step of config.steps) {
    const c = clients.get(step.client)!;
    for (const x of clients.values()) x.at(step.t);
    switch (step.do) {
      case 'op':
        c.replica.apply(step.op!);
        break;
      case 'offline':
        c.online = false;
        break;
      case 'online':
        if (!c.online) {
          c.online = true;
          await c.sync(true);
        }
        break;
      case 'sync':
        await c.sync(true);
        break;
    }
  }
  // Final synchronisation, as World.finish(): everyone online, passes until nothing is sent.
  for (const c of clients.values()) c.online = true;
  for (let pass = 0; pass < 10; pass++) {
    const before = [...clients.values()].reduce((s, c) => s + c.bytes, 0);
    for (const c of clients.values()) await c.sync(true);
    if ([...clients.values()].reduce((s, c) => s + c.bytes, 0) === before) break;
  }
  const state = (await (await fetch(`${base}/state`)).json()) as { docs: unknown; conflicts: unknown };
  const all = [...clients.values()];
  return {
    state: { docs: state.docs, conflicts: state.conflicts },
    bytes: all.reduce((s, c) => s + c.bytes, 0),
    requests: all.reduce((s, c) => s + c.requests, 0),
  };
}

export async function runE2e(port = 3999): Promise<E2eRow[]> {
  const scenarios = loadScenarios();
  const dir = mkdtempSync(join(tmpdir(), 'subtrack-e2e-'));
  const rows: E2eRow[] = [];
  try {
    for (const { name: strategy } of ALL_STRATEGIES) {
      const server = await startServer(strategy, port, dir);
      try {
        for (const scenario of scenarios) {
          const config = { ...scenario, strategy };
          const { result, world } = simulate(config, 'e2e');
          const sim = world.views()[0]!;
          const http = await replay(config, `http://127.0.0.1:${port}`);
          rows.push({
            scenario: scenario.name,
            strategy,
            sameState: deepEqual(http.state, { docs: sim.docs, conflicts: sim.conflicts }),
            httpBytes: http.bytes,
            simBytes: result.metrics.payloadBytes,
            requests: http.requests,
          });
        }
      } finally {
        server.kill();
        await new Promise((resolve) => server.once('exit', resolve));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return rows;
}

const LABEL: Record<string, string> = { lww: 'LWW', vv: 'VV', automerge: 'Automerge', yjs: 'Yjs', hybrid: 'Hybrid' };

export function toLatex(rows: readonly E2eRow[]): string {
  const strategies = [...new Set(rows.map((r) => r.strategy))];
  const scenarios = [...new Set(rows.map((r) => r.scenario))];
  const out = [
    '% Generated by `npm run e2e` (sim/src/e2e.ts); do not edit.',
    `\\begin{tabular}{@{}l${'r'.repeat(strategies.length)}@{}}`,
    '\\toprule',
    `Scenario & ${strategies.map((s) => LABEL[s]).join(' & ')} \\\\`,
    '\\midrule',
  ];
  for (const sc of scenarios) {
    const cells = strategies.map((st) => {
      const r = rows.find((x) => x.scenario === sc && x.strategy === st)!;
      const d = r.simBytes === 0 ? 0 : ((r.httpBytes - r.simBytes) / r.simBytes) * 100;
      return `${r.sameState ? '=' : '$\\neq$'} ${d >= 0 ? '+' : '$-$'}${Math.abs(d).toFixed(0)}\\%`;
    });
    out.push(`${sc} & ${cells.join(' & ')} \\\\`);
  }
  out.push('\\bottomrule', '\\end{tabular}', '');
  return out.join('\n');
}

if (isMain(import.meta.filename)) {
  const rows = await runE2e();
  const dir = join(DEFAULT_OUT_DIR, 'e2e');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'results.json'), `${JSON.stringify(rows, null, 2)}\n`);
  const tex = join(ROOT, 'paper', 'generated', 'e2e.tex');
  writeFileSync(tex, toLatex(rows));
  for (const r of rows) {
    console.log(
      `${r.scenario} ${r.strategy.padEnd(9)} sameState=${r.sameState} bytes http=${r.httpBytes} sim=${r.simBytes} requests=${r.requests}`,
    );
  }
  console.log(`wrote ${tex}`);
}
