import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/** @param {...string} args */
function run(...args) {
  return spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('tsx/cli')),
      '--tsconfig',
      'scripts/tsconfig.json',
      'scripts/rag-cache-pressure.ts',
      ...args,
    ],
    { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 30_000 },
  );
}

test('concurrent AskService waves isolate cache keys, recover and count usage only on fresh answers', () => {
  const result = run('--check');
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  // Every value is a count, a timing or a check result. No event or fixture strings.
  assert.doesNotMatch(
    result.stdout,
    /:\s*"|user|owner|actor|prompt|network|gateway|vpn|question|excerpt|sourceId|private/i,
  );
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, true);
  assert.equal(report.concurrency, 64);
  assert.equal(report.requests, 512);
  assert.equal(report.providerCalls, 7);
  assert.equal(report.usageRecords, 6);
  const { waves } = report;
  const oneCall = 42;
  assert.equal(report.estimatedTokens, 252);
  const expected = {
    cold: 1,
    warm: 0,
    isolated: 2,
    expired: 1,
    updated: 1,
    failed: 1,
    recovered: 1,
    warmAfterRecovery: 0,
  };
  assert.deepEqual(Object.keys(waves).sort(), Object.keys(expected).sort());
  for (const [name, calls] of Object.entries(expected)) {
    const wave = waves[name];
    const charged = name === 'failed' ? 0 : calls;
    assert.equal(wave.passed, true, name);
    assert.equal(wave.requests, 64, name);
    assert.equal(wave.retrievals, 64, name);
    assert.equal(wave.providerCalls, calls, name);
    assert.equal(wave.failures, name === 'failed' ? 64 : 0, name);
    assert.equal(wave.usageResponses, charged, name);
    assert.equal(wave.usageRecords, charged, name);
    assert.equal(wave.estimatedTokens, charged * oneCall, name);
    assert.deepEqual(
      wave.byStatus,
      {
        hit: calls ? 0 : 64,
        miss: calls,
        coalesced: calls ? 64 - calls : 0,
        bypass: 0,
      },
      name,
    );
    const { p50, p95 } = wave.durationMs;
    assert.ok(Number.isFinite(p50) && p50 >= 0 && Number.isFinite(p95) && p95 >= p50, name);
  }
});

test('the pressure CLI requires exactly --check and never echoes invalid arguments', () => {
  for (const args of [[], ['--check', '--check'], ['--database', 'private-address']]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--check/);
    assert.doesNotMatch(result.stderr, /private-address/);
  }
});
