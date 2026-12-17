import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holm, mannWhitney, normalCdf } from '../src/stats';

const close = (a: number, b: number, eps = 1e-4) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('normal CDF', () => {
  close(normalCdf(0), 0.5);
  close(normalCdf(1.96), 0.975);
  close(normalCdf(-1), 0.158655);
});

test('Mann-Whitney U against reference values (asymptotic, continuity corrected)', () => {
  const a = mannWhitney([1, 2, 3], [4, 5, 6]);
  assert.equal(a.u, 0);
  close(a.p, 0.080856);
  // With ties, by hand: mid-ranks give R1 = 12.5, U = 2.5, tie term 30, variance 11.2857, z = -1.4884, p = 0.1366.
  const b = mannWhitney([1, 2, 2, 3], [2, 3, 4, 5]);
  assert.equal(b.u, 2.5);
  close(b.p, 0.1366, 1e-3);
  assert.equal(mannWhitney([1, 1], [1, 1]).p, 1);
  assert.equal(mannWhitney([5, 6, 7], [1, 2, 3]).u, 9);
});

test('Holm correction', () => {
  assert.deepEqual(holm([0.01, 0.04, 0.03]).map((p) => Number(p.toFixed(6))), [0.03, 0.06, 0.06]);
  assert.deepEqual(holm([0.5, 0.9]), [1, 1]);
});

test('compareRuns tests the base strategy against every other one and adjusts the family', async () => {
  const { compareRuns } = await import('../src/compare');
  const line = (strategy: string, lossRate: number) => ({ config: { name: 'k', strategy }, metrics: { lossRate } });
  const lines = [
    ...[0, 0.01, 0.02].map((x) => line('hybrid', x)),
    ...[0.2, 0.3, 0.25].map((x) => line('lww', x)),
    ...[0.0, 0.01, 0.02].map((x) => line('yjs', x)),
  ];
  const rows = compareRuns(lines, ['lossRate'], 'hybrid');
  assert.deepEqual(rows.map((r) => r.other), ['lww', 'yjs']);
  assert.equal(rows[0]!.u, 0);
  close(rows[1]!.p, 1);
  assert.ok(rows[0]!.pHolm >= rows[0]!.p);
});

test('countLoc skips blank lines and comments', async () => {
  const { countLoc } = await import('../src/loc');
  const src = ['/**', ' * doc', ' */', 'const a = 1; // tail', '', '// only', '/* x */ const b = 2;', 'const c = /* y */ 3;'].join('\n');
  assert.equal(countLoc(src), 3);
});
