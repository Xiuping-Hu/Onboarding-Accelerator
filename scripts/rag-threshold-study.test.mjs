import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const tsconfig = fileURLToPath(new URL('./tsconfig.json', import.meta.url));
const unregister = register({ tsconfig });
test.after(unregister);
const loadStudy = () => import('./rag-threshold-study.ts');

function run(...args) {
  return spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('tsx/cli')),
      '--tsconfig',
      tsconfig,
      'scripts/rag-threshold-study.ts',
      ...args,
    ],
    {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 90000,
      env: {
        ...process.env,
        DATABASE_URL: '',
        TEST_DATABASE_URL: '',
        OPENAI_API_KEY: '',
        RAG_VECTOR_LIMIT: '1',
        RAG_VECTOR_MIN_SCORE: '1',
        EMBEDDING_PROVIDER: 'openai',
      },
    },
  );
}

test('a top-five miss is attributed to the first stage that lost the expected document', async () => {
  const { summarize } = await loadStudy();
  const ranked = ['a', 'b', 'c', 'd', 'e', 'sixth'];
  const candidates = new Map(ranked.map((id) => [id, 0.6]));
  const zero = new Map([...candidates, ['low', 0.4]]);
  const wide = new Set([...zero.keys(), 'cut']);
  const indexed = new Set([...wide, 'unmatched']);
  const row = { indexed, wide, zero, current: { candidates, ranked } };
  const sample = summarize(0.6, [
    { ...row, expected: ['absent', 'unmatched', 'cut', 'low', 'sixth'] },
    { ...row, expected: ['a', 'e'] },
    { ...row, expected: ['c'] },
    { ...row, expected: [] },
  ]);
  assert.deepEqual(sample.missesAt5, {
    missingIndex: 1,
    noMatch: 1,
    candidateLimit: 1,
    belowThreshold: 1,
    ranking: 1,
  });
  assert.equal(sample.limitDrops, 4);
  assert.equal(sample.thresholdDrops, 4);
  assert.equal(sample.hitAt1, 1);
  assert.equal(sample.hitAt3, 2);
  assert.equal(sample.hitAt5, 2);
  assert.equal(sample.compoundAt3, 0);
  assert.equal(sample.compoundAt5, 1);
  assert.equal(sample.noEvidenceEmpty, 0);
  assert.equal(sample.expectedDocuments, 8);
  assert.equal(sample.foundAt5, 3);
});

test('repeated labels, unseen evidence and inconsistent threshold results fail closed', async () => {
  const { summarize } = await loadStudy();
  const indexed = new Set(['a']);
  const zero = new Map([['a', 0.5]]);
  const row = {
    expected: ['a'],
    indexed,
    wide: indexed,
    zero,
    current: { candidates: zero, ranked: ['a'] },
  };
  assert.throws(() => summarize(0, [{ ...row, expected: ['a', 'a'] }]));
  assert.throws(() => summarize(0, [{ ...row, indexed: new Set() }]));
  assert.throws(() => summarize(0, [{ ...row, current: { candidates: zero, ranked: ['b'] } }]));
  assert.throws(() => summarize(0.51, [row]));
  assert.throws(() => summarize(0.5, [{ ...row, current: { candidates: new Map(), ranked: [] } }]));
});

test('real scoped vector runs preserve the default and intentionally lose evidence at the upper end', async () => {
  const result = run('--check');
  assert.equal(result.status, 0, result.error?.message ?? (result.stderr || result.stdout));
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.defaultMatchesZero, 14);
  const { thresholds } = report;
  const baseline = thresholds[0];
  const end = thresholds.at(-1);
  assert.equal(baseline.minScore, 0);
  assert.equal(end.minScore, 1);
  assert.ok(thresholds.length >= 5);
  for (const [i, sample] of thresholds.entries()) {
    assert.equal(sample.cases, 14);
    assert.equal(sample.withEvidence, 12);
    assert.equal(sample.expectedDocuments, 14);
    assert.equal(sample.compound, 2);
    assert.equal(sample.noEvidence, 2);
    assert.equal(sample.noEvidenceEmpty, 2);
    assert.equal(sample.missesAt5.missingIndex, 0);
    assert.equal(sample.foundAt5 + Object.values(sample.missesAt5).reduce((a, b) => a + b), 14);
    if (i) {
      assert.ok(thresholds[i - 1].minScore < sample.minScore);
      assert.ok(thresholds[i - 1].candidates >= sample.candidates);
    }
  }
  assert.equal(baseline.hitAt1, 12);
  assert.equal(baseline.hitAt3, 12);
  assert.equal(baseline.hitAt5, 12);
  assert.equal(baseline.compoundAt3, 2);
  assert.equal(baseline.compoundAt5, 2);
  assert.equal(baseline.foundAt5, 14);
  assert.equal(end.candidates, 0);
  assert.equal(end.ranked, 0);
  assert.equal(end.missesAt5.belowThreshold, 14);
  assert.ok(thresholds.slice(1, -1).some((item) => item.foundAt5 > 0 && item.foundAt5 < 14));
  assert.doesNotMatch(
    result.stdout,
    /salary|payroll|passport|badge|network|orientation|question|answer|laptop|mileage|postgres/i,
  );
  function numericOnly(value) {
    if (typeof value === 'number') return Number.isFinite(value);
    return value !== null && typeof value === 'object' && Object.values(value).every(numericOnly);
  }
  assert.ok(numericOnly(report));
  const { passesCheck } = await loadStudy();
  assert.ok(passesCheck(report));
  const weakerTrial = { ...thresholds[1], noEvidenceEmpty: 1 };
  assert.ok(
    passesCheck({ ...report, thresholds: [baseline, weakerTrial, ...thresholds.slice(2)] }),
  );
  assert.ok(!passesCheck({ ...report, defaultMatchesZero: 13 }));
  assert.ok(!passesCheck({ ...report, thresholds: thresholds.slice(1) }));
  assert.ok(!passesCheck({ ...report, thresholds: thresholds.slice(0, -1) }));
  assert.ok(
    !passesCheck({ ...report, thresholds: [{ ...baseline, hitAt1: 11 }, ...thresholds.slice(1)] }),
  );
  assert.ok(
    !passesCheck({
      ...report,
      thresholds: [...thresholds.slice(0, -1), { ...end, candidates: 1 }],
    }),
  );
  assert.ok(
    !passesCheck({
      ...report,
      thresholds: [...thresholds.slice(0, -1), { ...end, hitAt5: 1 }],
    }),
  );
});

test('unknown CLI arguments fail without echoing data or producing a report', () => {
  const result = run('--private-input');
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /private-input|postgres|error:|\.ts:/i);
});
