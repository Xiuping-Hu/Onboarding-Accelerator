import assert from 'node:assert/strict';
import test from 'node:test';
import { ASSISTANT_FAILURE_RESPONSE } from '../../../lib/assistantResponsePolicy';
import { AiPipelineError } from '../../core/errors/aiFailure';
import { NoopLogService, type AiFailureLogInput, type AiUsageLogInput } from '../../logService';
import type { RagRetriever } from '../rag/rag.service';
import { AskService } from './ask.service';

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
