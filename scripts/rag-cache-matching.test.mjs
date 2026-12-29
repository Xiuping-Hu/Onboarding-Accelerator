import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const tsconfig = fileURLToPath(new URL('./tsconfig.json', import.meta.url));
const unregister = register({ tsconfig });
test.after(unregister);
const load = () => import('./rag-cache-matching.ts');
function run(args, input = '') {
  return spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('tsx/cli')),
      '--tsconfig',
      tsconfig,
      'scripts/rag-cache-matching.ts',
      ...args,
    ],
    {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 90_000,
      input,
      env: {
        ...process.env,
        DATABASE_URL: 'invalid:',
        TEST_DATABASE_URL: 'invalid:',
        OPENAI_API_KEY: '',
        EMBEDDING_PROVIDER: 'openai',
      },
    },
  );
}
const sample = (n, before, after) =>
  Array.from({ length: n }, (_, i) => ({
    id: 'private-' + i,
    expectedHit: true,
    baseline: i < before ? 'hit' : 'miss',
    current: i < after ? 'hit' : 'miss',
  }));

test('the same seven corrected decisions can round to 21.9 points or 21.9 percent with different denominators', async () => {
  const { compareDecisions } = await load();
  const points = compareDecisions(sample(32, 20, 27));
  assert.equal(points.pairs, 32);
  assert.equal(points.baseline.correct, 20);
  assert.equal(points.current.correct, 27);
  assert.equal(points.change.percentagePoints, 21.875);
  assert.equal(points.change.relativePercent, 35);
  const relative = compareDecisions(sample(40, 32, 39));
  assert.equal(relative.change.percentagePoints, 17.5);
  assert.equal(relative.change.relativePercent, 21.875);
  assert.equal(relative.improved, 7);
  assert.equal(relative.regressed, 0);
  const zero = compareDecisions(sample(4, 0, 2));
  assert.equal(zero.change.relativePercent, null);
  assert.equal(zero.baseline.precision, null);
  const noEligibleHit = compareDecisions([
    { id: 'private', expectedHit: false, baseline: 'hit', current: 'miss' },
  ]);
  assert.equal(noEligibleHit.current.recall, null);
  assert.equal(noEligibleHit.current.precision, null);
});

test('a superficially flat score cannot hide a new unsafe hit or a regression', () => {
  const examples = [
    { id: 'private-a', expectedHit: true, baseline: 'miss', current: 'hit' },
    { id: 'private-b', expectedHit: false, baseline: 'miss', current: 'hit' },
    { id: 'private-c', expectedHit: true, baseline: 'miss', current: 'miss' },
    { id: 'private-d', expectedHit: false, baseline: 'miss', current: 'miss' },
  ];
  const response = run(['--stdin', '--check'], examples.map((r) => JSON.stringify(r)).join('\n'));
  assert.equal(response.status, 1, response.stderr);
  const data = JSON.parse(response.stdout);
  assert.equal(data.passed, false);
  assert.equal(data.regressed, 1);
  assert.equal(data.improved, 1);
  assert.equal(data.change.percentagePoints, 0);
  assert.equal(data.current.correctHits, 1);
  assert.equal(data.current.correctMisses, 1);
  assert.equal(data.current.falseHits, 1);
  assert.equal(data.current.missedMatches, 1);
  assert.equal(data.current.precision, 0.5);
  assert.equal(data.current.recall, 0.5);
  assert.doesNotMatch(response.stdout + response.stderr, /private-/);
  const unchanged = run(
    ['--stdin', '--check'],
    JSON.stringify([{ id: 'private-a', expectedHit: false, baseline: 'hit', current: 'hit' }]),
  );
  assert.equal(unchanged.status, 1, unchanged.stderr);
  const unsafe = JSON.parse(unchanged.stdout);
  assert.equal(unsafe.regressed, 0);
  assert.equal(unsafe.current.falseHits, 1);
  assert.equal(unsafe.roundsTo21_9.relativePercent, null);
});

test('local paired input reports the arithmetic only and rejects missing, repeated and unpaired decisions', async () => {
  const { compareDecisions } = await load();
  const one = sample(1, 0, 1)[0];
  for (const bad of [
    [],
    [one, one],
    [{ ...one, expectedHit: 'yes' }],
    [{ ...one, baseline: 'bypass' }],
    [{ ...one, current: undefined }],
    [{ ...one, id: '' }],
    [{ ...one, prompt: 'private-question' }],
  ]) {
    assert.throws(() => compareDecisions(bad));
  }
  const result = run(['--check', '--stdin'], JSON.stringify(sample(40, 32, 39)));
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, 'paired');
  assert.equal(report.roundsTo21_9.relativePercent, true);
  assert.equal(report.roundsTo21_9.percentagePoints, false);
  assert.doesNotMatch(result.stdout, /private|prompt|generations|tokens/i);
  const bad = run(['--stdin'], '{"id":"private-path"}\n{');
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.doesNotMatch(bad.stderr, /private-|node_modules|[A-Z]:\\/i);
});

test('the production cache is compared against two prompt-only controls under identical retrieval', () => {
  const result = run(['--check']);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, 'synthetic');
  assert.equal(report.passed, true);
  assert.equal(report.usageBasis, 'local_estimate');
  assert.doesNotMatch(
    result.stdout,
    /21[._]9|equipment|kiosk|offline-|owner-|rag:|all_users|https?:|kb:/i,
  );
  const { exact, spacing, folded } = report.methods;
  assert.equal(report.pairs, 24);
  assert.deepEqual(
    [exact, spacing, folded].map(({ correctHits, correctMisses, falseHits, missedMatches }) => [
      correctHits,
      correctMisses,
      falseHits,
      missedMatches,
    ]),
    [
      [3, 12, 0, 6],
      [5, 11, 1, 4],
      [6, 10, 2, 3],
    ],
  );
  assert.ok(exact.generations > folded.generations);
  const probe = (group) => report.rows.find((item) => item.group === group);
  assert.deepEqual(probe('denied').vectorSteps, []);
  assert.equal(probe('owner').vectorSteps[0], 'hit');
  assert.equal(probe('owner').exact, 'miss');
  assert.equal(probe('repeat').vectorSteps[0], 'hit');
  assert.equal(probe('repeat').exact, 'hit');
  for (const row of report.rows.filter((item) => ['version', 'permission'].includes(item.group)))
    assert.equal(row.vectorSteps[0], 'miss');
  for (const method of Object.values(report.methods)) {
    assert.equal(method.generations, method.usageRecords);
    assert.ok(method.estimatedTokens > 0);
    assert.deepEqual(method.vector, exact.vector);
    assert.equal(
      method.verifiedVectorSteps,
      Object.values(method.vector).reduce((count, value) => count + value, 0),
    );
    assert.ok(method.vector.hit > 0 && method.vector.miss > 0);
    assert.equal(method.denied, 1);
    assert.equal(method.warmBypass, 1);
    assert.equal(method.bypass, 2);
    assert.equal(
      method.generations,
      report.pairs * 2 - method.denied - method.correctHits - method.falseHits,
    );
    assert.equal(method.decisions + method.bypass + method.denied, report.pairs);
    assert.equal(
      method.correctHits + method.falseHits + method.missedMatches + method.correctMisses,
      method.decisions,
    );
  }
  for (const label of ['qualifier', 'negation', 'permission', 'owner', 'version']) {
    const cases = report.rows.filter((item) => item.group === label);
    assert.ok(cases.length);
    for (const item of cases)
      for (const mode of ['exact', 'spacing', 'folded']) assert.equal(item[mode], 'miss');
  }
  const risky = report.rows.filter((item) => item.group === 'caseSensitive');
  assert.ok(risky.some((item) => item.folded === 'hit' && item.exact === 'miss'));
  assert.ok(
    report.rows.some(
      (item) =>
        item.group === 'literalSpacing' &&
        item.spacing === 'hit' &&
        item.folded === 'hit' &&
        item.exact === 'miss',
    ),
  );
  assert.ok(report.rows.some((item) => item.group === 'revoked' && item.exact === 'bypass'));
  assert.ok(report.rows.some((item) => item.group === 'denied' && item.exact === 'denied'));
});
