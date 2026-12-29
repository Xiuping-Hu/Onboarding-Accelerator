import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

function run(...args) {
  return spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('tsx/cli')),
      '--tsconfig',
      'scripts/tsconfig.json',
      'scripts/rag-retrieval-benchmark.ts',
      ...args,
    ],
    {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 90_000,
      env: {
        ...process.env,
        DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
        TEST_DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
        EMBEDDING_PROVIDER: 'openai',
        OPENAI_API_KEY: '',
        RAG_VECTOR_ENABLED: 'false',
        RAG_CACHE_MAX_ENTRIES: '0',
      },
    },
  );
}

test('the offline benchmark checks paired rankings and actual work independently of latency', () => {
  const result = run('--check');
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.doesNotMatch(
    result.stdout,
    /network-setup|virtual private|workstation|question|excerpt|postgresql|kb:\/\//i,
  );
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, true);
  assert.equal(report.passages, 128);
  assert.equal(report.warmupPairs, 3);
  assert.equal(report.measuredPairs, 24);
  assert.deepEqual(report.checks, {
    warmup: true,
    matchingPairs: 24,
    orderedProbe: true,
    calls: true,
  });
  for (const mode of [report.disabled, report.warm]) {
    assert.equal(mode.requests, 24);
    assert.ok(Number.isFinite(mode.durationMs.p50) && mode.durationMs.p50 >= 0);
    assert.ok(Number.isFinite(mode.durationMs.p95) && mode.durationMs.p95 >= mode.durationMs.p50);
  }
  assert.deepEqual(report.disabled.calls, { embeddings: 24, rankings: 24, validations: 0 });
  assert.deepEqual(report.warm.calls, { embeddings: 0, rankings: 0, validations: 24 });
  assert.deepEqual(report.disabled.byStatus, { hit: 0, miss: 0, coalesced: 0, bypass: 24 });
  assert.deepEqual(report.warm.byStatus, { hit: 24, miss: 0, coalesced: 0, bypass: 0 });
  assert.equal(report.disabled.hitRate, null);
  assert.equal(report.warm.hitRate, 1);
});

test('an external database flag is rejected before setup and never echoed', () => {
  const result = run('--database', 'never-echo-this');
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /never-echo-this/);
});

test('agreement requires the complete expected result, physical ID order and finite scores', async (t) => {
  const unregister = register({
    tsconfig: fileURLToPath(new URL('./tsconfig.json', import.meta.url)),
  });
  t.after(unregister);
  const { matchingRankings, latencyPercentiles } = await import('./rag-retrieval-benchmark.ts');
  const first = { id: 'chunk-a', score: 0.91 };
  const second = { id: 'chunk-b', score: 0.51 };
  const baseline = [first, second];
  const expected = ['chunk-b', 'chunk-a'];
  assert.equal(matchingRankings(baseline, structuredClone(baseline), expected), true);
  assert.equal(matchingRankings(baseline, [second, first], expected), false);
  assert.equal(matchingRankings(baseline, [first, { ...second, score: 0.52 }], expected), false);
  assert.equal(matchingRankings([first], [first], expected), false);
  assert.equal(matchingRankings([first, first], [first, first], expected), false);
  assert.equal(matchingRankings([], [], []), false);
  const invalid = [{ ...first, score: NaN }, second];
  assert.equal(matchingRankings(invalid, invalid, expected), false);
  assert.deepEqual(latencyPercentiles(Array.from({ length: 24 }, (_, i) => 24 - i)), {
    p50: 12,
    p95: 23,
  });
});
