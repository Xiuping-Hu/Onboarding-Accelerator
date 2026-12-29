import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const unregister = register({
  tsconfig: fileURLToPath(new URL('./tsconfig.json', import.meta.url)),
});
test.after(unregister);
const { compare, limits, replay, workloads } = await import('./agent-cache-comparison.ts');

test('equal budgets retain hot questions during scans at the cost of adapting to a new hot set', () => {
  const report = compare();
  assert.deepEqual(report, compare());
  assert.doesNotMatch(JSON.stringify(report), /:\s*"/);
  assert.deepEqual(limits, { maxEntries: 4, ttlMs: 60_000 });
  for (const [name, requests, lru, slru] of [
    ['repeated', 10, [8, 7], [8, 7]],
    ['oneOffStream', 14, [2, 2], [4, 4]],
    ['shift', 13, [8, 8], [2, 2]],
  ]) {
    for (const [policy, [vectorHits, answerHits]] of [
      ['lru', lru],
      ['slru', slru],
    ]) {
      assert.deepEqual(
        report[name][policy],
        {
          requests,
          denied: 0,
          vectorHits,
          checks: vectorHits,
          rejected: 0,
          searches: requests - vectorHits,
          answerHits,
          answerBypasses: 0,
          generations: requests - answerHits,
        },
        name + ' ' + policy,
      );
    }
  }
});

function sequence(prompts) {
  return [...prompts].map((prompt, now) => ({
    ...workloads.repeated[0],
    now,
    request: { ...workloads.repeated[0].request, prompt },
  }));
}

test('LRU touches a hit before evicting the least recently used key', () => {
  const decisions = replay(sequence('ABCDAEAB'), 'lru');
  for (const layer of ['vector', 'answer']) {
    assert.deepEqual(
      decisions.slice(4).map((item) => item[layer]),
      ['hit', 'miss', 'hit', 'miss'],
    );
  }
});

test('a third promotion demotes the oldest protected entry to the newest probationary position', () => {
  const decisions = replay(sequence('AABBDCCEABCD'), 'slru');
  for (const layer of ['vector', 'answer']) {
    assert.deepEqual(
      decisions.map((item) => item[layer]),
      ['miss', 'hit', 'miss', 'hit', 'miss', 'miss', 'hit', 'miss', 'hit', 'hit', 'hit', 'miss'],
    );
  }
});

test('both policies expire exactly on time, reject replaced or hidden rows and isolate grants', () => {
  for (const policy of ['lru', 'slru']) {
    const cold = { vector: 'miss', checked: false, answer: 'miss' };
    const warm = { vector: 'hit', checked: true, answer: 'hit' };
    assert.deepEqual(replay(workloads.invalidation, policy), [
      cold,
      warm,
      cold,
      { ...cold, checked: true },
      warm,
      cold,
      null,
      { vector: 'bypass', checked: true, answer: 'bypass' },
    ]);
    assert.deepEqual(compare().invalidation[policy], {
      requests: 8,
      denied: 1,
      vectorHits: 2,
      checks: 4,
      rejected: 2,
      searches: 5,
      answerHits: 2,
      answerBypasses: 1,
      generations: 5,
    });
  }
});

test('the LRU model matches both real caches decision by decision with synthetic reads', async (t) => {
  const { PgvectorRetrievalCache, vectorCacheKey } =
    await import('../apps/web/src/server/pgvectorRetrievalCache.ts');
  const { GroundedAnswerCache } =
    await import('../apps/web/src/server/modules/assistant/answerCache.ts');
  const { requireAssistantScopes } =
    await import('../apps/web/src/server/modules/assistant/assistantAccess.ts');
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  for (const [name, steps] of Object.entries(workloads)) {
    const vectors = new PgvectorRetrievalCache(limits);
    let answer;
    const answers = new GroundedAnswerCache(limits, async (event) => {
      answer = event.cacheStatus;
    });
    const actual = [];
    for (const step of steps) {
      now = step.now;
      const { ctx, request } = step;
      if (!ctx.accessScopes.length) {
        assert.throws(() => requireAssistantScopes(ctx.accessScopes));
        actual.push(null);
        continue;
      }
      const scopes = requireAssistantScopes(ctx.accessScopes);
      const revision = request.sources[0]?.metadata.sourceVersionId;
      let checked = false;
      let searches = 0;
      let generations = 0;
      const result = await vectors.retrieve(
        vectorCacheKey(request.prompt, scopes, 'offline', 1, 0),
        async (refs) => {
          checked = true;
          return refs.revision === revision ? request.sources : undefined;
        },
        async () => {
          searches++;
          return {
            sources: request.sources,
            references: revision && {
              revision,
              matches: [{ id: 'guide', rowRevision: revision, score: 1 }],
            },
          };
        },
      );
      answer = undefined;
      const reply = await answers.compose(
        ctx,
        { ...request, sources: result.sources },
        async () => {
          generations++;
          if (!revision)
            return { kind: 'unsupported', content: 'Unavailable', citationSegments: [] };
          return {
            kind: 'answered',
            content: revision,
            citationSegments: [{ markdown: revision, sourceIds: ['guide'] }],
          };
        },
      );
      assert.equal(searches, result.cacheStatus === 'hit' ? 0 : 1);
      assert.equal(generations, answer === 'hit' ? 0 : 1);
      assert.equal(reply.content, revision ?? 'Unavailable');
      actual.push({ vector: result.cacheStatus, checked, answer });
    }
    assert.deepEqual(replay(steps, 'lru'), actual, name);
  }
});
