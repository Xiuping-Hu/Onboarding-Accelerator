import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/** @param {string} [input] @param {string[]} [flags] */
function run(input, flags = ['--check']) {
  const args = [
    fileURLToPath(import.meta.resolve('tsx/cli')),
    '--tsconfig',
    'scripts/tsconfig.json',
    'scripts/rag-evaluate-cache.ts',
    ...flags,
  ];
  if (input !== undefined) args.push('--stdin');
  return spawnSync(process.execPath, args, {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    input,
    timeout: 90000,
    env: {
      ...process.env,
      DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
      TEST_DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
      EMBEDDING_PROVIDER: 'openai',
      OPENAI_API_KEY: '',
      RAG_ANSWER_CACHE_MAX_ENTRIES: '0',
    },
  });
}

test('the real ask pipeline charges only the provider calls actually made', () => {
  const result = run();
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(report).sort(), ['rows', 'summary']);
  const { summary, rows } = report;
  assert.equal(summary.cases, 12);
  assert.equal(summary.passed, 12);
  assert.equal(summary.requestsPerRun, 24);
  assert.equal(summary.baseline.providerCalls, 24);
  assert.equal(summary.cached.providerCalls, 15);
  assert.equal(summary.avoidedProviderCalls, 9);
  assert.equal(summary.usageBasis, 'local_estimate');
  assert.ok(summary.cached.estimatedTokens > 0);
  assert.ok(summary.cached.estimatedTokens < summary.baseline.estimatedTokens);
  assert.equal(rows.length, 12);
  const byId = new Map();
  for (const row of rows) {
    byId.set(row.id, row);
    assert.equal(row.passed, true, row.id);
    assert.equal(row.consistent, true);
    assert.equal(row.evidenceValid, true);
    assert.equal(row.usageValid, true);
    assert.equal(row.baseline.providerCalls, 2);
    assert.equal(row.cached.usageRecords, row.cached.providerCalls);
  }
  for (const id of ['c01', 'c02', 'c03', 'c04', 'c08', 'c09', 'c10', 'c11']) {
    assert.deepEqual(byId.get(id).states, ['miss', 'hit']);
  }
  for (const id of ['c05', 'c06', 'c07']) {
    assert.deepEqual(byId.get(id).states, ['bypass', 'bypass']);
  }
  assert.deepEqual(byId.get('c12').states, ['miss', 'coalesced']);
  assert.doesNotMatch(
    result.stdout,
    /virtual private|payroll|mentoring|salary|badge|kiosk|owner|all_users|managers|sourceId|\/api\//i,
  );
});

function examples() {
  return readFileSync(new URL('./fixtures/onboarding-vector.jsonl', import.meta.url), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
}

test('an exchange contains both replies per scenario for the uncached and cache-enabled runs', () => {
  const result = run(undefined, ['--exchange', '--check']);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const exchange = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(exchange).sort(), ['cold', 'warm']);
  const ids = Array.from({ length: 12 }, (_, i) => 'c' + String(i + 1).padStart(2, '0')).flatMap(
    (id) => [id + '-1', id + '-2'],
  );
  for (const rows of [exchange.cold, exchange.warm]) {
    assert.equal(rows.length, ids.length);
    for (const [index, row] of rows.entries()) {
      assert.equal(row.id, ids[index]);
      assert.deepEqual(Object.keys(row).sort(), ['expectedIds', 'id', 'rankedIds']);
      assert.deepEqual(row.rankedIds.toSorted(), row.expectedIds.toSorted(), row.id);
    }
    assert.deepEqual(rows[0].rankedIds, ['network-setup']);
    assert.deepEqual(rows[7].rankedIds, ['mentoring']);
    for (const i of [8, 9, 12, 13]) assert.deepEqual(rows[i].rankedIds, []);
    assert.deepEqual(rows[14].expectedIds, ['laptop-collection', 'mileage-claims']);
    assert.deepEqual(rows[14].rankedIds, ['mileage-claims', 'laptop-collection']);
    assert.deepEqual(rows[17].rankedIds, ['badge-reception']);
    assert.deepEqual(rows[18].rankedIds, ['badge-kiosk']);
    assert.deepEqual(rows[23].rankedIds, ['verification']);
  }
  assert.deepEqual(exchange.warm, exchange.cold);
  assert.doesNotMatch(
    result.stdout,
    /virtual private|actor-|all_users|managers|postgresql|kb:|\/api\/|sourceVersionId/i,
  );
});

test('the combined mode pairs a full default report with its request-level exchange', () => {
  const result = run(undefined, ['--with-exchange', '--check']);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(report).sort(), ['exchange', 'rows', 'summary']);
  const { summary, rows, exchange } = report;
  assert.equal(rows.length, 12);
  assert.equal(summary.passed, 12);
  assert.equal(summary.cached.providerCalls, 15);
  assert.equal(summary.requestsPerRun, 24);
  assert.deepEqual(Object.keys(exchange).sort(), ['cold', 'warm']);
  assert.equal(exchange.cold.length, summary.requestsPerRun);
  assert.deepEqual(exchange.warm, exchange.cold);
  for (const [index, row] of rows.entries()) {
    assert.equal(exchange.cold[2 * index].id, row.id + '-1');
    assert.equal(exchange.cold[2 * index + 1].id, row.id + '-2');
  }
  assert.deepEqual(exchange.warm[9].rankedIds, []);
  assert.deepEqual(exchange.warm[19].rankedIds, ['badge-kiosk']);
  assert.doesNotMatch(
    result.stdout,
    /virtual private|actor-|all_users|managers|postgresql|kb:|\/api\/|sourceVersionId/i,
  );
});

test('combined mode refuses custom fixtures, duplicate flags and the exchange-only flag', () => {
  const input = examples()
    .map((row) => JSON.stringify(row))
    .join('\n');
  for (const result of [
    run(input, ['--with-exchange']),
    run(undefined, ['--exchange', '--with-exchange']),
    run(undefined, ['--with-exchange', '--with-exchange']),
  ]) {
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--with-exchange/);
    assert.doesNotMatch(result.stderr, /company gateway|salary|badge/i);
  }
});

test('exchange keeps wrong labels separate from actual citations and suppresses private text', () => {
  const cases = examples();
  const item = cases.find((row) => row.id === 'vpn-short');
  item.metadata.expectedIds = 'private-label';
  item.expectedOutput = 'private-answer';
  const result = run(cases.map((row) => JSON.stringify(row)).join('\n'), ['--check', '--exchange']);
  assert.equal(result.status, 1, result.stderr);
  const { cold, warm } = JSON.parse(result.stdout);
  assert.equal(cold.length, 24);
  assert.deepEqual(cold, warm);
  for (const row of cold.slice(0, 6)) {
    assert.deepEqual(row.rankedIds, ['network-setup']);
    assert.equal(row.expectedIds.length, 1);
    assert.deepEqual(row.expectedIds, cold[0].expectedIds);
    assert.notDeepEqual(row.rankedIds, row.expectedIds);
  }
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /private-|connect to the VPN|company gateway/i,
  );
});

test('a wrong reference fails the gate without printing the question, labels or answer', () => {
  const cases = examples();
  const item = cases.find((row) => row.id === 'vpn-short');
  item.metadata.expectedIds = 'private-label';
  item.expectedOutput = 'must stay hidden';
  const result = run(cases.map((row) => JSON.stringify(row)).join('\n'));
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.summary.passed < report.summary.cases);
  assert.equal(report.rows[0].evidenceValid, false);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /private-label|must stay hidden|connect to the VPN/i,
  );
});

test('an incomplete fixture fails before publishing a partial or empty success', () => {
  const result = run('');
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.ok(result.stderr.trim().length);
});

test('duplicate exchange flags and invalid input never publish a partial exchange', () => {
  for (const result of [
    run(undefined, ['--exchange', '--exchange']),
    run('{"private-input":', ['--exchange']),
  ]) {
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private-input/);
  }
});
