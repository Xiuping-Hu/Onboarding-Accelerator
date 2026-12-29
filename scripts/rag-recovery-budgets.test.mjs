import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./rag-recovery-budgets.mjs', import.meta.url));

test('the same real workflow cases distinguish retry cost, safe stops and pending evidence', () => {
  const result = spawnSync(process.execPath, [cli], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.doesNotMatch(
    result.stdout,
    /PRIVATE_|idempotencyKey|accessScopes|sessionId|runId|sourceIds|prompt/i,
  );
  const report = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(report), ['strict', 'default', 'lenient']);
  for (const [index, row] of Object.values(report).entries()) {
    const budget = index + 1;
    assert.equal(row.maxRetries, budget);
    assert.equal(row.maxCorrections, 3);
    const { cases, totals } = row;
    assert.equal(Object.keys(cases).length, 11);
    assert.deepEqual(Object.keys(cases), Object.keys(report.default.cases));
    assert.equal(totals.completed, 3 + index);
    assert.equal(totals.cited, 2 + index);
    assert.equal(totals.unsupported, 1);
    assert.equal(totals.recovered, 1 + index);
    assert.equal(totals.safeStops, 7 - index);
    assert.equal(totals.pending, 1);
    assert.equal(totals.completed + totals.safeStops + totals.pending, 11);
    assert.deepEqual(
      [totals.reads, totals.answers],
      [
        [28, 20],
        [33, 25],
        [35, 27],
      ][index],
    );
    assert.equal(
      totals.reads,
      Object.values(cases).reduce((sum, c) => sum + c.reads, 0),
    );
    assert.equal(
      totals.answers,
      Object.values(cases).reduce((sum, c) => sum + c.answers, 0),
    );

    const both = cases.planningAndAnswer;
    assert.equal(both.outcome, budget < 2 ? 'retry_exhausted' : 'recovered');
    assert.deepEqual([both.reads, both.answers, both.retries], budget < 2 ? [2, 0, 1] : [5, 3, 4]);
    const map = cases.correctedThenTransient;
    assert.equal(map.outcome, budget < 3 ? 'retry_exhausted' : 'recovered');
    assert.deepEqual([map.corrections, map.reads, map.answers], [1, budget + 1, budget + 1]);
    assert.equal(cases.outage.outcome, 'retry_exhausted');
    assert.deepEqual([cases.outage.reads, cases.outage.answers], [1 + budget, 1 + budget]);
    assert.equal(cases.invalidCitation.outcome, 'permanent');
    assert.equal(cases.invalidCitation.answers, 2);
    assert.equal(cases.lostGrant.outcome, 'authorization');
    assert.deepEqual([cases.lostGrant.reads, cases.lostGrant.answers], [1, 1]);
    assert.deepEqual([cases.changedGrant.reads, cases.changedGrant.answers], [2, 2]);
    assert.equal(cases.changedGrant.outcome, 'recovered');
    const restored = cases.restoredGrant;
    assert.equal(restored.outcome, 'first_pass');
    assert.deepEqual([restored.pauses, restored.reads, restored.answers], [3, 3, 1]);
    const pending = cases.stillMissing;
    assert.equal(pending.outcome, 'pending');
    assert.deepEqual([pending.pauses, pending.reads, pending.answers], [2, 2, 0]);
    assert.equal(pending.retries, null);
    assert.equal(pending.corrections, null);
    const verifier = cases.failedVerification;
    assert.equal(verifier.reads, verifier.answers);
    assert.equal(verifier.outcome, 'correction_exhausted');
    assert.deepEqual([verifier.corrections, verifier.retries, verifier.answers], [3, 4, 8]);
    assert.equal(cases.noGrounding.outcome, 'context_gap');
    assert.deepEqual(
      [cases.noGrounding.corrections, cases.noGrounding.reads, cases.noGrounding.answers],
      [1, 2, 0],
    );
    assert.equal(cases.unsupported.outcome, 'unsupported');
    assert.equal(cases.unsupported.answers, 2);
  }
});
