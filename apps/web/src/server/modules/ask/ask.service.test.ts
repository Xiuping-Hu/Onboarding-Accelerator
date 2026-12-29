import assert from 'node:assert/strict';
import test from 'node:test';
import { ASSISTANT_FAILURE_RESPONSE } from '../../../lib/assistantResponsePolicy';
import { AiPipelineError } from '../../core/errors/aiFailure';
import { NoopLogService, type AiFailureLogInput, type AiUsageLogInput } from '../../logService';
import type { RagRetriever } from '../rag/rag.service';
import { AskService } from './ask.service';
import { GroundedAnswerCache } from '../assistant/answerCache';
import { InMemorySessionRepository } from '../../sessionRepository';

void test('ask rechecks permissions, retrieval and links on a cache hit, with no repeated billing', async () => {
  const logs = new CapturingLogService();
  const cache = new GroundedAnswerCache({ maxEntries: 5, ttlMs: 10_000 });
  let generations = 0;
  let checks = 0;
  let lookups = 0;
  let linkChecks = 0;
  let version = 'v1';
  let denied = false;
  const service = new AskService(
    {
      async retrieve(query, options) {
        lookups++;
        assert.deepEqual(options.allowedAccessScopes, ['all_users']);
        return ragWithSources([
          {
            id: 'doc',
            title: 'Handbook',
            excerpt: 'Start here.',
            sourceType: 'knowledge_base',
            metadata: { sourceVersionId: version },
          },
        ]).retrieve(query, options);
      },
    },
    {
      async answer() {
        generations++;
        return {
          kind: 'answered',
          content: 'Open the portal.',
          citationSegments: [{ markdown: 'Open the portal.', sourceIds: ['doc'] }],
          usage: { model: 'test', inputTokens: 4, outputTokens: 2, totalTokens: 6 },
        };
      },
    },
    logs,
    async () => {
      checks++;
      return ['all_users'];
    },
    {
      async resolveSources(sources) {
        linkChecks++;
        return denied ? { sources: [], status: 'unavailable' } : { sources, status: 'ready' };
      },
    },
    cache,
  );
  const run = () => service.ask({ question: 'Where do I get help?', userId: 'untrusted' }, 'owner');
  const first = await run();
  const second = await run();
  assert.equal(first.answer, second.answer);
  assert.equal(first.usage?.totalTokens, 6);
  assert.equal(second.usage, undefined);
  assert.equal(generations, 1);
  assert.equal(logs.usage.length, 1);
  denied = true;
  const unavailable = await run();
  assert.equal(unavailable.answer, ASSISTANT_FAILURE_RESPONSE);
  assert.deepEqual(unavailable.sources, []);
  assert.deepEqual(unavailable.citationSegments, []);
  denied = false;
  version = 'v2';
  await run();
  assert.deepEqual([generations, checks, lookups, linkChecks], [2, 4, 4, 4]);
});

void test('ask reads explicit owner preferences without taking session or identity from the body', async () => {
  const sessions = new InMemorySessionRepository();
  const previous = await sessions.create({}, 'alice');
  previous.chatHistory.push({
    id: '1',
    role: 'user',
    content: 'Remember I prefer English',
    createdAt: new Date().toISOString(),
  });
  await sessions.save(previous, 'alice');
  const histories: unknown[] = [];
  const service = new AskService(
    ragWithSources([]),
    {
      async answer(input) {
        histories.push(input.chatHistory?.map((message) => message.content));
        return { kind: 'unsupported', subject: 'information' };
      },
    },
    new NoopLogService(),
    undefined,
    undefined,
    undefined,
    sessions,
  );
  for (const identity of ['alice', 'bob']) {
    await service.ask(
      { question: 'Where do I start?', userId: 'alice', conversationId: previous.id },
      identity,
    );
  }
  assert.deepEqual(histories, [
    [JSON.stringify({ replyPreferences: { language: 'English' } })],
    [],
  ]);
});

void test('ask resolves current scopes from the authenticated account before every retrieval', async () => {
  const observed: Array<string[] | undefined> = [];
  const accounts: string[] = [];
  const logs = new CapturingLogService();
  const service = new AskService(
    {
      async retrieve(query, options) {
        observed.push(options.allowedAccessScopes);
        return ragWithSources([]).retrieve(query, options);
      },
    },
    { answer: async () => ({ kind: 'unsupported', subject: 'unknown' }) },
    logs,
    async (account) => {
      accounts.push(account);
      return accounts.length === 1 ? ['finance'] : [];
    },
  );
  const request = { question: 'Where is the handbook?', userId: 'untrusted-body-user' };
  await service.ask(request, 'signed-in-account');
  const denied = await service.ask(request, 'signed-in-account');
  assert.deepEqual(accounts, ['signed-in-account', 'signed-in-account']);
  assert.deepEqual(observed, [['finance']]);
  assert.equal(denied.answer, ASSISTANT_FAILURE_RESPONSE);
  assert.equal(logs.failures.length, 1);
  assert.equal(logs.failures[0]?.retryable, false);
});

void test('ask never sends a question to retrieval or the model when scope resolution fails', async () => {
  const logs = new CapturingLogService();
  const calls: string[] = [];
  const service = new AskService(
    {
      async retrieve(query, options) {
        calls.push('retrieval');
        return ragWithSources([]).retrieve(query, options);
      },
    },
    {
      async answer() {
        calls.push('model');
        return { kind: 'unsupported', subject: 'information' };
      },
    },
    logs,
    async () => {
      throw new Error('private membership details');
    },
  );
  const result = await service.ask({ question: 'Benefits' }, 'signed-in-account');
  assert.deepEqual(calls, []);
  assert.equal(result.answer, ASSISTANT_FAILURE_RESPONSE);
  assert.equal(logs.failures[0]?.stage, 'retrieval');
  assert.doesNotMatch(JSON.stringify([result, logs.failures]), /private membership/);
});

void test('ask returns a direct answer with only cited sources', async () => {
  const logs = new CapturingLogService();
  const service = new AskService(
    ragWithSources([
      { id: 'used', title: 'Handbook', excerpt: 'Use the portal.' },
      { id: 'unused', title: 'Other', excerpt: 'Not used.' },
    ]),
    {
      answer: async () => ({
        kind: 'answered',
        content: 'Submit the request in the IT portal.',
        citationSegments: [
          { markdown: 'Submit the request in the IT portal.', sourceIds: ['used'] },
        ],
      }),
    },
    logs,
  );

  const response = await service.ask(
    { question: 'How do I request access?', webSearchEnabled: false },
    'trusted-user',
    'request-ask',
  );

  assert.equal(response.answer, 'Submit the request in the IT portal.');
  assert.deepEqual(
    response.sources.map((source) => source.id),
    ['used'],
  );
  assert.equal(logs.failures.length, 0);
});

void test('ask provides a section link for the authorized evidence used in the answer', async () => {
  const service = new AskService(
    ragWithSources([
      {
        id: 'guide-chunk-2',
        title: 'Guide',
        excerpt: 'Set up the portal.',
        metadata: { sectionKey: 'access', sourceVersionId: 'v2' },
      },
    ]),
    {
      answer: async () => ({
        kind: 'answered',
        content: 'Set up the portal.',
        citationSegments: [{ markdown: 'Set up the portal.', sourceIds: ['guide-chunk-2'] }],
      }),
    },
    new CapturingLogService(),
  );
  const result = await service.ask({ question: 'Where do I start?' }, 'employee');
  assert.equal(result.sources[0]?.href, '/api/sources/guide-chunk-2?version=v2&section=access');
});

void test('ask uses one plain unsupported sentence without internal state', async () => {
  const service = new AskService(
    ragWithSources([]),
    { answer: async () => ({ kind: 'unsupported', subject: 'service' }) },
    new CapturingLogService(),
  );

  const response = await service.ask(
    { question: 'Can you submit payroll for me?', webSearchEnabled: false },
    'trusted-user',
  );

  assert.equal(response.answer, "Sorry, we don't offer that service.");
  assert.deepEqual(response.sources, []);
  assert.deepEqual(response.citationSegments, []);
  assert.doesNotMatch(response.answer, /payroll|retriev|source|context|model|provider/i);
});

void test('ask hides provider errors and logs the authenticated user rather than body userId', async () => {
  const logs = new CapturingLogService();
  const service = new AskService(
    ragWithSources([]),
    {
      answer: async () => {
        throw new AiPipelineError({
          errorName: 'AiProviderRequestError',
          stage: 'provider_request',
          provider: 'private-provider',
          retryable: true,
          sanitizedMessage: 'Provider returned status 500.',
        });
      },
    },
    logs,
  );

  const response = await service.ask(
    {
      question: 'Tell me the policy.',
      userId: 'forged-user',
      conversationId: 'conversation-1',
      webSearchEnabled: false,
    },
    'trusted-user',
    'request-ask',
  );

  assert.equal(response.answer, ASSISTANT_FAILURE_RESPONSE);
  assert.doesNotMatch(response.answer, /private-provider|status 500|AiProviderRequestError/i);
  assert.equal(logs.failures.length, 1);
  assert.deepEqual(logs.failures[0], {
    errorName: 'AiProviderRequestError',
    stage: 'provider_request',
    provider: 'private-provider',
    retryable: true,
    sanitizedMessage: 'Provider returned status 500.',
    operation: 'ask',
    userId: 'trusted-user',
    requestId: 'request-ask',
    sessionId: 'conversation-1',
  });
});

void test('ask keeps a valid answer when usage logging fails', async () => {
  const logs = new CapturingLogService();
  logs.throwOnUsage = true;
  const service = new AskService(
    ragWithSources([]),
    {
      answer: async () => ({
        kind: 'answered',
        content: 'Open the IT portal.',
        citationSegments: [{ markdown: 'Open the IT portal.', sourceIds: [] }],
        usage: {
          model: 'test-model',
          inputTokens: 4,
          outputTokens: 4,
          totalTokens: 8,
        },
      }),
    },
    logs,
  );

  const response = await service.ask(
    { question: 'Where do I start?', webSearchEnabled: false },
    'trusted-user',
  );

  assert.equal(response.answer, 'Open the IT portal.');
});

class CapturingLogService extends NoopLogService {
  readonly failures: AiFailureLogInput[] = [];
  readonly usage: AiUsageLogInput[] = [];
  throwOnUsage = false;

  override async recordAiFailure(input: AiFailureLogInput): Promise<void> {
    this.failures.push(input);
  }

  override async recordAiUsage(input: AiUsageLogInput): Promise<void> {
    if (this.throwOnUsage) throw new Error('private usage log path');
    this.usage.push(input);
  }
}

function ragWithSources(
  sources: Awaited<ReturnType<RagRetriever['retrieve']>>['sources'],
): RagRetriever {
  return {
    retrieve: async (query) => ({
      query,
      sources,
      knowledgeBaseSources: sources,
      webSources: [],
    }),
  };
}
