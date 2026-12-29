import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import 'tsx/esm';

const { FileLogService } = await import('../apps/web/src/server/logService.ts');
const { estimateTokenCount } = await import('../apps/web/src/server/ragIngestion/chunker.ts');

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'oa-synthetic-report-'));
  const file = join(dir, 'synthetic.jsonl');
  t.after(async () => {
    await rm(file, { force: true });
    await rmdir(dir);
  });
  return { logs: new FileLogService(file), read: () => readFile(file, 'utf8') };
}

/** @param {string} input @param {boolean} [compare] */
function report(input, compare = false) {
  const args = ['scripts/rag-log-report.mjs', '--stdin'];
  if (compare) args.push('--compare');
  const result = spawnSync(process.execPath, args, {
    cwd: new URL('../', import.meta.url),
    input,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /private-|local-estimate|\/api\/|\b[0-9a-f]{8}-[0-9a-f]{4}-/i);
  return JSON.parse(result.stdout);
}

/** @param {string} jsonl */
function compareWithReversedWindow(jsonl) {
  const marker = {
    type: 'comparison_window',
    cohort: 'private-cohort',
    configuration: 'private-config',
    usageBasis: 'estimated',
  };
  return report(
    [
      JSON.stringify({ ...marker, window: 'baseline' }),
      jsonl,
      JSON.stringify({ ...marker, window: 'current' }),
      ...jsonl.trim().split(/\r?\n/).reverse(),
    ].join('\n'),
    true,
  );
}

/** @param {string} prompt @param {string} passage */
function localUsage(prompt, passage) {
  const inputTokens = estimateTokenCount(prompt + '\n\n' + passage);
  const outputTokens = estimateTokenCount(passage);
  return {
    model: 'local-estimate',
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

test('Ask and Chat record retrieval and composition together without a shared identifier', async (t) => {
  const { logs, read } = await fixture(t);
  const { GroundedAnswerCache } =
    await import('../apps/web/src/server/modules/assistant/answerCache.ts');
  const { AskService } = await import('../apps/web/src/server/modules/ask/ask.service.ts');
  const { ChatService } = await import('../apps/web/src/server/modules/chat/chat.service.ts');
  const { InMemorySessionRepository } = await import('../apps/web/src/server/sessionRepository.ts');
  const { RagService } = await import('../apps/web/src/server/modules/rag/rag.service.ts');
  const { buildRetrievalQueries } = await import('../apps/web/src/server/retrievalQuery.ts');
  const cache = new GroundedAnswerCache({ maxEntries: 8, ttlMs: 60000 }, logs);
  let reads = 0;
  const rag = new RagService(
    {
      async search() {
        return [];
      },
    },
    [],
    {
      async retrieve() {
        return [];
      },
      async retrieveWithStats() {
        return {
          cacheStatus: reads++ === 0 ? 'miss' : 'hit',
          sources: [
            {
              id: 'private-source',
              title: 'Private handbook',
              sourceType: /** @type {const} */ ('knowledge_base'),
              excerpt: 'Read the guide.',
              metadata: { sourceVersionId: 'private-revision', accessScope: 'all_users' },
            },
          ],
        };
      },
    },
    false,
    (metric) => logs.recordRetrieval(metric),
  );
  const provider = {
    async answer() {
      return {
        kind: /** @type {const} */ ('answered'),
        content: 'Read the guide.',
        citationSegments: [{ markdown: 'Read the guide.', sourceIds: ['private-source'] }],
      };
    },
  };
  const ask = new AskService(rag, provider, logs, undefined, undefined, cache);
  const question = 'Where is the private-handbook?';
  const stepsPerQuery = buildRetrievalQueries(question).length;
  assert.ok(stepsPerQuery > 1);
  for (let i = 0; i < 2; i++)
    await ask.ask(
      { question, conversationId: 'private-conversation' },
      'private-user',
      'private-header',
    );
  const sessions = new InMemorySessionRepository();
  const session = await sessions.create({}, 'private-user');
  const chat = new ChatService(
    sessions,
    rag,
    provider,
    logs,
    undefined,
    undefined,
    undefined,
    cache,
  );
  await chat.chat(
    session.id,
    { sessionId: session.id, message: question, webSearchEnabled: false },
    'private-user',
    'private-header',
  );
  // Drain previously enqueued writes through a known, ignored event.
  await logs.recordError({ message: 'flush' });
  const jsonl = await read();
  assert.doesNotMatch(
    jsonl,
    /private-|all_users|read the guide|handbook|requestId|sessionId|correlationId|ownerId|fingerprint/i,
  );
  assert.ok(!jsonl.includes(session.id));
  const lines = jsonl.trim().split(/\r?\n/);
  const measured = report(jsonl);
  assert.deepEqual(measured, report(lines.reverse().join('\n')));
  assert.equal(measured.answerCache.events, 3);
  assert.equal(measured.answerCache.byOperation.chat.events, 1);
  assert.equal(measured.answerCache.timing.paired, 3);
  assert.equal(measured.answerCache.timing.completed, 3);
  // One cold vector step and a warm subquery belong to a single answer.
  assert.equal(measured.answerCache.timing.byStatus.miss.byVectorStatus.mixed, 1);
  assert.equal(measured.answerCache.timing.byStatus.miss.byVectorStatus.hit, 1);
  assert.equal(measured.answerCache.timing.byStatus.hit.byVectorStatus.hit, 1);
  assert.equal(measured.retrieval.durationMs.count, 3 * stepsPerQuery);
  const compared = compareWithReversedWindow(jsonl);
  assert.equal(compared.answers.length, 3);
  for (const row of compared.answers) {
    assert.equal(row.baseline.events, 1);
    assert.equal(row.delta.retrievalMs.p50, 0);
    assert.equal(row.delta.compositionMs.p95, 0);
    assert.equal(row.generationPath, row.cacheStatus === 'hit' ? 'reused' : 'requested');
  }
  assert.equal(compared.usage.ask.delta, null);
});

test('FileLogService replays the same two token samples and separate cache decisions in any order', async (t) => {
  const { logs, read } = await fixture(t);
  const step = /** @type {const} */ ({
    tool: 'vector_knowledge',
    status: 'completed',
    sourceCount: 1,
  });
  await logs.recordRetrieval({
    ...step,
    cacheStatus: 'miss',
    cacheHit: false,
    similarityScores: [0.9],
    durationMs: 40,
  });
  await logs.recordAnswerCache({ operation: 'ask', cacheStatus: 'miss' });
  await logs.recordAiUsage({
    operation: 'ask',
    userId: 'private-user',
    usage: localUsage('Where is my badge?', 'Collect it at reception.'),
  });
  await logs.recordRetrieval({
    ...step,
    cacheStatus: 'hit',
    cacheHit: true,
    similarityScores: [0.8],
    durationMs: 2,
  });
  await logs.recordAnswerCache({ operation: 'ask', cacheStatus: 'hit' });
  await logs.recordRetrieval({
    ...step,
    cacheStatus: 'coalesced',
    cacheHit: false,
    similarityScores: [0.7],
    durationMs: 9,
  });
  await logs.recordAnswerCache({ operation: 'chat', cacheStatus: 'miss' });
  await logs.recordAnswerCache({ operation: 'chat', cacheStatus: 'coalesced' });
  await logs.recordAiUsage({
    operation: 'chat',
    sessionId: 'private-session',
    usage: localUsage('How can I connect?', 'Connect through the company VPN client.'),
  });

  const input = await read();
  const baseline = report(input);
  const { aiUsage, retrieval, vectorCache, answerCache } = baseline;
  assert.deepEqual(baseline.lines, { total: 9, accepted: 9, ignored: 0, malformed: 0, unknown: 0 });
  assert.deepEqual(retrieval.durationMs, { count: 3, p50: 9, p95: 40, p99: 40 });
  assert.equal(retrieval.meanScore, 0.8);
  assert.equal(vectorCache.hitRate, 1 / 2);
  assert.equal(vectorCache.reuseRate, 2 / 3);
  assert.equal(answerCache.hitRate, 1 / 3);
  assert.equal(answerCache.reuseRate, 2 / 4);
  assert.equal(answerCache.byOperation.chat.byStatus.coalesced, 1);
  assert.equal(aiUsage.events, 2);
  assert.equal(aiUsage.byOperation.ask.totalTokens, 18);
  assert.equal(aiUsage.byOperation.chat.totalTokens, 25);
  assert.equal(aiUsage.totalTokens, 43);
  assert.equal(aiUsage.meanTotalTokens, 21.5);
  const stored = (await logs.summarize()).aiUsage;
  assert.equal(aiUsage.events, stored.requests);
  assert.equal(aiUsage.inputTokens, stored.inputTokens);
  assert.equal(aiUsage.outputTokens, stored.outputTokens);
  assert.equal(aiUsage.totalTokens, stored.totalTokens);
  assert.deepEqual(report(input.trimEnd().split('\n').reverse().join('\r\n')), baseline);
  const compared = compareWithReversedWindow(input);
  assert.equal(compared.usage.ask.baseline.totalTokens, 18);
  assert.equal(compared.usage.chat.current.totalTokens, 25);
  assert.equal(compared.usage.ask.delta.meanTotalTokens, 0);
  for (const row of compared.answers) {
    assert.equal(row.generationPath, 'unknown');
    assert.equal(row.delta.compositionMs, null);
  }

  await t.test(
    'HTTP requests, legacy decisions and timed answers have separate denominators',
    async () => {
      // The route accepts a caller-supplied request ID. Repeated values must never
      // associate HTTP durations with decisions, even in the same reporting window.
      const request = {
        requestId: 'private-repeated',
        userId: 'private-user',
        method: 'POST',
        path: '/api/ask',
        statusCode: 200,
        durationMs: 9000,
      };
      await logs.recordRequest(request);
      await logs.recordRequest({ ...request, path: '/api/sessions/private-session/chat' });
      await logs.recordRequest({ ...request, statusCode: 429 });
      await logs.recordError({ message: 'private-error', requestId: request.requestId });
      await logs.recordAnswerCache({
        operation: 'ask',
        cacheStatus: 'miss',
        status: 'failed',
        durationMs: 70,
      });
      await logs.recordAnswerCache({
        operation: 'chat',
        cacheStatus: 'bypass',
        status: 'completed',
        durationMs: 4,
        retrieval: { durationMs: 11, vectorCacheStatus: 'hit' },
      });

      const summary = await logs.summarize();
      assert.equal(summary.requestsTotal, 3);
      assert.equal(summary.eventsTotal, 15);
      // Simulate a damaged export in memory without changing the writer's file.
      const mixed = report(
        [
          await read(),
          JSON.stringify({ type: 'request', ...request, durationMs: -1 }),
          JSON.stringify({
            type: 'answer_cache',
            operation: 'ask',
            cacheStatus: 'hit',
            status: 'completed',
          }),
          '{"type":"answer_cache","private-data":',
          '{"type":"private-unrecognized"}',
        ].join('\n'),
      );
      assert.deepEqual(mixed.lines, {
        total: 19,
        accepted: 11,
        ignored: 4,
        malformed: 3,
        unknown: 1,
      });
      assert.deepEqual(mixed.retrieval, retrieval);
      assert.deepEqual(mixed.vectorCache, vectorCache);
      assert.deepEqual(mixed.aiUsage, aiUsage);
      assert.equal(mixed.aiFailures.events, 0);
      const { events, eligible, hitRate, reuseRate, timing } = mixed.answerCache;
      assert.equal(events, 6);
      assert.equal(eligible, 5);
      assert.equal(hitRate, 1 / 4);
      assert.equal(reuseRate, 2 / 5);
      assert.equal(timing.untimed, 4);
      assert.equal(timing.unpaired, 5);
      assert.equal(timing.paired, 1);
      assert.equal(timing.completed, 1);
      assert.equal(timing.failed, 1);
      assert.deepEqual(timing.durationMs, { count: 2, p50: 4, p95: 70, p99: 70 });
      assert.equal(timing.pairedDurationMs.p95, 4);
      assert.equal(timing.retrievalDurationMs.p95, 11);
      assert.equal(timing.byOperation.ask.paired, 0);
      assert.equal(timing.byOperation.chat.byVectorStatus.hit, 1);
    },
  );
});

test('HTTP denials and failed retrieval never become cache lookups or token samples', async (t) => {
  const { logs, read } = await fixture(t);
  for (const statusCode of [401, 403]) {
    await logs.recordRequest({
      method: 'POST',
      path: '/api/private-resource',
      statusCode,
      durationMs: 99,
    });
  }
  await logs.recordError({ message: 'private-denial' });
  await logs.recordRetrieval({
    tool: 'vector_knowledge',
    status: 'failed',
    cacheStatus: 'bypass',
    cacheHit: false,
    sourceCount: 0,
    similarityScores: [],
    durationMs: 8,
  });
  await logs.recordAiFailure({
    operation: 'ask',
    stage: 'retrieval',
    userId: 'private-user',
    requestId: 'private-id',
    errorName: 'AiRetrievalError',
    sanitizedMessage: 'private-message',
  });

  const { lines, retrieval, vectorCache, answerCache, aiFailures, aiUsage } = report(await read());
  assert.deepEqual(lines, { total: 5, accepted: 2, ignored: 3, malformed: 0, unknown: 0 });
  assert.deepEqual(retrieval.durationMs, { count: 1, p50: 8, p95: 8, p99: 8 });
  assert.equal(retrieval.failureRate, 1);
  assert.equal(aiFailures.byStage.retrieval, 1);
  assert.equal(vectorCache.byStatus.bypass.count, 0);
  assert.equal(vectorCache.reuseRate, null);
  assert.equal(answerCache.events, 0);
  assert.equal(aiUsage.events, 0);
  assert.equal(aiUsage.totalTokens, null);
});
