import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

// Neither a host session nor a network socket participates in this comparison.
const guard = String.raw`
import fs from 'node:fs'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
for (const [api, methods] of [[fs, ['readFile','readFileSync','open','openSync','createReadStream']], [fs.promises, ['readFile','open']]]) {
  for (const method of methods) {
    const original = api[method]
    api[method] = function(file,...args) {
      if (/(?:^|[\\/])\.env(?:\.|$)/i.test(String(file))) throw Error('Environment files disabled')
      return original.call(this,file,...args)
    }
  }
}
const offline = () => { throw Error('No external I/O') }
net.Socket.prototype.connect = net.Server.prototype.listen = globalThis.fetch = offline
syncBuiltinESMExports()
`;

test('paired SDK request latency preserves identity, citations and withdrawal with both cache modes', (t) => {
  const env = Object.fromEntries(
    ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR'].flatMap((name) =>
      process.env[name] ? [[name, process.env[name]]] : [],
    ),
  );
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'data:text/javascript;base64,' + Buffer.from(guard).toString('base64'),
      '--import',
      'tsx',
      'scripts/ask-response-comparison.ts',
      '--check',
    ],
    {
      cwd: new URL('../', import.meta.url),
      env: { ...env, TSX_TSCONFIG_PATH: 'scripts/tsconfig.json', TSX_DISABLE_CACHE: '1' },
      encoding: 'utf8',
      timeout: 90_000,
    },
  );
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.pairs, 12);
  assert.equal(report.warmupPairs, 2);
  assert.equal(report.concurrency, 16);
  assert.deepEqual(report.first, { off: 6, on: 6 });
  assert.deepEqual(report.probes, { anonymousDenied: 2, withdrawn: 4 });
  assert.deepEqual(Object.keys(report.waves), ['cold', 'warm', 'secondUser']);
  for (const [phase, pair] of Object.entries(report.waves)) {
    for (const mode of ['off', 'on']) {
      const wave = pair[mode];
      assert.equal(wave.requests, 192);
      assert.equal(wave.authenticated, 192);
      assert.ok(wave.sqlReads >= wave.requests);
      assert.equal(wave.providerCalls, mode === 'off' ? 192 : phase === 'warm' ? 0 : 12);
      assert.equal(wave.bypass, mode === 'off' ? 192 : 0);
      assert.equal(wave.miss, mode === 'on' ? wave.providerCalls : 0);
      assert.equal(wave.hit + wave.coalesced + wave.miss + wave.bypass, wave.requests);
      assert.ok(Number.isFinite(wave.p50) && wave.p50 >= 0);
      assert.ok(Number.isFinite(wave.p95) && wave.p95 >= wave.p50);
    }
    assert.ok(pair.on.embeddings < pair.off.embeddings);
    assert.ok(pair.p95LowerPairs >= 0 && pair.p95LowerPairs <= report.pairs);
    assert.equal(pair.p50DeltaMs, Number((pair.on.p50 - pair.off.p50).toFixed(3)));
    assert.equal(pair.p95DeltaMs, Number((pair.on.p95 - pair.off.p95).toFixed(3)));
  }
  t.diagnostic(JSON.stringify(report));
});
