import assert from 'node:assert/strict';
import test from 'node:test';
import { AiPipelineError, type AiFailureStage } from '../../core/errors/aiFailure';
import { DeepSeekAnswerProvider } from './deepSeekAnswerProvider';

void test('DeepSeekAnswerProvider maps answered output, citations, usage, and JSON mode', async () => {
  let requestBody: Record<string, unknown> | undefined;
  const provider = new DeepSeekAnswerProvider({
    apiKey: 'test-key',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-test',
    timeoutMs: 1000,
    maxRetries: 0,
    fetch: async (_url, init) => {
      requestBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return completionResponse(
        JSON.stringify({
          kind: 'answered',
          segments: [{ markdown: 'Submit the access form.', sourceNumbers: [1] }],
        }),
        { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      );
    },
  });

  const answer = await provider.answer({
    prompt: 'How do I request access?',
    sources: [{ id: 'team', title: 'Access guide', excerpt: 'Use the access form.' }],
  });

  assert.equal(requestBody?.model, 'deepseek-test');
  assert.equal(Array.isArray(requestBody?.messages), true);
  assert.deepEqual(requestBody?.response_format, { type: 'json_object' });
  assert.equal(answer.kind, 'answered');
  if (answer.kind !== 'answered') return;
  assert.equal(answer.content, 'Submit the access form.');
  assert.deepEqual(answer.citationSegments, [
    { markdown: 'Submit the access form.', sourceIds: ['team'] },
  ]);
  assert.deepEqual(answer.usage, {
    model: 'deepseek-test',
    inputTokens: 10,
    outputTokens: 4,
    totalTokens: 14,
  });
});

void test('DeepSeekAnswerProvider returns unsupported as an explicit normal outcome', async () => {
  const provider = createProvider(async () =>
    completionResponse(JSON.stringify({ kind: 'unsupported', subject: 'service' })),
  );

  assert.deepEqual(await provider.answer({ prompt: 'Can you order a laptop?', sources: [] }), {
    kind: 'unsupported',
    subject: 'service',
  });
});

void test('DeepSeekAnswerProvider throws typed parse, validation, and citation failures', async () => {
  const answerWith = (content: string) =>
    createProvider(async () => completionResponse(content)).answer({
      prompt: 'Who is on the team?',
      sources: [{ id: 'team', title: 'Our Team', excerpt: 'The team directory.' }],
    });

  await assertAiFailure(
    answerWith('Grounded answer without JSON.'),
    'AiOutputParseError',
    'output_parse',
  );
  await assertAiFailure(
    answerWith(JSON.stringify({ kind: 'other' })),
    'AiOutputValidationError',
    'output_validation',
  );
  await assertAiFailure(
    answerWith(
      JSON.stringify({
        kind: 'answered',
        segments: [{ markdown: 'Unknown source.', sourceNumbers: [2] }],
      }),
    ),
    'AiCitationValidationError',
    'citation_validation',
  );
});

void test('DeepSeekAnswerProvider treats empty output as a validation failure', async () => {
  const provider = createProvider(async () => completionResponse(null));

  await assertAiFailure(
    provider.answer({ prompt: 'hello', sources: [] }),
    'AiOutputValidationError',
    'output_validation',
  );
});

void test('DeepSeekAnswerProvider normalizes malformed and invalid response envelopes', async () => {
  const malformedProvider = createProvider(
    async () =>
      new Response('not-json', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );

  await assertAiFailure(
    malformedProvider.answer({ prompt: 'hello', sources: [] }),
    'AiOutputParseError',
    'output_parse',
  );

  const invalidProvider = createProvider(
    async () =>
      new Response(JSON.stringify({ choices: 42 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  await assertAiFailure(
    invalidProvider.answer({ prompt: 'hello', sources: [] }),
    'AiOutputValidationError',
    'output_validation',
  );
});

void test('DeepSeekAnswerProvider throws a typed request failure for a provider status', async () => {
  const provider = createProvider(async () => new Response('', { status: 401 }));

  await assertAiFailure(
    provider.answer({ prompt: 'hello', sources: [] }),
    'AiProviderRequestError',
    'provider_request',
    false,
  );
});

void test('DeepSeekAnswerProvider normalizes aborts as typed timeout failures', async () => {
  const provider = new DeepSeekAnswerProvider({
    apiKey: 'test-key',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-test',
    timeoutMs: 1,
    maxRetries: 0,
    fetch: async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Request aborted.', 'AbortError')),
          { once: true },
        );
      }),
  });

  await assertAiFailure(
    provider.answer({ prompt: 'hello', sources: [] }),
    'AiProviderTimeoutError',
    'provider_timeout',
    true,
  );
});

void test('DeepSeekAnswerProvider enables JSON mode and supplies schema guidance', async () => {
  let requestBody: Record<string, unknown> | undefined;
  const provider = createProvider(async (_url, init) => {
    requestBody = JSON.parse(String(init.body)) as Record<string, unknown>;
    return completionResponse('{"title":"Plan"}');
  });

  const result = await provider.generateStructured?.({
    system: 'Return JSON.',
    prompt: 'Create a plan.',
    responseSchema: {
      name: 'plan',
      schema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
      },
    },
  });

  assert.equal(result?.content, '{"title":"Plan"}');
  assert.deepEqual(requestBody?.response_format, { type: 'json_object' });
  const messages = requestBody?.messages;
  assert.ok(Array.isArray(messages));
  assert.match(String((messages[0] as { content?: unknown }).content), /plan JSON Schema/);
  assert.match(String((messages[0] as { content?: unknown }).content), /"title"/);
});

void test('DeepSeekAnswerProvider throws a configuration failure without an API key', async () => {
  const provider = new DeepSeekAnswerProvider({
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-test',
    timeoutMs: 1000,
    maxRetries: 0,
  });

  await assertAiFailure(
    provider.answer({ prompt: 'hello', sources: [] }),
    'AiProviderConfigurationError',
    'provider_configuration',
    false,
  );
});

function createProvider(
  fetch: NonNullable<ConstructorParameters<typeof DeepSeekAnswerProvider>[0]['fetch']>,
) {
  return new DeepSeekAnswerProvider({
    apiKey: 'test-key',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-test',
    timeoutMs: 1000,
    maxRetries: 0,
    fetch,
  });
}

function completionResponse(
  content: string | null,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number },
): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }], usage }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function assertAiFailure(
  promise: Promise<unknown>,
  errorName: string,
  stage: AiFailureStage,
  retryable?: boolean,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AiPipelineError);
    assert.equal(error.errorName, errorName);
    assert.equal(error.stage, stage);
    assert.equal(error.provider, 'deepseek');
    assert.equal(error.model, 'deepseek-test');
    if (retryable !== undefined) assert.equal(error.retryable, retryable);
    return true;
  });
}
