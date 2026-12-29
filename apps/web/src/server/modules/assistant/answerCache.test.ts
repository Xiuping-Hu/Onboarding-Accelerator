import assert from 'node:assert/strict';
import test from 'node:test';
import type { AnswerRequest } from '../../core/ports/answerProvider';
import {
  GroundedAnswerCache,
  type AnswerCacheContext,
  type AnswerCacheMetric,
} from './answerCache';
import type { MaterializedAssistantAnswer } from './assistantResponse';

const evidence = {
  id: 'handbook',
  title: 'Guide',
  sourceType: 'knowledge_base' as const,
  excerpt: 'Open the portal.',
  metadata: { sourceVersionId: 'published-1', accessScope: 'employees' },
};
const request: AnswerRequest = { prompt: 'Where is the handbook?', sources: [evidence] };
const context: AnswerCacheContext = {
  operation: 'ask',
  ownerId: 'alice',
  accessScopes: ['employees', 'all_users'],
};
const answer = (): MaterializedAssistantAnswer => ({
  kind: 'answered',
  content: 'Open the portal.',
  citationSegments: [{ markdown: 'Open the portal.', sourceIds: ['handbook'] }],
  usage: { model: 'local', inputTokens: 2, outputTokens: 1, totalTokens: 3 },
});

void test('one provider call under load, cloned answers, only the first response carries usage', async () => {
  const events: unknown[] = [];
  const cache = new GroundedAnswerCache({ maxEntries: 2, ttlMs: 5000 }, async (metric) => {
    events.push(metric);
  });
  let calls = 0;
  const run = () =>
    cache.compose(context, request, async () => {
      calls++;
      return answer();
    });
  const replies = await Promise.all(Array.from({ length: 32 }, run));
  assert.equal(calls, 1);
  assert.equal(replies.filter((reply) => reply.usage).length, 1);
  replies[0]!.citationSegments[0]!.sourceIds.length = 0;
  assert.deepEqual(replies[1]?.citationSegments[0]?.sourceIds, ['handbook']);
  assert.deepEqual((await run()).citationSegments[0]?.sourceIds, ['handbook']);
  assert.equal(calls, 1);
  assert.equal(events.length, 33);
  assert.deepEqual(events.at(-1), { operation: 'ask', cacheStatus: 'hit' });
  assert.doesNotMatch(JSON.stringify(events), /alice|portal|employees|handbook/);
});

void test('settled timings follow each caller through coalesced failure, recovery and bypass', async (t) => {
  let clock = 10;
  t.mock.method(performance, 'now', () => clock);
  const events: AnswerCacheMetric[] = [];
  const cache = new GroundedAnswerCache(
    { maxEntries: 5, ttlMs: 5000 },
    {
      async recordAnswerCache(event) {
        events.push(event);
        throw new Error('offline sink');
      },
    },
  );
  let reject!: (error: Error) => void;
  const blocked = new Promise<MaterializedAssistantAnswer>((_, fail) => {
    reject = fail;
  });
  const run = (durationMs: number) =>
    cache.compose(
      { ...context, retrieval: { durationMs, vectorCacheStatus: 'hit' } },
      request,
      () => blocked,
    );
  const first = run(21);
  clock = 16;
  const joined = run(5);
  await Promise.resolve();
  assert.equal(events.length, 0);
  clock = 30;
  reject(new Error('private failure'));
  const failed = await Promise.allSettled([first, joined]);
  assert.ok(failed.every((result) => result.status === 'rejected'));
  await cache.compose(context, request, async () => {
    clock += 11;
    return answer();
  });
  await cache.compose(context, request, async () => answer());
  await cache.compose({ ...context, partialFailure: true }, request, async () => ({
    ...answer(),
    kind: 'failed',
  }));
  assert.equal(events.length, 5);
  assert.deepEqual(
    events.map((event) => event.durationMs),
    [20, 14, 11, 0, 0],
  );
  assert.deepEqual(
    events.map((event) => [event.cacheStatus, event.status, event.retrieval?.durationMs]),
    [
      ['miss', 'failed', 21],
      ['coalesced', 'failed', 5],
      ['miss', 'completed', undefined],
      ['hit', 'completed', undefined],
      ['bypass', 'failed', undefined],
    ],
  );
  assert.doesNotMatch(JSON.stringify(events), /private|alice|portal|employees|handbook/);
});

void test('cache partitions by owner, permission, turn, question, ordered passages and revision', async () => {
  const cache = new GroundedAnswerCache({ maxEntries: 20, ttlMs: 10_000 });
  let calls = 0;
  const run = (ctx = context, req = request) =>
    cache.compose(ctx, req, async () => {
      calls++;
      return answer();
    });
  await run();
  await run({ ...context, accessScopes: [...context.accessScopes].reverse() });
  assert.equal(calls, 1);
  await run({ ...context, ownerId: 'bob' });
  await run({ ...context, accessScopes: ['all_users'] });
  await run({ ...context, operation: 'chat', sessionId: 'chat-1' });
  await run({ ...context, operation: 'chat', sessionId: 'chat-2' });
  await run(context, { ...request, prompt: 'Where is the directory?' });
  await run(context, { ...request, sources: [{ ...evidence, excerpt: 'Updated' }] });
  await run(context, {
    ...request,
    sources: [{ ...evidence, metadata: { ...evidence.metadata, sourceVersionId: 'published-2' } }],
  });
  const appendix = { ...evidence, id: 'appendix' };
  await run(context, { ...request, sources: [evidence, appendix] });
  await run(context, { ...request, sources: [appendix, evidence] });
  assert.equal(calls, 10);
});

void test('degraded retrieval, private prompts, history, web and unversioned passages bypass caching', async () => {
  const cache = new GroundedAnswerCache({ maxEntries: 20, ttlMs: 10_000 });
  const cases: [AnswerCacheContext, AnswerRequest][] = [
    [{ ...context, partialFailure: true }, request],
    [{ ...context, webSearchEnabled: true }, request],
    [{ ...context, ownerId: '' }, request],
    [{ ...context, accessScopes: [] }, request],
    [context, { ...request, prompt: 'My password is very private' }],
    [context, { ...request, prompt: 'Please contact alice@example.invalid' }],
    [
      context,
      {
        ...request,
        chatHistory: [
          { id: '1', role: 'user', createdAt: '2026-01-01', content: 'Prior question' },
        ],
      },
    ],
    [context, { ...request, sources: [] }],
    [context, { ...request, sources: [{ ...evidence, sourceType: 'web' }] }],
    [context, { ...request, sources: [{ ...evidence, metadata: undefined }] }],
  ];
  let calls = 0;
  for (const [ctx, req] of cases) {
    for (let i = 0; i < 2; i++)
      await cache.compose(ctx, req, async () => {
        calls++;
        return answer();
      });
  }
  assert.equal(calls, cases.length * 2);
});

void test('LRU, expiry, disabled settings and upstream failure do not retain stale results', async () => {
  let now = 0;
  let calls = 0;
  const cache = new GroundedAnswerCache(
    { maxEntries: 2, ttlMs: 10 },
    async () => {
      throw new Error('offline');
    },
    () => now,
  );
  const run = (ownerId: string) =>
    cache.compose({ ...context, ownerId }, request, async () => {
      calls++;
      return answer();
    });
  for (const id of ['a', 'b', 'a', 'c', 'b']) await run(id);
  assert.equal(calls, 4);
  now = 10;
  await run('b');
  assert.equal(calls, 5);
  await assert.rejects(
    cache.compose(context, request, async () => {
      throw new Error('upstream');
    }),
    /upstream/,
  );
  for (const result of [
    { ...answer(), kind: 'unsupported' as const },
    { ...answer(), kind: 'failed' as const },
    { ...answer(), citationSegments: [] },
    { ...answer(), citationSegments: [{ markdown: 'Bad', sourceIds: ['unknown'] }] },
  ]) {
    assert.equal((await cache.compose(context, request, async () => result)).kind, result.kind);
  }
  await run('alice');
  assert.equal(calls, 6);
  for (const limits of [
    { maxEntries: 0, ttlMs: 1 },
    { maxEntries: 1, ttlMs: 0 },
  ]) {
    const off = new GroundedAnswerCache(limits);
    for (let i = 0; i < 2; i++)
      await off.compose(context, request, async () => {
        calls++;
        return answer();
      });
  }
  assert.equal(calls, 10);
});
