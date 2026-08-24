import assert from 'node:assert/strict';
import test from 'node:test';
import { AiPipelineError, type AiFailureStage } from '../../core/errors/aiFailure';
import { OpenAiAnswerProvider } from './openAiAnswerProvider';

void test('OpenAiAnswerProvider maps answered output, citations, usage, and JSON mode', async () => {
  let requestBody: Record<string, unknown> | undefined;
  const provider = new OpenAiAnswerProvider({
    apiKey: 'test-key',
    model: 'gpt-test',
    timeoutMs: 1000,
    maxRetries: 0,
    fetch: async (_url, init) => {
      requestBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonResponse({
        output_text: JSON.stringify({
          kind: 'answered',
          segments: [{ markdown: 'Submit the access form.', sourceNumbers: [1] }],
        }),
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      });
    },
  });

  const answer = await provider.answer({
    prompt: 'How do I request access?',
    sources: [{ id: 'team', title: 'Access guide', excerpt: 'Use the access form.' }],
  });

  assert.equal(requestBody?.model, 'gpt-test');
  assert.equal(Array.isArray(requestBody?.input), true);
  assert.deepEqual(requestBody?.text, { format: { type: 'json_object' } });
  assert.equal(answer.kind, 'answered');
  if (answer.kind !== 'answered') return;
  assert.equal(answer.content, 'Submit the access form.');
  assert.deepEqual(answer.citationSegments, [
    { markdown: 'Submit the access form.', sourceIds: ['team'] },
  ]);
  assert.deepEqual(answer.usage, {
    model: 'gpt-test',
    inputTokens: 10,
    outputTokens: 4,
    totalTokens: 14,
  });
});

void test('OpenAiAnswerProvider returns unsupported as an explicit normal outcome', async () => {
  const provider = new OpenAiAnswerProvider({
    apiKey: 'test-key',
    model: 'gpt-test',
    timeoutMs: 1000,
    maxRetries: 0,
    fetch: async () =>
      jsonResponse({
        output_text: JSON.stringify({ kind: 'unsupported', subject: 'information' }),
        usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
      }),
  });

  assert.deepEqual(await provider.answer({ prompt: 'What is our policy?', sources: [] }), {
    kind: 'unsupported',
    subject: 'information',
    usage: { model: 'gpt-test', inputTokens: 3, outputTokens: 2, totalTokens: 5 },
  });
});

void test('OpenAiAnswerProvider throws typed parse, validation, and citation failures', async () => {
  const answerWith = (output_text: string) =>
    new OpenAiAnswerProvider({
      apiKey: 'test-key',
      model: 'gpt-test',
      timeoutMs: 1000,
      maxRetries: 0,
      fetch: async () => jsonResponse({ output_text }),
    }).answer({
      prompt: 'Who is on the team?',
      sources: [{ id: 'team', title: 'Our Team', excerpt: 'The team directory.' }],
    });

  await assertAiFailure(
    answerWith('Grounded answer without JSON.'),
    'AiOutputParseError',
    'output_parse',
  );
  await assertAiFailure(
    answerWith(JSON.stringify({ segments: [] })),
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

void test('OpenAiAnswerProvider treats empty answer output as a validation failure', async () => {
  const provider = new OpenAiAnswerProvider({
    apiKey: 'test-key',
    model: 'gpt-test',
    timeoutMs: 1000,
    maxRetries: 0,
    fetch: async () => jsonResponse({ output_text: '   ' }),
  });

  await assertAiFailure(
    provider.answer({ prompt: 'hello', sources: [] }),
    'AiOutputValidationError',
    'output_validation',
  );
});

void test('OpenAiAnswerProvider rejects a valid-JSON provider envelope with invalid field types', async () => {
  const provider = new OpenAiAnswerProvider({
    apiKey: 'test-key',
    model: 'gpt-test',
    timeoutMs: 1000,
    maxRetries: 0,
    fetch: async () => jsonResponse({ output_text: 42 }),
  });

  await assertAiFailure(
    provider.answer({ prompt: 'hello', sources: [] }),
    'AiOutputValidationError',
    'output_validation',
  );
});

void test('OpenAiAnswerProvider throws a typed request failure for a provider status', async () => {
  const provider = new OpenAiAnswerProvider({
    apiKey: 'test-key',
    model: 'gpt-test',
    timeoutMs: 1000,
    maxRetries: 0,
    fetch: async () => new Response('', { status: 429 }),
  });

  await assertAiFailure(
    provider.answer({ prompt: 'hello', sources: [] }),
    'AiProviderRequestError',
    'provider_request',
    true,
  );
});

void test('OpenAiAnswerProvider normalizes aborts as typed timeout failures', async () => {
  const provider = new OpenAiAnswerProvider({
    apiKey: 'test-key',
    model: 'gpt-test',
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

void test('OpenAiAnswerProvider constrains structured responses with JSON Schema', async () => {
  let requestBody: Record<string, unknown> | undefined;
  const provider = new OpenAiAnswerProvider({
    apiKey: 'test-key',
    model: 'gpt-test',
    timeoutMs: 1000,
    maxRetries: 0,
    fetch: async (_url, init) => {
      requestBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonResponse({ output_text: '{"title":"Plan"}' });
    },
  });

  const result = await provider.generateStructured?.({
    system: 'Return JSON.',
    prompt: 'Create a plan.',
    responseSchema: {
      name: 'onboarding_plan',
      schema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
        additionalProperties: false,
      },
    },
  });

  assert.equal(result?.content, '{"title":"Plan"}');
  assert.deepEqual(requestBody?.text, {
    format: {
      type: 'json_schema',
      name: 'onboarding_plan',
      strict: true,
      schema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
        additionalProperties: false,
      },
    },
  });
});

void test('OpenAiAnswerProvider falls back to JSON mode when a schema is unsupported', async () => {
  const formats: unknown[] = [];
  const provider = new OpenAiAnswerProvider({
    apiKey: 'test-key',
    model: 'legacy-test',
    timeoutMs: 1000,
    maxRetries: 0,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { text?: { format?: unknown } };
      formats.push(body.text?.format);
      return formats.length === 1
        ? new Response('{"error":"unsupported schema"}', { status: 400 })
        : jsonResponse({ output_text: '{}' });
    },
  });

  await provider.generateStructured?.({
    system: 'Return JSON.',
    prompt: 'Create a plan.',
    responseSchema: { name: 'plan', schema: { type: 'object' } },
  });

  assert.equal(formats.length, 2);
  assert.deepEqual(formats[1], { type: 'json_object' });
});

void test('OpenAiAnswerProvider does not retry unrelated schema-request HTTP 400 responses', async () => {
  let calls = 0;
  const provider = new OpenAiAnswerProvider({
    apiKey: 'test-key',
    model: 'gpt-test',
    timeoutMs: 1000,
    maxRetries: 0,
    fetch: async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          error: { message: 'Prompt is too long.', code: 'invalid_request_error' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  await assertAiFailure(
    provider.generateStructured?.({
      system: 'Return JSON.',
      prompt: 'Create a plan.',
      responseSchema: { name: 'plan', schema: { type: 'object' } },
    }) ?? Promise.resolve(),
    'AiProviderRequestError',
    'provider_request',
    false,
  );
  assert.equal(calls, 1);
});

void test('OpenAiAnswerProvider throws a configuration failure without an API key', async () => {
  const provider = new OpenAiAnswerProvider({
    model: 'gpt-test',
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

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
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
    assert.equal(error.provider, 'openai');
    assert.equal(error.model, 'gpt-test');
    if (retryable !== undefined) assert.equal(error.retryable, retryable);
    return true;
  });
}
