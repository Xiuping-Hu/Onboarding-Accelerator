import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const tsconfig = fileURLToPath(new URL('./tsconfig.json', import.meta.url));
const unregister = register({ tsconfig });
test.after(unregister);

// Share one loader and module graph across all scoring and diagnostics tests.
let study;
function loadStudy() {
  study ??= import('./rag-passage-study.ts');
  return study;
}

function run(...args) {
  return spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('tsx/cli')),
      '--tsconfig',
      tsconfig,
      'scripts/rag-passage-study.ts',
      ...args,
    ],
    {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 90000,
      env: {
        ...process.env,
        DATABASE_URL: 'invalid:',
        TEST_DATABASE_URL: 'invalid:',
        OPENAI_API_KEY: '',
        EMBEDDING_PROVIDER: 'openai',
        RAG_VECTOR_LIMIT: '1',
        RAG_VECTOR_MIN_SCORE: '1',
      },
    },
  );
}

test('exact physical passage scoring rejects a sibling even with the same heading and document', async () => {
  const { scorePassages } = await loadStudy();
  const index = new Map([
    ['a', 'one'],
    ['b', 'one'],
    ['c', 'two'],
    ['d', 'two'],
    ['e', 'two'],
    ['f', 'two'],
  ]);
  const report = scorePassages(index, [
    { expected: ['b'], ranked: ['a', 'c', 'd', 'b'] },
    { expected: ['a', 'b'], ranked: ['b', 'c', 'a'] },
    { expected: ['f'], ranked: ['a', 'b', 'c', 'd', 'e', 'f'] },
    { expected: [], ranked: [] },
    { expected: [], ranked: ['e'] },
  ]);
  assert.deepEqual(report.at1, { hit: 1, found: 1, compoundComplete: 0, wrongSectionOnly: 1 });
  assert.deepEqual(report.at3, { hit: 1, found: 2, compoundComplete: 1, wrongSectionOnly: 2 });
  assert.deepEqual(report.at5, { hit: 2, found: 3, compoundComplete: 1, wrongSectionOnly: 1 });
  assert.equal(report.references, 4);
  assert.equal(report.noEvidence, 2);
  assert.equal(report.noEvidenceEmpty, 1);
});

test('unknown or repeated physical IDs cannot fabricate a passage match', async () => {
  const { scorePassages } = await loadStudy();
  const index = new Map([['live', 'book']]);
  for (const row of [
    { expected: ['live'], ranked: ['old'] },
    { expected: ['old'], ranked: [] },
    { expected: ['live', 'live'], ranked: [] },
    { expected: [], ranked: ['live', 'live'] },
  ]) {
    assert.throws(() => scorePassages(index, [row]));
  }
});

test('offline runs distinguish empty, incomplete and unconditional vector search with actual costs', async () => {
  const result = run('--check');
  assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.doesNotMatch(
    result.stdout,
    /badge|voucher|offline-|rag:|locker|https?:|kb:|questionText/i,
  );
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, true);
  assert.equal(Object.hasOwn(report, 'diagnostics'), false);
  assert.equal(report.localDocuments, 2);
  assert.equal(report.documents, 4);
  const { localOnly, onEmpty, onMissingPart, always } = report.policies;
  assert.deepEqual(
    [localOnly, onEmpty, onMissingPart, always].map(({ calls }) => [
      calls.localQueries,
      calls.vectorQuestions,
      calls.embeddings,
      calls.rankings,
    ]),
    [
      [36, 0, 0, 0],
      [36, 7, 15, 15],
      [36, 9, 21, 21],
      [36, 16, 36, 36],
    ],
  );
  assert.equal(localOnly.calls.vectorQuestions, 0);
  assert.equal(localOnly.calls.rankings, 0);
  assert.ok(localOnly.at1.wrongSectionOnly > 0);
  assert.ok(localOnly.at3.wrongSectionOnly > localOnly.at5.wrongSectionOnly);
  assert.ok(localOnly.at3.found < localOnly.at5.found);
  assert.ok(onEmpty.calls.vectorQuestions > 0);
  assert.ok(onMissingPart.calls.vectorQuestions > onEmpty.calls.vectorQuestions);
  assert.ok(onMissingPart.calls.vectorQuestions < always.calls.vectorQuestions);
  assert.ok(onMissingPart.at5.compoundComplete > onEmpty.at5.compoundComplete);
  assert.equal(always.calls.vectorQuestions, always.cases);
  assert.equal(always.at5.found, always.references);
  assert.equal(onMissingPart.at5.found, always.at5.found);
  for (const row of Object.values(report.policies)) {
    assert.equal(row.cases, 16);
    assert.equal(row.compound, 4);
    assert.equal(row.references, 18);
    assert.equal(row.noEvidence, 2);
    assert.equal(row.noEvidenceEmpty, 2);
    assert.equal(row.calls.embeddings, row.calls.rankings);
    assert.ok(row.calls.rankings >= row.calls.vectorQuestions);
    assert.ok(row.at1.found <= row.at3.found && row.at3.found <= row.at5.found);
  }
  const { passesCheck } = await loadStudy();
  for (const mutate of [
    (policy) => policy.always.at5.found--,
    (policy) => policy.onMissingPart.calls.embeddings--,
    (policy) => {
      policy.onMissingPart.calls.embeddings++;
      policy.onMissingPart.calls.rankings++;
    },
    (policy) => (policy.localOnly.at3.wrongSectionOnly = 0),
    (policy) => policy.onEmpty.noEvidenceEmpty--,
  ]) {
    const broken = structuredClone(report);
    mutate(broken.policies);
    assert.equal(passesCheck(broken), false);
  }
});

test('unknown input cannot change the offline dataset or publish a partial report', () => {
  const result = run('--database=private-marker');
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /private-marker/);
});

test('diagnostics preserve policy costs, compare real vector rankings and trace each required passage', async () => {
  const result = run('--diagnose', '--check');
  assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
  assert.doesNotMatch(
    result.stdout,
    /badge|voucher|offline-|rag:|locker|https?:|kb:|questionText/i,
  );
  const report = JSON.parse(result.stdout);
  const { diagnostics, policies, passed } = report;
  assert.equal(passed, true);
  assert.equal(diagnostics.calls.rankings, 72);
  assert.equal(diagnostics.calls.embeddings, 72);
  assert.equal(diagnostics.stableQueries, 36);
  assert.ok(diagnostics.sameDocumentTies > 0);
  assert.ok(diagnostics.repeatedPassages > 0);
  assert.equal(policies.always.calls.rankings, 36);
  assert.equal(diagnostics.rows.length, 72);
  for (const [policy, counts] of Object.entries(policies)) {
    const rows = diagnostics.rows.filter((row) => row.policy === policy);
    assert.equal(new Set(rows.map((row) => row.question + row.passage)).size, 18);
    assert.equal(new Set(rows.map((row) => row.question)).size, 14);
    for (const k of [1, 3, 5]) {
      assert.equal(
        rows.filter((row) => row.rank !== null && row.rank <= k).length,
        counts['at' + k].found,
      );
    }
    assert.equal(rows.filter((row) => row.missAt5).length, 18 - counts.at5.found);
    const sameBook = rows.filter((row) => row.question === 'q11');
    assert.equal(new Set(sameBook.map((row) => row.passage)).size, 2);
    assert.ok(sameBook.every((row) => row.copies >= 2 && row.rank <= 5 && row.rank > 0));
  }
  const sibling = diagnostics.rows.find(
    (row) => row.question === 'q02' && row.policy === 'localOnly',
  );
  assert.equal(sibling.rank, 4);
  assert.equal(sibling.siblingRank, 1);
  assert.equal(sibling.missAt5, null);
  const missed = diagnostics.rows.filter((row) => row.missAt5);
  assert.equal(missed.length, 10);
  assert.ok(missed.every((row) => row.missAt5 === 'vectorSkipped'));
  const { passesCheck } = await loadStudy();
  const original = missed[0].missAt5;
  missed[0].missAt5 = 'missingIndex';
  assert.equal(passesCheck(report), false);
  missed[0].missAt5 = original;
  sibling.rank = 1;
  assert.equal(passesCheck(report), false);
});

test('candidate loss diagnoses use actual merger behavior for identical copies and distinct siblings', async () => {
  const { diagnosePassage } = await loadStudy();
  const make = (id, excerpt, score) => ({
    id,
    excerpt,
    score,
    title: 'Book',
    sourceType: 'knowledge_base',
    metadata: { documentKey: 'book', sectionKey: 'shared', embeddingProfile: 'local:test' },
  });
  const repeat = make('repeat', 'File a travel claim', 0.8);
  const target = make('target', 'File a travel claim', 0.6);
  const sibling = make('sibling', 'Request a travel receipt', 0.7);
  const unrelated = make('unrelated', 'Check the calendar', 0.5);
  const other = Array.from({ length: 6 }, (_, i) => make('other' + i, 'Travel option ' + i, 0.9));
  const sources = [repeat, target, sibling, unrelated, ...other];
  const index = new Map(sources.map((source) => [source.id, 'book']));
  const diagnose = (id, candidates = sources, wide = new Set(index.keys())) =>
    diagnosePassage('travel', id, index, candidates, wide, new Set());
  assert.equal(diagnose('target').missAt5, 'ranking');
  assert.equal(diagnose('target').detail, 'duplicatePassage');
  assert.equal(diagnose('unrelated').detail, 'filtered');
  assert.equal(diagnose('sibling').detail, 'outsideWindow');
  assert.equal(diagnose('repeat', [repeat, repeat, sibling]).rank, 1);
  assert.equal(diagnose('sibling', [repeat, repeat, sibling]).rank, 2);
  assert.equal(diagnose('target', [sibling]).missAt5, 'candidateLimit');
  assert.equal(diagnose('target', [sibling], new Set(['sibling'])).missAt5, 'noMatch');
  assert.equal(diagnose('absent').missAt5, 'missingIndex');
});
