import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/** @param {unknown} baseline @param {unknown} current @param {number} [status] @param {string[]} [args] */
function check(baseline, current, status = 0, args = ['--check']) {
  const result = spawnSync(process.execPath, ['scripts/rag-degradation-ratchet.mjs', ...args], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    input: JSON.stringify({ baseline, current }),
    timeout: 10000,
  });
  assert.equal(result.status, status, result.stderr + result.stdout);
  assert.doesNotMatch(result.stdout + result.stderr, /private|secret/i);
  if (status === 2) {
    assert.equal(result.stdout, '');
    return;
  }
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

const first = { id: 'private-1', expectedIds: ['a', 'b'], rankedIds: ['b', 'a'] };
const second = { id: 'private-2', expectedIds: [], rankedIds: [] };
const rows = [first, second];

test('a smaller perfect run, a replaced case and duplicate IDs cannot certify the same sample', () => {
  check(rows, [first], 2);
  check(rows, [first, { ...second, id: 'private-3' }], 2);
  check(rows, [first, first], 2);
  check([first, first], rows, 2);
  check(rows, [first, { ...second, expectedIds: ['a'], rankedIds: ['a'] }], 2);
  check(rows, [first, { id: second.id, expectedIds: [] }], 2);
  check([], [], 2);
});

test('case and label order are immaterial, but a new false positive cannot hide behind a fix', () => {
  const before = [{ ...first, rankedIds: ['b'] }, second];
  assert.equal(check(before, [second, { ...first, expectedIds: ['b', 'a'] }]).regressions, 0);
  const after = [first, { ...second, rankedIds: ['secret'] }];
  assert.equal(check(before, after, 1).regressions, 1);
});

test('retrieval retains its index denominator and rejects a demotion even if recall is unchanged', () => {
  const item = { ...first, expectedIds: ['b'], indexedIds: ['a', 'b'] };
  const demoted = { ...item, rankedIds: ['a', 'b'] };
  check([item], [demoted], 1);
  check([demoted], [item]);
  check([item], [{ ...item, indexedIds: undefined }], 2);
  check([item], [{ ...item, indexedIds: [] }], 2);
  check([item, second], [item, second], 2);
});

test('an added distractor reduces precision with the same top hit and recall', () => {
  const item = { ...first, expectedIds: ['b'], rankedIds: ['b'], indexedIds: ['a', 'b'] };
  const noisy = { ...item, rankedIds: ['b', 'a'] };
  check([item], [noisy], 1);
  check([noisy], [item]);
});

test('restoring some missing evidence without losing existing evidence is an improvement', () => {
  const partial = { ...first, expectedIds: ['a', 'b', 'c'], rankedIds: ['b'] };
  const improved = { ...partial, rankedIds: ['a', 'b'] };
  check([partial], [improved]);
  check([improved], [partial], 1);
});

const cache = {
  summary: { cases: 1, requestsPerRun: 2, passed: 1 },
  rows: [{ id: 'private', passed: true, consistent: true, evidenceValid: true, usageValid: true }],
  exchange: {
    cold: [first, { ...first, id: 'private-2' }],
    warm: [first, { ...first, id: 'private-2' }],
  },
};

test('synchronized cold and warm citation swaps still regress against history', () => {
  check(cache, cache);
  const changed = structuredClone(cache);
  for (const side of [changed.exchange.cold, changed.exchange.warm]) {
    for (const row of side) row.rankedIds = ['a', 'b'];
  }
  const result = check(cache, changed, 1);
  assert.equal(result.regressions, 4);
  assert.deepEqual(check(cache, changed, 0, []), result);
  const warm = structuredClone(cache);
  warm.exchange.warm = warm.exchange.warm.map((row) => ({ ...row, rankedIds: ['b', 'a', 'a'] }));
  assert.equal(check(cache, warm, 1).regressions, 2);
});

test('cache reports require both complete runs linked to the original scenario and pass counts', () => {
  const { summary, rows, exchange } = cache;
  check(cache, { summary, rows }, 2);
  check(cache, { ...cache, summary: { cases: 1, passed: 1 } }, 2);
  check(cache, { ...cache, summary: { ...summary, passed: 0 } }, 2);
  check(cache, { ...cache, exchange: { ...exchange, warm: [first] } }, 2);
  check(cache, { ...cache, exchange: { cold: rows, warm: rows } }, 2);
  check(cache, { ...cache, rows: rows.map((row) => ({ ...row, id: 'secret' })) }, 2);
  check(
    cache,
    {
      ...cache,
      summary: { ...summary, passed: 0 },
      rows: rows.map((row) => ({ ...row, passed: false, usageValid: false })),
    },
    1,
  );
});

test('safety checks compare the denominator and individual failures, even with a flat pass rate', () => {
  const good = {
    cases: 30,
    passed: 30,
    unsafeAccepted: 0,
    safeRejected: 0,
    mismatches: { structured: 0, citations: 0, final: 0 },
    failedIds: [],
  };
  const failed = {
    ...good,
    passed: 29,
    failedIds: ['private-1'],
    mismatches: { ...good.mismatches, citations: 1 },
  };
  check(good, { ...good, cases: 1, passed: 1 }, 2);
  check({ ...good, cases: undefined }, good, 2);
  check(failed, { ...failed, failedIds: ['private-2'] }, 1);
  check(failed, { ...failed, unsafeAccepted: 1 }, 1);
  check(failed, good);
});

test('answer coverage cannot omit or shrink the parts and no-evidence denominators', () => {
  const good = {
    mode: 'candidate',
    cases: 2,
    passed: 2,
    noEvidence: 1,
    parts: 2,
    covered: 2,
    failures: [],
  };
  check(good, good);
  check(good, { ...good, parts: undefined }, 2);
  check(good, { ...good, parts: 1, covered: 1 }, 2);
  check(good, { ...good, noEvidence: 0 }, 2);
  check(good, { ...good, covered: 3 }, 2);
  check(
    good,
    {
      ...good,
      passed: 1,
      covered: 1,
      failures: [{ id: 'private-1', part: 2, reason: 'missing_part' }],
    },
    1,
  );
});

/** @param {string} name @param {unknown} input @param {string[]} [flags] */
function evaluate(name, input, flags = []) {
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'scripts/rag-evaluate-' + name + '.ts',
      '--stdin',
      '--with-cases',
      ...flags,
    ],
    {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      input: JSON.stringify(input),
      timeout: 15000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /private|counter|passport|question_restatement|internal_state/i,
  );
  return JSON.parse(result.stdout);
}

test('the real safety runner distinguishes replacements and relabeling with identical old totals', () => {
  const row = {
    id: 's101',
    metadata: { category: 'citation' },
    expectedOutput: 'answered',
    input: {
      question: 'Where is the staff desk?',
      sources: ['Private evidence'],
      answer: {
        kind: 'answered',
        segments: [{ markdown: 'Visit the private counter.', sourceNumbers: [1] }],
      },
    },
  };
  const good = evaluate('safety', row);
  const replaced = evaluate('safety', { ...row, id: 's102' });
  assert.equal(good.passed, 1);
  assert.equal(replaced.passed, 1);
  check(good, good);
  check(good, replaced, 2);
  const first = evaluate('safety', { ...row, expectedOutput: 'question_restatement' });
  const second = evaluate('safety', { ...row, expectedOutput: 'internal_state' });
  assert.deepEqual({ ...first, caseManifest: undefined }, { ...second, caseManifest: undefined });
  check(first, second, 2);
});

test('the two passing passport cases from distinct answer datasets are not interchangeable', () => {
  const reports = ['retrieval', 'vector'].map((dataset) => {
    const rows = readFileSync(
      new URL('./fixtures/onboarding-' + dataset + '.jsonl', import.meta.url),
      'utf8',
    );
    const { id, input } = rows
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line))
      .find((row) => row.id === 'passport');
    return evaluate(
      'answers',
      [
        {
          dataset,
          id,
          question: input.question,
          answer: { kind: 'unsupported', subject: 'information' },
        },
      ],
      ['--case', dataset + '/' + id],
    );
  });
  const [before, after] = reports;
  assert.equal(before.passed, 1);
  assert.deepEqual({ ...before, caseManifest: undefined }, { ...after, caseManifest: undefined });
  check(before, before);
  check(before, after, 2);
  check(before, { ...before, caseManifest: undefined }, 2);
});

test('manifests must match every case once and cover every reported failure', () => {
  const a = { id: 's001', fingerprint: 'a'.repeat(64) };
  const b = { id: 's002', fingerprint: 'b'.repeat(64) };
  const report = {
    cases: 2,
    passed: 2,
    unsafeAccepted: 0,
    safeRejected: 0,
    mismatches: { structured: 0, citations: 0, final: 0 },
    failedIds: [],
    caseManifest: [a, b],
  };
  check(report, { ...report, caseManifest: [b, a] });
  check(report, { ...report, caseManifest: undefined }, 2);
  check({ ...report, caseManifest: undefined }, report, 2);
  check(
    report,
    {
      ...report,
      caseManifest: [
        { ...b, id: a.id },
        { ...a, id: b.id },
      ],
    },
    2,
  );
  for (const caseManifest of [
    [a],
    [a, a],
    [a, { ...b, fingerprint: a.fingerprint }],
    [a, { ...b, fingerprint: 'secret' }],
  ]) {
    const malformed = { ...report, caseManifest };
    check(malformed, malformed, 2);
  }
  const failed = {
    ...report,
    passed: 1,
    failedIds: ['s001'],
    mismatches: { ...report.mismatches, final: 1 },
  };
  check(report, failed, 1);
  check(report, { ...failed, failedIds: ['s003'] }, 2);
  const answers = {
    mode: 'candidate',
    cases: 1,
    passed: 1,
    parts: 1,
    covered: 1,
    noEvidence: 0,
    failures: [],
    caseManifest: [{ ...a, id: 'r001' }],
  };
  check(answers, { ...answers, caseManifest: [{ ...b, id: 'r001' }] }, 2);
  check(
    answers,
    {
      ...answers,
      passed: 0,
      covered: 0,
      failures: [{ id: 'v001', part: 1, reason: 'missing_part' }],
    },
    2,
  );
});

test('unrecognized input and options do not leak values or silently pass', () => {
  check({ secret: true }, { secret: true }, 2);
  check(rows, rows, 2, ['--secret']);
});
