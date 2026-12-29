import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import { AiPipelineError } from '../../core/errors/aiFailure';
import { OpenAiEmbeddingService } from '../../embeddingService';
import { DeepSeekAnswerProvider } from './deepSeekAnswerProvider';
import { OpenAiAnswerProvider } from './openAiAnswerProvider';
import { deepSeekFetch, openAiFetch } from './providerFetch';

const environment = process.env;
beforeEach(() => {
  process.env = { NODE_ENV: 'test', DEPLOYMENT_PROFILE: 'hobby' };
});
afterEach(() => {
  process.env = environment;
});

const cloud = {
  apiKey: 'test-key',
  baseUrl: 'https://example.invalid',
  model: 'test-model',
  timeoutMs: 1_000,
  maxRetries: 0,
};

void test('Hobby blocks direct transcription, embedding and model transport before fetch', async (t) => {
  const calls = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 400 }));
  for (const path of ['audio/transcriptions', 'embeddings', 'responses']) {
    await assert.rejects(openAiFetch('https://example.invalid/' + path, {}), /hobby/i);
  }
  await assert.rejects(deepSeekFetch('https://example.invalid/chat/completions', {}), /hobby/i);
  assert.equal(await new OpenAiEmbeddingService(cloud).embed('private'), undefined);
  process.env.DEPLOYMENT_PROFILE = 'invalid';
  await assert.rejects(openAiFetch('https://example.invalid', {}), /DEPLOYMENT_PROFILE/);
  assert.equal(calls.mock.callCount(), 0);
});

void test('Hobby blocks preconfigured cloud clients even with a custom transport', async (t) => {
  const fetch = t.mock.fn(async () => new Response(null, { status: 400 }));
  const disabled = (error: unknown) =>
    error instanceof AiPipelineError &&
    error.failure.stage === 'provider_configuration' &&
    !error.failure.retryable;
  for (const provider of [
    new OpenAiAnswerProvider({ ...cloud, fetch }),
    new DeepSeekAnswerProvider({ ...cloud, fetch }),
  ]) {
    await assert.rejects(provider.answer({ prompt: 'private', sources: [] }), disabled);
    await assert.rejects(
      provider.generateStructured({ prompt: 'private', system: 'test' }),
      disabled,
    );
  }
  assert.equal(fetch.mock.callCount(), 0);
});
