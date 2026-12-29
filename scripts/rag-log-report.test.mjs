import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const base = { id: 'private-id', timestamp: '2026-12-21T10:00:00.000Z', level: 'info' };
const vector = {
  ...base,
  type: 'retrieval',
  tool: 'vector_knowledge',
  status: 'completed',
  cacheStatus: 'miss',
  cacheHit: false,
  sourceCount: 2,
  similarityScores: [0.75, 0.5],
  durationMs: 30,
};
const answer = { ...base, type: 'answer_cache', operation: 'ask', cacheStatus: 'hit' };
const usage = {
  ...base,
  type: 'ai_usage',
  userId: 'private-user',
  sessionId: 'private-session',
  operation: 'chat',
  usage: { model: 'private-model', inputTokens: 40, outputTokens: 8, totalTokens: 48 },
};
const failure = {
  ...base,
  type: 'ai_failure',
  level: 'error',
  occurredAt: base.timestamp,
  userId: 'private-user',
  operation: 'ask',
  errorName: 'private-error',
  provider: 'private-provider',
  stage: 'provider_timeout',
  sanitizedMessage: 'private-message',
};

/** @param {string} input @param {string[]} [args] */
function run(input, args = []) {
  return spawnSync(process.execPath, ['scripts/rag-log-report.mjs', ...args], {
    cwd: new URL('../', import.meta.url),
    input,
    encoding: 'utf8',
  });
}

/** @param {unknown[]} rows @param {string[]} [args] */
function report(rows, args) {
  const lines = rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row)));
  const result = run(lines.join('\r\n'), args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /private-|2026-12|__proto__|constructor|toString/);
  return JSON.parse(result.stdout);
}

test('uses numeric nearest ranks across attempted steps and keeps skipped steps out', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...vector, durationMs: 100 - i }));
  const { retrieval } = report(
    [
      ...rows,
      {
        ...vector,
        status: 'skipped',
        durationMs: 0,
        cacheStatus: 'bypass',
        sourceCount: 0,
        similarityScores: [],
      },
    ],
    ['--stdin'],
  );
  assert.deepEqual(retrieval.durationMs, { count: 100, p50: 50, p95: 95, p99: 99 });
  assert.equal(retrieval.completed, 100);
  assert.equal(retrieval.skipped, 1);
  assert.equal(retrieval.failureRate, 0);
  assert.equal(retrieval.byTool.vector_knowledge.sourceCount, 200);
  assert.equal(retrieval.byTool.vector_knowledge.scoreCount, 200);
  assert.equal(retrieval.byTool.vector_knowledge.meanScore, 0.625);
});

test('distinguishes cache hits and coalescing from misses, bypasses and failed work', () => {
  const bypass = { ...vector, cacheStatus: 'bypass', sourceCount: 0, similarityScores: [] };
  const { retrieval, vectorCache } = report([
    vector,
    { ...vector, cacheStatus: 'hit', cacheHit: true, durationMs: 0 },
    { ...vector, cacheStatus: 'coalesced', durationMs: 7, similarityScores: [0.25] },
    bypass,
    { ...bypass, status: 'failed', durationMs: 200 },
    { ...bypass, tool: 'seed_knowledge' },
    { ...bypass, tool: 'web_search', status: 'failed' },
    { ...bypass, tool: 'input_adapter' },
  ]);
  assert.equal(retrieval.failureRate, 2 / 8);
  assert.equal(retrieval.byTool.vector_knowledge.failed, 1);
  assert.equal(retrieval.byTool.web_search.failureRate, 1);
  assert.equal(retrieval.byTool.vector_knowledge.emptyResults, 1);
  assert.equal(retrieval.durationMs.p95, 200);
  assert.equal(vectorCache.eligible, 3);
  assert.equal(vectorCache.hitRate, 1 / 2);
  assert.equal(vectorCache.reuseRate, 2 / 3);
  assert.equal(vectorCache.byStatus.bypass.count, 1);
  assert.deepEqual(vectorCache.byStatus.hit, { count: 1, p50: 0, p95: 0, p99: 0 });
  assert.equal(vectorCache.byStatus.miss.p50, 30);
  assert.equal(vectorCache.byStatus.coalesced.p50, 7);
});

test('answer cache decisions have their own rates by operation and never add vector or usage samples', () => {
  const { lines, answerCache, vectorCache, retrieval, aiUsage } = report([
    vector,
    { ...answer, key: 'private-key', prompt: 'private-query', durationMs: 123 },
    { ...answer, cacheStatus: 'coalesced' },
    { ...answer, operation: 'chat', cacheStatus: 'miss' },
    { ...answer, operation: 'chat', cacheStatus: 'bypass' },
  ]);
  assert.equal(lines.accepted, 5);
  assert.equal(answerCache.events, 4);
  assert.equal(answerCache.timing.untimed, 4);
  assert.equal(answerCache.timing.durationMs.p95, null);
  assert.deepEqual(answerCache.byStatus, { hit: 1, miss: 1, coalesced: 1, bypass: 1 });
  assert.equal(answerCache.eligible, 3);
  assert.equal(answerCache.hitRate, 1 / 2);
  assert.equal(answerCache.reuseRate, 2 / 3);
  assert.deepEqual(answerCache.byOperation.ask, {
    events: 2,
    byStatus: { hit: 1, miss: 0, coalesced: 1, bypass: 0 },
    eligible: 2,
    hitRate: 1,
    reuseRate: 1,
  });
  assert.equal(answerCache.byOperation.chat.byStatus.bypass, 1);
  assert.equal(answerCache.byOperation.chat.eligible, 1);
  assert.equal(answerCache.byOperation.chat.reuseRate, 0);
  assert.equal(vectorCache.eligible, 1);
  assert.equal(vectorCache.hitRate, 0);
  assert.equal(vectorCache.reuseRate, 0);
  assert.equal(retrieval.durationMs.count, 1);
  assert.equal(aiUsage.totalTokens, null);
});

test('keeps AI failures separate and uses recorded token totals by operation', () => {
  const { lines, aiUsage, aiFailures, retrieval } = report([
    '\uFEFF' + JSON.stringify(usage),
    { ...usage, operation: 'ask', usage: { ...usage.usage, totalTokens: 50 } },
    { ...usage, usage: { ...usage.usage, inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
    failure,
    { ...failure, operation: 'chat', stage: 'retrieval' },
    {
      ...base,
      type: 'request',
      method: 'POST',
      path: '/private-path',
      statusCode: 500,
      durationMs: 1000,
    },
    { ...base, type: 'error', level: 'error', message: 'private-text' },
  ]);
  assert.deepEqual(lines, { total: 7, accepted: 5, ignored: 2, unknown: 0, malformed: 0 });
  assert.equal(aiUsage.events, 3);
  assert.equal(aiUsage.totalTokens, 98);
  assert.equal(aiUsage.meanTotalTokens, 98 / 3);
  assert.deepEqual(aiUsage.byOperation.chat, {
    events: 2,
    inputTokens: 40,
    outputTokens: 8,
    totalTokens: 48,
    meanTotalTokens: 24,
  });
  assert.equal(aiUsage.byOperation.ask.totalTokens, 50);
  assert.equal(aiFailures.events, 2);
  assert.equal(aiFailures.byStage.provider_timeout, 1);
  assert.equal(aiFailures.byStage.retrieval, 1);
  assert.equal(aiFailures.byOperation.ask, 1);
  assert.equal(retrieval.failed, 0);
  assert.equal(retrieval.durationMs.count, 0);
});

test('answer timings use only the two stages recorded together, independent of input order', () => {
  const cold = {
    ...answer,
    cacheStatus: 'miss',
    status: 'completed',
    durationMs: 80,
    retrieval: { durationMs: 14, vectorCacheStatus: 'hit', query: 'private-query' },
  };
  const rows = [
    vector,
    answer,
    cold,
    {
      ...answer,
      status: 'completed',
      durationMs: 0,
      retrieval: { durationMs: 33, vectorCacheStatus: 'miss' },
    },
    {
      ...cold,
      operation: 'chat',
      cacheStatus: 'coalesced',
      status: 'failed',
      durationMs: 23,
      retrieval: { durationMs: 7, vectorCacheStatus: 'mixed' },
    },
    { ...answer, status: 'failed', durationMs: 50, cacheStatus: 'miss', requestId: 'private-id' },
  ];
  const result = report(rows);
  assert.deepEqual(result, report([...rows].reverse()));
  assert.equal(result.lines.accepted, 6);
  assert.equal(result.retrieval.durationMs.count, 1);
  assert.equal(result.vectorCache.byStatus.miss.count, 1);
  const { timing } = result.answerCache;
  assert.equal(timing.untimed, 1);
  assert.equal(timing.unpaired, 2);
  assert.equal(timing.paired, 3);
  assert.equal(timing.completed, 2);
  assert.equal(timing.failed, 2);
  assert.deepEqual(timing.durationMs, { count: 4, p50: 23, p95: 80, p99: 80 });
  assert.equal(timing.byStatus.hit.durationMs.p50, 0);
  assert.equal(timing.byStatus.hit.retrievalDurationMs.p50, 33);
  assert.equal(timing.byStatus.hit.byVectorStatus.miss, 1);
  assert.equal(timing.byStatus.miss.byVectorStatus.hit, 1);
  assert.equal(timing.byStatus.miss.durationMs.count, 2);
  assert.equal(timing.byStatus.miss.pairedDurationMs.count, 1);
  assert.equal(timing.byStatus.miss.pairedDurationMs.p50, 80);
  assert.equal(timing.byStatus.miss.retrievalDurationMs.p50, 14);
  assert.equal(timing.byStatus.coalesced.byVectorStatus.mixed, 1);
  assert.equal(timing.byStatus.coalesced.failed, 1);
  assert.equal(timing.byStatus.bypass.durationMs.p95, null);
  assert.equal(result.aiFailures.events, 0);
});

test('partial or invalid timings never count, legacy lines cannot be joined via shared IDs', () => {
  const valid = { ...answer, status: 'completed', durationMs: 2 };
  const invalid = [
    { ...answer, status: 'failed' },
    { ...valid, status: 'private-status' },
    { ...valid, durationMs: -1 },
    { ...valid, durationMs: 0.5 },
    { ...valid, retrieval: null },
    { ...valid, retrieval: { durationMs: 2, vectorCacheStatus: '__proto__' } },
    { ...valid, retrieval: { durationMs: 'private-value', vectorCacheStatus: 'hit' } },
    { ...answer, retrieval: { durationMs: 2, vectorCacheStatus: 'hit' } },
  ];
  const { lines, answerCache } = report([...invalid, vector, answer]);
  assert.equal(lines.malformed, invalid.length);
  assert.equal(answerCache.events, 1);
  assert.equal(answerCache.timing.unpaired, 1);
  assert.equal(answerCache.timing.untimed, 1);
  assert.equal(answerCache.timing.paired, 0);
  assert.equal(answerCache.timing.durationMs.p50, null);
});

test('counts unknown and malformed rows separately without leaking data or partial measurements', () => {
  const invalid = [
    '{"private-key":',
    null,
    [],
    {},
    { type: 'request', method: 'POST', path: 'private-path', statusCode: 200 },
    { type: 'error', message: ['private-message'] },
    { ...vector, tool: '__proto__' },
    { ...vector, tool: ['vector_knowledge'] },
    { ...vector, status: 'private-status' },
    { ...vector, cacheStatus: 'constructor' },
    { ...vector, cacheHit: true },
    { ...vector, durationMs: -1 },
    { ...vector, durationMs: 'private-duration' },
    { ...vector, sourceCount: 0.5 },
    { ...vector, similarityScores: [0.9, null] },
    { ...vector, similarityScores: [Number.MAX_VALUE, Number.MAX_VALUE] },
    { ...vector, sourceCount: 1 },
    { ...answer, operation: '__proto__' },
    { ...answer, operation: ['ask'] },
    { ...answer, cacheStatus: 'private-status' },
    { ...answer, cacheStatus: 'constructor' },
    { type: 'answer_cache', operation: 'ask' },
    { ...failure, stage: 'private-stage' },
    { ...failure, operation: 'toString' },
    { ...usage, operation: 'private-operation' },
    { ...usage, usage: { ...usage.usage, totalTokens: -5 } },
    { ...usage, usage: { ...usage.usage, inputTokens: Number.MAX_SAFE_INTEGER + 1 } },
    { ...usage, usage: { ...usage.usage, outputTokens: 1.5 } },
    { ...usage, usage: { inputTokens: 40 } },
    { ...usage, usage: null },
  ];
  const result = report([
    ' ',
    { type: 'private-type' },
    { type: '__proto__' },
    ...invalid,
    {
      ...vector,
      query: 'private-query',
      userId: 'private-user',
      'private-field': 'private-secret',
    },
  ]);
  assert.deepEqual(result.lines, {
    total: invalid.length + 3,
    accepted: 1,
    ignored: 0,
    unknown: 2,
    malformed: invalid.length,
  });
  assert.equal(result.retrieval.durationMs.count, 1);
  assert.equal(result.vectorCache.eligible, 1);
  assert.equal(result.answerCache.events, 0);
  assert.equal(result.aiUsage.events, 0);
  assert.equal(result.aiFailures.events, 0);
});

test('excludes a score overflow across rows without losing the valid retrieval baseline', () => {
  const large = { ...vector, similarityScores: [1e308] };
  const { lines, retrieval, vectorCache } = report([large, large]);
  assert.equal(lines.malformed, 1);
  assert.equal(retrieval.meanScore, 1e308);
  assert.equal(retrieval.scoreCount, 1);
  assert.equal(vectorCache.eligible, 1);
});

test('does not partially count a line when its tokens would overflow an existing sum', () => {
  const { lines, aiUsage } = report([
    usage,
    { ...usage, operation: 'ask', usage: { ...usage.usage, totalTokens: Number.MAX_SAFE_INTEGER } },
    { ...usage, operation: 'ask', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
  ]);
  assert.equal(lines.malformed, 1);
  assert.equal(aiUsage.inputTokens, 40);
  assert.equal(aiUsage.events, 2);
  assert.equal(aiUsage.byOperation.ask.totalTokens, 0);
  assert.equal(aiUsage.byOperation.ask.meanTotalTokens, 0);
});

test('empty input and missing denominators never imply zero latency, reuse or usage', () => {
  for (const rows of [[], ['  ', '\t']]) {
    const { lines, retrieval, vectorCache, answerCache, aiUsage } = report(rows);
    assert.equal(lines.total, 0);
    assert.deepEqual(retrieval.durationMs, { count: 0, p50: null, p95: null, p99: null });
    assert.equal(retrieval.failureRate, null);
    assert.equal(retrieval.meanScore, null);
    assert.equal(vectorCache.hitRate, null);
    assert.equal(vectorCache.reuseRate, null);
    assert.equal(answerCache.events, 0);
    assert.equal(answerCache.hitRate, null);
    assert.equal(answerCache.reuseRate, null);
    assert.equal(answerCache.byOperation.chat.reuseRate, null);
    assert.equal(aiUsage.events, 0);
    assert.equal(aiUsage.totalTokens, null);
    assert.equal(aiUsage.meanTotalTokens, null);
    assert.equal(aiUsage.byOperation.ask.inputTokens, null);
  }
});

test('rejects file and option arguments without printing them or a partial report', () => {
  const result = run(JSON.stringify(vector), ['--file', 'private-file.jsonl']);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--stdin/);
  assert.doesNotMatch(result.stderr, /private-|[\\/]/);
});
