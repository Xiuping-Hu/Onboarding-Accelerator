import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const baseline = {
  type: 'comparison_window',
  window: 'baseline',
  cohort: 'private-batch',
  configuration: 'private-config',
  usageBasis: 'estimated',
};
const current = { ...baseline, window: 'current' };
const answer = {
  type: 'answer_cache',
  operation: 'ask',
  cacheStatus: 'miss',
  status: 'completed',
  durationMs: 90,
  retrieval: { durationMs: 4, vectorCacheStatus: 'hit' },
  requestId: 'private-repeated',
  prompt: 'private-prompt',
};
const step = {
  type: 'retrieval',
  tool: 'vector_knowledge',
  cacheStatus: 'hit',
  cacheHit: true,
  status: 'completed',
  durationMs: 5,
  sourceCount: 1,
  similarityScores: [0.8],
};
const usage = {
  type: 'ai_usage',
  operation: 'ask',
  userId: 'private-person',
  usage: { model: 'local-estimate', inputTokens: 8, outputTokens: 2, totalTokens: 10 },
};

/** @param {unknown[]} events @param {string[]} [args] */
function run(events, args = ['--compare', '--stdin']) {
  const result = spawnSync(process.execPath, ['scripts/rag-log-report.mjs', ...args], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    input: events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\r\n'),
  });
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /private-|local-estimate|requestId|prompt|__proto__|[a-z]:\\/i,
  );
  return result;
}

/** @param {Record<string,string>} fields @returns {(row:Record<string,string>)=>boolean} */
function group(fields) {
  return (row) => Object.entries(fields).every(([k, v]) => row[k] === v);
}

/** @param {unknown[]} events */
function compare(events) {
  const result = run(events);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

test('only equivalent operation, decision, vector and outcome groups contribute timing deltas', () => {
  const chat = { ...answer, operation: 'chat', durationMs: 3 };
  const hit = { ...answer, cacheStatus: 'hit', durationMs: 0 };
  const cold = { ...answer, retrieval: { vectorCacheStatus: 'miss', durationMs: 1000 } };
  const waiting = { ...answer, cacheStatus: 'coalesced', durationMs: 15 };
  const failed = { ...answer, status: 'failed', durationMs: 1300 };
  const timeout = { type: 'ai_failure', stage: 'provider_timeout', operation: 'ask' };
  const first = [
    chat,
    hit,
    cold,
    waiting,
    failed,
    answer,
    { ...answer, durationMs: 10 },
    step,
    usage,
    timeout,
  ];
  const next = [
    { ...answer, durationMs: 0, retrieval: { durationMs: 1, vectorCacheStatus: 'hit' } },
    { ...answer, durationMs: 100 },
    hit,
    { ...failed, durationMs: 1200 },
    { ...step, durationMs: 0 },
    { ...usage, usage: { ...usage.usage, inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
  ];
  const report = compare([baseline, ...first, current, ...next]);
  assert.deepEqual(report, compare([current, ...next.reverse(), baseline, ...first.reverse()]));
  assert.equal(report.baseline.lines.accepted, first.length);
  assert.equal(report.current.lines.accepted, next.length);
  assert.equal(report.baseline.aiFailures.byStage.provider_timeout, 1);
  assert.equal(report.current.aiFailures.events, 0);
  assert.deepEqual(report.blockedBy, []);
  assert.equal(report.answers.length, 6);
  const row = report.answers.find(
    group({ operation: 'ask', cacheStatus: 'miss', vectorCacheStatus: 'hit', status: 'completed' }),
  );
  assert.equal(row.generationPath, 'requested');
  assert.deepEqual(row.baseline.compositionMs, { count: 2, p50: 10, p95: 90, p99: 90 });
  assert.equal(row.current.compositionMs.p50, 0);
  assert.equal(row.delta.compositionMs.p50, -10);
  assert.equal(row.delta.compositionMs.p95, 10);
  assert.equal(row.delta.retrievalMs.p50, -3);
  assert.equal(report.answers.find(group({ status: 'failed' })).delta.compositionMs.p95, -100);
  const reused = report.answers.find(group({ cacheStatus: 'hit' }));
  assert.equal(reused.generationPath, 'reused');
  assert.equal(reused.delta.compositionMs.p95, 0);
  assert.equal(report.answers.find(group({ cacheStatus: 'coalesced' })).generationPath, 'waited');
  const missing = report.answers.find(group({ operation: 'chat' }));
  assert.equal(missing.current.compositionMs.count, 0);
  assert.equal(missing.current.compositionMs.p50, null);
  assert.equal(missing.delta.compositionMs, null);
  assert.equal(report.steps[0].delta.durationMs.p95, -5);
  assert.equal(report.usage.ask.delta.meanTotalTokens, -10);
  assert.equal(report.usage.ask.current.events, 1);
  assert.equal(report.usage.ask.current.totalTokens, 0);
  assert.equal(report.usage.chat.current.events, 0);
  assert.equal(report.usage.chat.current.totalTokens, null);
  assert.equal(report.usage.chat.delta, null);
});

test('missing retrieval, legacy timing, skips and failures stay separate from measured zero', () => {
  const legacy = { type: 'answer_cache', operation: 'ask', cacheStatus: 'miss', durationMs: 5000 };
  const unpaired = { ...answer, retrieval: undefined, durationMs: 0 };
  const skipped = { ...step, status: 'skipped', durationMs: 0 };
  const failed = { ...step, status: 'failed', durationMs: 9 };
  const sample = [legacy, unpaired, skipped, failed];
  const report = compare([baseline, ...sample, current, ...sample]);
  assert.equal(report.answers.length, 2);
  const old = report.answers.find(group({ status: 'untimed' }));
  assert.equal(old.baseline.events, 1);
  assert.equal(old.generationPath, 'unknown');
  assert.equal(old.baseline.compositionMs.count, 0);
  assert.equal(old.delta.compositionMs, null);
  const timed = report.answers.find(group({ status: 'completed' }));
  assert.equal(timed.baseline.compositionMs.count, 1);
  assert.equal(timed.delta.compositionMs.p50, 0);
  assert.equal(timed.delta.retrievalMs, null);
  assert.equal(report.steps.find(group({ status: 'skipped' })).delta.durationMs, null);
  assert.equal(report.steps.find(group({ status: 'failed' })).baseline.durationMs.p95, 9);
});

test('unverified cohorts, changed configuration, or damaged windows preserve counts and suppress comparisons', () => {
  for (const [fields, reason] of /** @type {const} */ ([
    [{ cohort: undefined }, 'cohort_unknown'],
    [{ cohort: 'private-batch2' }, 'cohort_changed'],
    [{ configuration: undefined }, 'configuration_unknown'],
    [{ configuration: 'private-config2' }, 'configuration_changed'],
  ])) {
    const report = compare([baseline, answer, usage, { ...current, ...fields }, answer, usage]);
    assert.ok(report.blockedBy.includes(reason));
    assert.equal(report.answers[0].current.compositionMs.p95, 90);
    assert.equal(report.answers[0].delta.compositionMs, null);
    assert.equal(report.usage.ask.delta, null);
  }
  const damaged = compare([
    baseline,
    answer,
    current,
    answer,
    '{"private-key":',
    { type: '__proto__' },
  ]);
  assert.equal(damaged.current.lines.unknown, 1);
  assert.equal(damaged.current.lines.malformed, 1);
  assert.ok(damaged.blockedBy.includes('invalid_lines'));
  assert.equal(damaged.answers[0].delta.retrievalMs, null);
});

test('model drift or mixed models block the affected operation and an estimate cannot be relabelled as provider usage', () => {
  const other = { ...usage, usage: { ...usage.usage, model: 'private-model' } };
  const chat = { ...answer, operation: 'chat' };
  for (const events of [[other], [usage, other]]) {
    const report = compare([baseline, answer, chat, usage, current, answer, chat, ...events]);
    assert.ok(['changed', 'mixed'].includes(report.usage.ask.modelEvidence));
    assert.equal(report.usage.ask.delta, null);
    assert.equal(report.answers.find(group({ operation: 'ask' })).delta.compositionMs, null);
    assert.equal(report.answers.find(group({ operation: 'chat' })).delta.compositionMs.p50, 0);
  }
  for (const usageBasis of ['reported', 'unknown']) {
    const report = compare([{ ...baseline, usageBasis }, usage, { ...current, usageBasis }, usage]);
    assert.equal(report.usage.ask.delta, null);
  }
  const changed = compare([baseline, other, { ...current, usageBasis: 'reported' }, other]);
  assert.deepEqual(changed.usage.ask.blockedBy, ['usage_basis_changed']);
  assert.equal(changed.usage.ask.delta, null);
  const noModel = { ...usage, usage: { ...usage.usage, model: undefined } };
  assert.equal(compare([baseline, noModel, current, noModel]).usage.ask.delta, null);
  const reported = compare([
    { ...baseline, usageBasis: 'reported' },
    other,
    { ...current, usageBasis: 'reported' },
    other,
  ]);
  assert.equal(reported.usage.ask.delta.meanTotalTokens, 0);
});

test('invalid comparison framing never prints a partial report, labels or paths', () => {
  for (const events of [
    [],
    [baseline, answer],
    [answer, current, answer],
    [baseline, answer, baseline, answer],
    [baseline, answer, current],
    [baseline, answer, { ...current, window: '__proto__' }, answer],
    [baseline, answer, { ...current, configuration: 'private-path/name' }, answer],
    [baseline, answer, { ...current, usageBasis: 'private-model' }, usage],
  ]) {
    const result = run(events, ['--compare']);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.length);
  }
});
