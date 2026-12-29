import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

/** @param {...string} args */
function run(...args) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/rag-heading-study.ts', ...args], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    timeout: 15_000,
  });
}

test('the real merger separates title, source title, section and joint effects across paraphrases', () => {
  const result = run('--check');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.doesNotMatch(
    result.stdout,
    /vpn|single sign|virtual private|parking|excerpt|handbook|documentKey/i,
  );
  const { summary, rows } = JSON.parse(result.stdout);
  assert.equal(summary.candidateSets, 8);
  assert.equal(summary.questions, 16);
  assert.equal(summary.rankings, 64);
  assert.equal(summary.paraphraseComparisons, 32);
  assert.equal(summary.paraphraseDisagreements, 0);
  assert.equal(summary.failedChecks, 0);
  assert.deepEqual(summary.top1, {
    full: 14,
    titleOnly: 10,
    sectionOnly: 8,
    neither: 6,
  });
  assert.deepEqual(summary.changes, { gains: 8, losses: 0, unchanged: 8 });
  for (const key of ['title', 'sourceTitle']) {
    assert.deepEqual(rows[key].ranks, { full: 1, titleOnly: 1, sectionOnly: 2, neither: 2 });
  }
  assert.deepEqual(rows.section.ranks, { full: 1, titleOnly: 2, sectionOnly: 1, neither: 2 });
  assert.deepEqual(rows.combined.ranks, { full: 1, titleOnly: 2, sectionOnly: 2, neither: 2 });
  for (const row of Object.values(rows)) {
    assert.deepEqual(row.paraphraseRanks, row.ranks);
    assert.equal(row.scoresPreserved, true);
    assert.equal(row.membershipPreserved, true);
  }
});

test('negative controls distinguish a misleading near tie, wider gaps and duplicated instructions', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const { rows } = JSON.parse(result.stdout);
  const risk = rows.misleading.ranks;
  assert.equal(risk.neither, 1);
  assert.equal(risk.sectionOnly, 1);
  assert.equal(risk.titleOnly, risk.full);
  assert.equal(risk.full, 1);
  assert.equal(rows.misleading.gap, 0.01);
  assert.equal(rows.misleading.losses, 0);
  assert.equal(rows.wideMisleading.gap, 0.05);
  assert.deepEqual(rows.wideMisleading.ranks, {
    full: 1,
    titleOnly: 1,
    sectionOnly: 1,
    neither: 1,
  });
  assert.deepEqual(rows.wideRelevant.ranks, { full: 2, titleOnly: 2, sectionOnly: 2, neither: 2 });
  assert.equal(rows.duplicate.candidates, 3);
  assert.equal(rows.duplicate.retained, 2);
  assert.equal(rows.duplicate.membershipPreserved, true);
});

test('only the bundled study and optional --check flag are accepted', () => {
  for (const args of [
    ['--check', '--check'],
    ['--stdin', 'private-input'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--check/);
    assert.doesNotMatch(result.stderr, /private-input/);
  }
});
