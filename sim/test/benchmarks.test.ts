import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PUBLISHED, runAutomerge, runYjs, workload } from '../src/benchmarks';

test('Yjs sizes of the deterministic text benchmarks equal the published ones', () => {
  for (const name of ['B1.1', 'B1.2', 'B1.6']) {
    const m = runYjs(workload(name));
    assert.deepEqual([m.avgUpdateSize, m.docSize], PUBLISHED[name]!.yjs, name);
  }
});

test('Automerge document size is within 10% of the published one', () => {
  const m = runAutomerge(workload('B1.2'));
  const published = PUBLISHED['B1.2']!.automerge[1];
  assert.ok(Math.abs(m.docSize - published) / published < 0.1, `${m.docSize} vs ${published}`);
});
