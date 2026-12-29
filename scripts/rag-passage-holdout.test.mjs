import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tsImport } from 'tsx/esm/api';

const tsconfig = fileURLToPath(new URL('./tsconfig.json', import.meta.url));
function run(...flags) {
  return spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('tsx/cli')),
      '--tsconfig',
      tsconfig,
      'scripts/rag-passage-holdout.ts',
      ...flags,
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
        RAG_VECTOR_MIN_SCORE: '1',
        RAG_VECTOR_LIMIT: '1',
      },
    },
  );
}

test('the focused branch needs support in a single local body for each part, independently of labels', async () => {
  const { focusedQueries } = await tsImport('./rag-passage-holdout.ts', {
    parentURL: import.meta.url,
    tsconfig,
  });
  const query = 'Where do I request a bicycle and where do I repair a bicycle?';
  assert.deepEqual(focusedQueries(query, ['Request a bicycle from shipping.']), [
    'where do I repair a bicycle',
  ]);
  assert.deepEqual(
    focusedQueries(query, ['Request a bicycle from shipping.', 'Repair a bicycle at the depot.']),
    [],
  );
  assert.deepEqual(
    focusedQueries(query, ['Request a bicycle from shipping.', 'Repair a printer.']),
    ['where do I repair a bicycle'],
  );
  assert.deepEqual(
    focusedQueries('How do I activate MFA?', [
      'Activate multi factor authentication at the kiosk.',
    ]),
    [],
  );
  assert.deepEqual(focusedQueries('How do I activate MFA?', []), ['How do I activate MFA?']);
  // A lexical routing rule cannot recognize a prohibition. Preserve this
  // counterexample outside the held-out metrics when documenting its limits.
  assert.deepEqual(
    focusedQueries('Where do I collect a projector?', ['Do not collect a projector here.']),
    [],
  );
  assert.ok(
    focusedQueries('Where do I book a room? How do I register a guest? Where is parking?', [])
      .length <= 3,
  );
});

test('a different instruction sharing a title cannot be counted as the required passage or as both answers', () => {
  const result = run('--check');
  assert.equal(
    result.status,
    0,
    result.error?.message ?? result.stderr + result.stdout.slice(0, 850),
  );
  assert.equal(result.stderr, '');
  assert.doesNotMatch(
    result.stdout,
    /projector|parking|telescope|caller|offline-|rag:|https?:|kb:|questionText|excerpt|[a-z]:\\/i,
  );
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, true);
  const { onMissingPart, always, focused } = report.policies;
  for (const [name, policy] of Object.entries(report.policies)) {
    assert.equal(policy.cases, 20);
    assert.equal(policy.references, 25);
    assert.equal(policy.compound, 7);
    assert.equal(policy.noEvidenceEmpty, 2);
    assert.equal(policy.calls.embeddings, policy.calls.rankings);
    const rows = report.rows.filter((r) => r.policy === name);
    assert.equal(rows.length, 25);
    assert.equal(new Set(rows.map((r) => r.question + ':' + r.part)).size, 25);
    assert.equal(rows.filter((r) => r.missAt5 === null).length, policy.at5.found);
    for (const r of rows) assert.equal(r.missAt5 === null, !!r.rank && r.rank <= 5);
  }
  assert.ok(focused.calls.rankings <= onMissingPart.calls.rankings);
  assert.ok(focused.calls.rankings < always.calls.rankings);
  assert.ok(focused.at5.compoundComplete > onMissingPart.at5.compoundComplete);
  assert.ok(focused.at5.found >= 23);
  assert.ok(focused.at3.found >= 22);
  assert.equal(focused.at5.found, always.at5.found);
  assert.equal(report.vsAlways.lost, 0);
  assert.ok(report.vsMissingPart.gained > 0);
  assert.equal(report.vsMissingPart.lost, 0);
  const lookup = (policy, question, part = 1) =>
    report.rows.find((r) => r.policy === policy && r.question === question && r.part === part);
  for (const id of ['h07', 'h08']) {
    assert.equal(lookup('onMissingPart', id).missAt5, null);
    const masked = lookup('onMissingPart', id, 2);
    assert.equal(masked.missAt5, 'vectorSkipped');
    assert.equal(masked.otherPartIn5, true);
    assert.ok(masked.sameTitleRank > 0);
    assert.equal(masked.vectorQueries, 0);
    assert.equal(lookup('focused', id, 2).missAt5, null);
    assert.equal(lookup('focused', id, 2).vectorQueries, 1);
  }
  assert.equal(lookup('always', 'h14').missAt5, 'noMatch');
  assert.equal(lookup('always', 'h13').missAt5, 'candidateLimit');
  assert.ok(lookup('always', 'h13').siblingRank > 0);
  assert.equal(lookup('onMissingPart', 'h03').missAt5, 'vectorSkipped');
  assert.ok(lookup('onMissingPart', 'h03').sameTitleRank > 0);
  const { publication, depth, score } = report.controls;
  assert.equal(publication.before.missAt5, 'missingIndex');
  assert.equal(publication.after.missAt5, null);
  assert.equal(depth.narrow.missAt5, 'candidateLimit');
  assert.equal(depth.narrow.copies, 0);
  assert.equal(depth.wide.missAt5, 'ranking');
  assert.equal(depth.wide.detail, 'outsideWindow');
  assert.ok(depth.wide.copies > 0);
  assert.equal(depth.wide.rank, 6);
  assert.equal(depth.foundAtFiveAfterExpansion, false);
  assert.equal(depth.foundWithWiderWindow, true);
  assert.ok(score.targetScore < score.floor && score.targetScore > 0);
  assert.equal(score.zero.missAt5, null);
  assert.equal(score.raised.missAt5, 'belowThreshold');
  assert.equal(report.diagnosticCalls.embeddings, report.diagnosticCalls.rankings);
  assert.ok(report.diagnosticCalls.rankings > 0);
  const original = report.original;
  assert.equal(original.passages, 15);
  assert.equal(original.localPassages, 9);
  assert.equal(original.policies.onMissingPart.calls.rankings, 21);
  assert.equal(original.policies.always.calls.rankings, 36);
  assert.equal(original.rows.length, 54);
  for (const comparison of Object.values(original.policies)) {
    assert.equal(comparison.cases, 16);
    assert.equal(comparison.references, 18);
    assert.equal(comparison.at5.found, 18);
    assert.equal(comparison.at5.compoundComplete, 4);
    assert.equal(comparison.noEvidenceEmpty, 2);
  }
  assert.equal(original.vsAlways.lost, 0);
  assert.equal(original.vsMissingPart.lost, 0);
  assert.ok(original.vsMissingPart.extraRankings <= 0);
  for (const snapshot of [report, original]) {
    for (const mode of ['always', 'onMissingPart', 'focused']) {
      const counts = snapshot.cacheReplay[mode];
      assert.equal(counts.verified, snapshot.policies[mode].calls.rankings);
      assert.equal(counts.verified, counts.hit + counts.miss + counts.bypass);
      assert.equal(counts.embeddings, counts.rankings);
      assert.equal(counts.revalidations, counts.hit);
      assert.equal(counts.rankings + counts.revalidations, counts.verified);
      assert.equal(counts.coalesced, 0);
    }
  }
  assert.equal(lookup('onMissingPart', 'h19', 1).otherPartIn5, true);
  assert.equal(lookup('onMissingPart', 'h19', 2).rank, 3);
  assert.equal(lookup('focused', 'h19', 2).rank, 4);
  assert.equal(report.vsMissingPart.at3.lost, 1);
  assert.equal(original.vsMissingPart.at1.lost, 1);
});

test('the holdout accepts no data paths or runtime overrides', () => {
  const result = run('--path', 'private-token');
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /private-token|node_modules|[a-z]:\\/i);
});
