import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const tsconfig = fileURLToPath(new URL('./tsconfig.json', import.meta.url));
const unregister = register({ tsconfig });
test.after(unregister);
const load = () => import('./rag-passage-export.ts');
const target = 'private-target';
const row = {
  id: 'private-question',
  expectedIds: [target],
  rankedIds: [],
  indexedIds: [target],
  unit: 'passage',
};
const input = (records) => records.map((record) => JSON.stringify(record)).join('\n');
const run = (data, ...args) =>
  spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('tsx/cli')),
      '--tsconfig',
      tsconfig,
      'scripts/rag-passage-study.ts',
      '--stdin',
      ...args,
    ],
    {
      cwd: new URL('../', import.meta.url),
      input: data,
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, DATABASE_URL: 'bad:', TEST_DATABASE_URL: 'bad:', OPENAI_API_KEY: '' },
    },
  );

test('authorized exports keep existing retrieval arrays, annotated JSONL, and no-answer cases private', () => {
  const cases = [
    {
      id: 'private-one',
      expectedIds: ['private-p'],
      rankedIds: ['private-p'],
      indexedIds: ['private-p'],
    },
    {
      id: 'private-two',
      metadata: { expectedIds: 'private-a, private-b' },
      input: { question: 'private-text' },
      expectedOutput: 'private-answer',
      rankedIds: ['private-a', 'private-b'],
      unit: 'passage',
    },
    { id: 'private-three', expectedIds: [], rankedIds: [] },
  ];
  const baseline = run(JSON.stringify(cases), '--check');
  const detailed = run('\uFEFF' + input(cases), '--diagnose', '--check');
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.equal(detailed.status, 0, detailed.stderr);
  assert.doesNotMatch(detailed.stdout + baseline.stdout, /private|questionText|file:|https?:/i);
  const { diagnostics, ...summary } = JSON.parse(detailed.stdout);
  assert.deepEqual(summary, JSON.parse(baseline.stdout));
  assert.equal(summary.references, 3);
  assert.deepEqual(summary.units, { passage: 1, document: 0, unspecified: 2 });
  assert.equal(summary.at5.found, 3);
  assert.equal(summary.noEvidenceEmpty, 1);
  assert.equal(diagnostics.questions.length, 3);
  assert.deepEqual(
    diagnostics.rows.map((r) => r.unit),
    ['unspecified', 'passage', 'passage'],
  );
  assert.equal(diagnostics.questions[2].status, 'empty');
});

test('absence in a scoped snapshot needs separate authorization and completeness evidence', async () => {
  const { exportReport } = await load();
  const records = [
    { ...row, indexedIds: [] },
    { ...row, indexedIds: [], trace: { indexComplete: true } },
    { ...row, indexedIds: [], trace: { authorizedIds: [target] } },
    { ...row, indexedIds: [], trace: { authorizedIds: [target], indexComplete: true } },
    { ...row, indexedIds: [], trace: { restrictedIds: [target] } },
    { ...row, trace: { vectorSearched: false, wideIds: [] } },
    { ...row, trace: { vectorSearched: false, wideIds: [], skippedVectorIds: [target] } },
    { ...row, trace: { vectorSearched: true, wideIds: [] } },
    { ...row, trace: { wideIds: [target], zeroIds: [] } },
    { ...row, trace: { zeroIds: [target], candidateIds: [] } },
    { ...row, trace: { candidateIds: [target] } },
  ].map((record, i) => ({ ...record, id: 'private-' + i }));
  const report = exportReport(input(records), true);
  assert.equal(report.passed, false);
  assert.deepEqual(
    report.diagnostics.rows.map((r) => r.missAt5),
    [
      'insufficientEvidence',
      'insufficientEvidence',
      'insufficientEvidence',
      'missingIndex',
      'restricted',
      'insufficientEvidence',
      'vectorSkipped',
      'noMatch',
      'candidateLimit',
      'belowThreshold',
      'insufficientEvidence',
    ],
  );
  assert.equal(
    Object.values(report.missesAt5).reduce((n, count) => n + count),
    records.length,
  );
  assert.doesNotMatch(JSON.stringify(report), /private-/);
});

test('a tied sibling is observable but only a recorded exclusion explains a missing candidate', async () => {
  const { exportReport } = await load();
  const rankedIds = ['a', 'b', 'c', 'd', 'e', target];
  const indexedIds = [...rankedIds, 'other'];
  const passages = [
    { id: 'e', documentKey: 'private-manual', headingKey: 'private-heading', rankScore: 0.8 },
    { id: target, documentKey: 'private-manual', headingKey: 'private-heading', rankScore: 0.8 },
  ];
  const source = { ...row, indexedIds, rankedIds, trace: { passages } };
  const cases = [
    source,
    { ...source, id: 'two', rankedIds: ['a', 'b', 'c', 'd', 'e'] },
    {
      ...source,
      id: 'three',
      rankedIds: ['e'],
      trace: { candidateIds: ['e', target], deduplicated: [{ id: target, keptId: 'e' }] },
    },
    {
      ...source,
      id: 'four',
      rankedIds: [],
      trace: { candidateIds: [target], filteredIds: [target] },
    },
    { ...source, id: 'five', rankedIds: ['a', 'a', 'b', 'c', 'd', target], trace: {} },
    { ...source, id: 'six', expectedIds: ['e', target] },
  ];
  const report = exportReport(input(cases), true);
  const [late, unknown, duplicate, filtered, repeats] = report.diagnostics.rows;
  assert.equal(late.rank, 6);
  assert.equal(late.missAt5, 'ranking');
  assert.equal(late.detail, 'outsideWindow');
  assert.equal(late.siblingRank, 5);
  assert.equal(late.sameHeading, true);
  assert.equal(late.sameHeadingRank, 5);
  assert.equal(late.tiedAt5, true);
  assert.equal(unknown.missAt5, 'insufficientEvidence');
  assert.equal(unknown.tiedAt5, null);
  assert.equal(duplicate.detail, 'duplicatePassage');
  assert.equal(filtered.detail, 'filtered');
  assert.equal(repeats.rank, 6);
  assert.equal(repeats.sameHeading, null);
  assert.equal(report.diagnostics.questions[4].repeatedAt5, 1);
  assert.equal(report.diagnostics.questions[5].status, 'partial');
  assert.equal(report.at5.compoundComplete, 0);
  assert.doesNotMatch(JSON.stringify(report), /private-/);
});

test('document-only IDs never imply a sibling and a different heading cannot hide a later equal heading', async () => {
  const { exportReport } = await load();
  const trace = {
    passages: [
      { id: 'one', documentKey: 'private-doc', headingKey: 'alpha' },
      { id: 'two', documentKey: 'private-doc', headingKey: 'beta' },
      { id: target, documentKey: 'private-doc', headingKey: 'beta' },
    ],
  };
  const item = { ...row, rankedIds: ['one', 'two'], indexedIds: ['one', 'two', target], trace };
  const report = exportReport(input([item, { ...item, id: 'docs', unit: 'document' }]), true);
  const [passage, document] = report.diagnostics.rows;
  assert.equal(passage.siblingRank, 1);
  assert.equal(passage.sameHeadingRank, 2);
  assert.equal(passage.sameHeading, true);
  assert.equal(passage.missAt5, 'insufficientEvidence');
  assert.equal(document.sameHeading, null);
  assert.equal(document.siblingRank, null);
  assert.equal(document.sameHeadingRank, null);
  assert.equal(report.at5.wrongSectionOnly, 1);
});

test('check fails on both missing references and evidence returned for an unsupported question', () => {
  const result = run(
    input([row, { id: 'private-unsupported', expectedIds: [], rankedIds: ['private-result'] }]),
    '--check',
    '--diagnose',
  );
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, false);
  assert.equal(report.diagnostics.questions[1].status, 'unexpectedEvidence');
  assert.doesNotMatch(result.stdout + result.stderr, /private-/);
});

test('contradictory, repeated, blank or incomplete evidence never passes as an empty success', async () => {
  const { exportReport } = await load();
  for (const invalid of [
    '',
    '[]',
    'null',
    input([row, row]),
    input([{ ...row, rankedIds: undefined }]),
    input([{ ...row, expectedIds: [target, target] }]),
    input([{ ...row, metadata: { expectedIds: 'different' } }]),
    input([{ ...row, trace: { restrictedIds: [target] } }]),
    input([{ ...row, rankedIds: [target], indexedIds: [] }]),
    input([{ ...row, trace: { candidateIds: [target], zeroIds: [] } }]),
    input([{ ...row, trace: { vectorSearched: true, skippedVectorIds: [target] } }]),
    input([{ ...row, trace: { deduplicated: [{ id: target, keptId: 'unseen' }] } }]),
    input([{ ...row, trace: { passages: [{ id: 'unknown', documentKey: 'private-key' }] } }]),
    input([{ ...row, trace: { indexComplete: true }, indexedIds: undefined }]),
    input([{ ...row, missAt5: 'missingIndex' }]),
  ])
    assert.throws(() => exportReport(invalid, true));
  const rejected = run(input([row]) + '\n{"id":"file:///private-user/data"}', '--diagnose');
  assert.equal(rejected.status, 2);
  assert.equal(rejected.stdout, '');
  assert.doesNotMatch(rejected.stderr, /private|file:|node_modules|[A-Z]:\\/i);
});
