import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourceProvenance } from '@onboarding/shared';
import { ASSISTANT_FAILURE_RESPONSE } from '../../../lib/assistantResponsePolicy';
import { AiPipelineError } from '../../core/errors/aiFailure';
import type { AnswerProvider } from '../../core/ports/answerProvider';
import { NoopLogService, type AiFailureLogInput, type AiUsageLogInput } from '../../logService';
import { InMemorySessionRepository, type SessionMemoryQuery } from '../../sessionRepository';
import { SourceLinkService } from '../../sourceLinkService';
import { AskService } from '../ask/ask.service';
import { ChatService } from '../chat/chat.service';
import { RagService, type RagRetriever } from '../rag/rag.service';
import { GroundedAnswerCache, type AnswerCacheMetric } from './answerCache';
import { assistantStageFailure, bypassForAnswerContext } from './assistantWorkflow';

void test('unknown errors get stage-specific safe defaults and typed denials retain their retry policy', () => {
  const raw = new Error('private internal detail');
  assert.deepEqual(assistantStageFailure('retrieval', raw), {
    errorName: 'AiRetrievalError',
    stage: 'retrieval',
    retryable: true,
    sanitizedMessage: 'Authorized onboarding retrieval failed.',
  });
  assert.deepEqual(assistantStageFailure('provider_request', raw), {
    errorName: 'AiProviderRequestError',
    stage: 'provider_request',
    retryable: true,
    sanitizedMessage: 'The assistant provider request failed.',
  });
  const denial = new AiPipelineError({
    errorName: 'NoGrant',
    stage: 'retrieval',
    retryable: false,
  });
  assert.deepEqual(assistantStageFailure('retrieval', denial), denial.failure);
});

void test('optional Ask memory and a failed memory read have different cache eligibility', () => {
  assert.equal(bypassForAnswerContext(false, undefined), false);
  assert.equal(bypassForAnswerContext(false, { status: 'unavailable' }), true);
  assert.equal(bypassForAnswerContext(true, { status: 'ready' }), true);
});

const source: SourceProvenance = {
  id: 'staff:section',
  title: 'Restricted handbook',
  excerpt: 'Use the onboarding portal.',
  sourceType: 'knowledge_base',
  metadata: { rootSourceId: 'staff', accessScope: 'staff', sourceVersionId: 'v1' },
};

type Mode =
  | 'ready'
  | 'partial'
  | 'empty'
  | 'limited'
  | 'unavailable'
  | 'web'
  | 'denied'
  | 'revoked'
  | 'timeout';

async function fixture(operation: 'ask' | 'chat') {
  let mode: Mode = 'ready';
  let generations = 0;
  let revoked = false;
  const lookups: boolean[] = [];
  const reads: SessionMemoryQuery[] = [];
  const failures: AiFailureLogInput[] = [];
  const usage: AiUsageLogInput[] = [];
  const metrics: AnswerCacheMetric[] = [];
  const logs = new NoopLogService();
  logs.recordAiFailure = async (failure) => {
    failures.push(failure);
  };
  logs.recordAiUsage = async (entry) => {
    usage.push(entry);
  };
  logs.recordAnswerCache = async (metric) => {
    metrics.push(metric);
  };
  const sessions = Object.assign(new InMemorySessionRepository(), {
    async readMemoryWindow(query: SessionMemoryQuery) {
      reads.push(query);
      if (mode === 'unavailable') throw new Error('private memory error');
      return { recent: [], preferenceCandidates: mode === 'limited' ? null : [] };
    },
  });
  const session = await sessions.create({}, 'owner');
  const scopes = async () => (mode === 'denied' || revoked ? [] : ['staff']);
  const links = new SourceLinkService(
    {
      resolveSource: async (_, options) =>
        options.allowedAccessScopes?.includes('staff') ? source : null,
    },
    scopes,
  );
  // Both planned queries keep the same adapter evidence when vector retrieval
  // fails. Only the trace can distinguish that partial result from a warm hit.
  const retrieval = new RagService(
    { search: async () => [] },
    [
      {
        id: 'staff',
        sourceKind: 'shared_directory_document',
        canHandle: () => false,
        load: async () => [],
        retrieve: async () => (mode === 'empty' ? [] : [source]),
      },
    ],
    {
      async retrieve() {
        if (mode === 'partial' || mode === 'empty') throw new Error('private retrieval error');
        return [];
      },
    },
    false,
  );
  const rag: RagRetriever = {
    async retrieve(query, options) {
      lookups.push(options.webSearchEnabled);
      assert.deepEqual(options.allowedAccessScopes, ['staff']);
      const result = await retrieval.retrieve(query, options);
      revoked = mode === 'revoked';
      return result;
    },
  };
  const provider: AnswerProvider = {
    async answer() {
      generations++;
      if (mode === 'timeout')
        throw new AiPipelineError(
          {
            errorName: 'ProviderTimeout',
            stage: 'provider_timeout',
            retryable: true,
            sanitizedMessage: 'Timed out.',
          },
          { cause: new Error('private provider error') },
        );
      const content = 'Open staff portal ' + generations + '.';
      return {
        kind: 'answered',
        content,
        citationSegments: [{ markdown: content, sourceIds: [source.id] }],
        usage: { model: 'fixture', inputTokens: 2, outputTokens: 1, totalTokens: 3 },
      };
    },
  };
  const cache = new GroundedAnswerCache({ maxEntries: 4, ttlMs: 60_000 }, logs);
  const ask = new AskService(rag, provider, logs, scopes, links, cache, sessions);
  const chat = new ChatService(sessions, rag, provider, logs, undefined, links, scopes, cache);
  const question = 'Where is the portal?';
  async function run(next: Mode) {
    mode = next;
    const webSearchEnabled = next === 'web';
    const result =
      operation === 'ask'
        ? await ask.ask(
            { question, conversationId: 'untrusted', userId: 'other', webSearchEnabled },
            'owner',
            next,
          )
        : await chat.chat(
            session.id,
            { sessionId: session.id, message: question, webSearchEnabled },
            'owner',
            next,
          );
    assert.doesNotMatch(JSON.stringify([result, metrics, failures]), /private .*error/);
    if (next === 'revoked' || next === 'denied') {
      assert.doesNotMatch(
        JSON.stringify(result),
        /Open staff portal|Restricted handbook|staff:section/,
      );
    }
    return 'message' in result ? result.message.content : result.answer;
  }
  return {
    run,
    lookups,
    reads,
    failures,
    usage,
    metrics,
    sessionId: session.id,
    calls: () => generations,
  };
}

for (const operation of ['ask', 'chat'] as const) {
  void test(
    operation + ' bypasses a warm answer for degraded evidence, incomplete memory and web search',
    async () => {
      const f = await fixture(operation);
      const first = await f.run('ready');
      assert.equal(first, 'Open staff portal 1.');
      assert.equal(await f.run('partial'), 'Open staff portal 2.');
      assert.equal(await f.run('empty'), ASSISTANT_FAILURE_RESPONSE);
      assert.equal(await f.run('limited'), 'Open staff portal 3.');
      assert.equal(await f.run('unavailable'), 'Open staff portal 4.');
      assert.equal(await f.run('web'), 'Open staff portal 5.');
      assert.equal(await f.run('ready'), first);
      assert.deepEqual(f.lookups, [false, false, false, false, false, true, false]);
      assert.equal(f.reads.length, 6);
      assert.ok(
        f.reads.every(
          (read) =>
            read.ownerId === 'owner' &&
            read.sessionId === (operation === 'ask' ? undefined : f.sessionId),
        ),
      );
      assert.deepEqual(
        f.failures.map((failure) => failure.requestId),
        ['partial', 'empty'],
      );
      assert.ok(
        f.failures.every(
          (failure) =>
            failure.operation === operation &&
            failure.retryable &&
            failure.sanitizedMessage === '2 authorized retrieval step(s) failed.',
        ),
      );
      assert.deepEqual(
        f.metrics.map((metric) => metric.cacheStatus),
        ['miss', 'bypass', 'bypass', 'bypass', 'bypass', 'hit'],
      );
      assert.equal(f.metrics[1]?.retrieval?.vectorCacheStatus, 'failed');
      assert.equal(f.calls(), 5);
      assert.equal(f.usage.length, 5);
      assert.ok(
        f.usage.every((entry) => entry.operation === operation && entry.userId === 'owner'),
      );
    },
  );

  void test(
    operation +
      ' retries only on a new call and rechecks authority before delivering a cached answer',
    async () => {
      const f = await fixture(operation);
      assert.equal(await f.run('timeout'), ASSISTANT_FAILURE_RESPONSE);
      assert.equal(f.calls(), 1);
      assert.equal(await f.run('ready'), 'Open staff portal 2.');
      assert.equal(await f.run('denied'), ASSISTANT_FAILURE_RESPONSE);
      assert.equal(await f.run('revoked'), ASSISTANT_FAILURE_RESPONSE);
      assert.equal(f.lookups.length, 3);
      assert.equal(f.calls(), 2);
      assert.equal(f.usage.length, 1);
      assert.deepEqual(
        f.failures.map((failure) => [failure.stage, failure.retryable, failure.requestId]),
        [
          ['provider_timeout', true, 'timeout'],
          ['retrieval', false, 'denied'],
          ['source_resolution', true, 'revoked'],
        ],
      );
      assert.deepEqual(
        f.metrics.map((metric) => [metric.cacheStatus, metric.status]),
        [
          ['miss', 'failed'],
          ['miss', 'completed'],
          ['hit', 'completed'],
        ],
      );
    },
  );
}
