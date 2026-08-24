import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ConsoleLogService,
  FileLogService,
  NoopLogService,
  type AiFailureLogInput,
} from './logService';

void test('file log service summarizes requests, errors, and AI token usage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'onboarding-logs-'));
  const storePath = join(directory, 'events.jsonl');

  try {
    const logs = new FileLogService(storePath);
    await logs.recordRequest({
      requestId: 'request-1',
      method: 'POST',
      path: '/api/sessions/session-1/chat',
      statusCode: 200,
      durationMs: 42,
      userId: 'owner-a',
    });
    await logs.recordError({
      requestId: 'request-2',
      method: 'GET',
      path: '/api/failing',
      message: 'Failure',
      userId: 'owner-a',
    });
    await logs.recordAiUsage({
      operation: 'chat',
      userId: 'owner-a',
      sessionId: 'session-1',
      usage: {
        model: 'test-model',
        inputTokens: 1_000,
        outputTokens: 500,
        totalTokens: 1_500,
      },
    });
    await logs.recordAiUsage({
      operation: 'ask',
      userId: 'owner-a',
      usage: {
        model: 'test-model',
        inputTokens: 500,
        outputTokens: 250,
        totalTokens: 750,
      },
    });
    await logs.recordAiFailure({
      errorName: 'AiProviderTimeoutError',
      userId: 'owner-a',
      operation: 'chat',
      stage: 'provider_timeout',
      requestId: 'request-3',
      sessionId: 'session-1',
      provider: 'test-provider',
      model: 'test-model',
      retryable: true,
      sanitizedMessage: 'The provider request timed out.',
    });

    const summary = await logs.summarize();

    assert.equal(summary.eventsTotal, 5);
    assert.equal(summary.requestsTotal, 1);
    assert.equal(summary.errorsTotal, 2);
    assert.equal(summary.aiUsage.requests, 2);
    assert.equal(summary.aiUsage.inputTokens, 1_500);
    assert.equal(summary.aiUsage.outputTokens, 750);
    assert.equal(summary.aiUsage.totalTokens, 2_250);
    assert.equal(summary.aiUsage.byModel['test-model']?.requests, 2);

    const recent = await logs.listRecent(2);

    assert.deepEqual(
      recent.events.map((event) => event.type),
      ['ai_usage', 'ai_usage'],
    );
    assert.equal(recent.events[0]?.usage?.totalTokens, 750);

    const persistedEvents = (await readFile(storePath, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const failure = persistedEvents.at(-1);

    assert.equal(failure?.type, 'ai_failure');
    assert.equal(failure?.level, 'error');
    assert.equal(failure?.errorName, 'AiProviderTimeoutError');
    assert.equal(failure?.userId, 'owner-a');
    assert.equal(failure?.operation, 'chat');
    assert.equal(failure?.stage, 'provider_timeout');
    assert.equal(failure?.requestId, 'request-3');
    assert.equal(failure?.sessionId, 'session-1');
    assert.equal(failure?.provider, 'test-provider');
    assert.equal(failure?.model, 'test-model');
    assert.equal(failure?.retryable, true);
    assert.equal(failure?.sanitizedMessage, 'The provider request timed out.');
    assert.equal(typeof failure?.id, 'string');
    assert.equal(failure?.occurredAt, failure?.timestamp);
    assert.equal(
      recent.events.some((event) => event.type === ('ai_failure' as never)),
      false,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test('AI failure logging only persists the redacted contract', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'onboarding-private-ai-logs-'));
  const storePath = join(directory, 'events.jsonl');

  try {
    const logs = new FileLogService(storePath);
    const input = {
      errorName: 'AiOutputValidationError',
      userId: 'owner-b',
      operation: 'ask',
      stage: 'output_validation',
      sanitizedMessage: 'The response did not match the expected schema.',
      prompt: 'private prompt',
      sources: ['private source'],
      rawOutput: 'private output',
      stack: 'private stack',
    } as AiFailureLogInput & {
      prompt: string;
      sources: string[];
      rawOutput: string;
      stack: string;
    };

    await logs.recordAiFailure(input);

    const persisted = JSON.parse((await readFile(storePath, 'utf8')).trim()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(
      ['prompt', 'sources', 'rawOutput', 'stack'].filter((field) => field in persisted),
      [],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test('file log service continues reading legacy events', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'onboarding-legacy-logs-'));
  const storePath = join(directory, 'events.jsonl');

  try {
    await writeFile(
      storePath,
      `${JSON.stringify({
        id: 'legacy-error',
        timestamp: '2026-01-01T00:00:00.000Z',
        level: 'error',
        type: 'error',
        message: 'Legacy failure',
      })}\n`,
      'utf8',
    );

    const logs = new FileLogService(storePath);
    const summary = await logs.summarize();
    const recent = await logs.listRecent();

    assert.equal(summary.eventsTotal, 1);
    assert.equal(summary.errorsTotal, 1);
    assert.equal(recent.events[0]?.id, 'legacy-error');
    assert.equal(recent.events[0]?.message, 'Legacy failure');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test('console and noop log services implement private AI failure recording', async () => {
  const originalConsoleError = console.error;
  const output: string[] = [];
  console.error = (message?: unknown) => output.push(String(message));

  try {
    const input: AiFailureLogInput = {
      errorName: 'AiRetrievalError',
      userId: 'owner-c',
      operation: 'ask',
      stage: 'retrieval',
      retryable: true,
    };

    await new ConsoleLogService().recordAiFailure(input);
    await new NoopLogService().recordAiFailure(input);

    const persisted = JSON.parse(output[0] ?? '{}') as Record<string, unknown>;
    assert.equal(persisted.type, 'ai_failure');
    assert.equal(persisted.errorName, 'AiRetrievalError');
    assert.equal(persisted.userId, 'owner-c');
    assert.equal(persisted.stage, 'retrieval');
  } finally {
    console.error = originalConsoleError;
  }
});
