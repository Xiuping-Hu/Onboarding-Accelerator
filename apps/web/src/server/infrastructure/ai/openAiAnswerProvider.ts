import type { AiUsageStats } from '@onboarding/shared';
import { z } from 'zod';
import {
  AiPipelineError,
  isAiPipelineError,
  type AiFailureStage,
} from '../../core/errors/aiFailure';
import type {
  AnswerProvider,
  AnswerRequest,
  AnswerResult,
  StructuredOutputRequest,
  StructuredOutputResult,
} from '../../core/ports/answerProvider';
import {
  buildGroundedPrompt,
  formatGroundedHistory,
  onboardingSystemPrompt,
  parseGroundedAnswer,
} from './groundedPrompt';
import { isHobbyProfile } from '../../deploymentProfile';
import { openAiFetch } from './providerFetch';

export interface OpenAiAnswerProviderConfig {
  apiKey?: string;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  fetch?: typeof openAiFetch;
}

export class OpenAiAnswerProvider implements AnswerProvider {
  constructor(private readonly config: OpenAiAnswerProviderConfig) {}

  async answer(input: AnswerRequest): Promise<AnswerResult> {
    if (isHobbyProfile() || !this.config.apiKey) {
      throw providerError(this.config, {
        errorName: 'AiProviderConfigurationError',
        stage: 'provider_configuration',
        retryable: false,
        sanitizedMessage: 'The AI provider is not configured.',
      });
    }

    const response = await fetchWithRetries(
      'https://api.openai.com/v1/responses',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.config.model,
          input: [
            {
              role: 'system',
              content: onboardingSystemPrompt,
            },
            ...formatGroundedHistory(input.chatHistory),
            {
              role: 'user',
              content: buildGroundedPrompt(input.prompt, input.sources, input.guideNodeIds ?? []),
            },
          ],
          text: { format: { type: 'json_object' } },
        }),
      },
      {
        timeoutMs: this.config.timeoutMs,
        maxRetries: this.config.maxRetries,
      },
      this.config.fetch ?? openAiFetch,
    );

    if (!response.ok) throw requestStatusError(response.status, this.config);

    const payload = await readResponsePayload(response, this.config);
    const content = extractOutputText(payload);
    if (!content) {
      throw providerError(this.config, {
        errorName: 'AiOutputValidationError',
        stage: 'output_validation',
        retryable: false,
        sanitizedMessage: 'The AI provider returned an empty answer.',
      });
    }
    const answer = parseGroundedAnswer(content, input.sources, {
      userPrompt: input.prompt,
      provider: 'openai',
      model: this.config.model,
    });
    const usage = extractUsageStats(payload, this.config);

    return usage ? { ...answer, usage } : answer;
  }

  async generateStructured(input: StructuredOutputRequest): Promise<StructuredOutputResult> {
    if (isHobbyProfile() || !this.config.apiKey) {
      throw providerError(this.config, {
        errorName: 'AiProviderConfigurationError',
        stage: 'provider_configuration',
        retryable: false,
        sanitizedMessage: 'The AI provider is not configured.',
      });
    }
    const request = (format: Record<string, unknown>) =>
      fetchWithRetries(
        'https://api.openai.com/v1/responses',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.config.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: this.config.model,
            input: [
              { role: 'system', content: input.system },
              { role: 'user', content: input.prompt },
            ],
            text: { format },
          }),
        },
        { timeoutMs: this.config.timeoutMs, maxRetries: this.config.maxRetries },
        this.config.fetch ?? openAiFetch,
      );

    let response = await request(
      input.responseSchema
        ? {
            type: 'json_schema',
            name: input.responseSchema.name,
            strict: true,
            schema: input.responseSchema.schema,
          }
        : { type: 'json_object' },
    );

    // Older compatible models can support JSON mode without supporting strict schemas.
    // Keep generation available while the application validator remains authoritative.
    if (
      response.status === 400 &&
      input.responseSchema &&
      (await isUnsupportedSchemaResponse(response))
    ) {
      console.warn(
        JSON.stringify({
          event: 'ai.structured_output.schema_fallback',
          provider: 'openai',
          model: this.config.model,
        }),
      );
      response = await request({ type: 'json_object' });
    }
    if (!response.ok) throw requestStatusError(response.status, this.config);
    const payload = await readResponsePayload(response, this.config);
    const content = extractOutputText(payload);
    if (!content) {
      throw providerError(this.config, {
        errorName: 'AiOutputValidationError',
        stage: 'output_validation',
        retryable: false,
        sanitizedMessage: 'The AI provider returned an empty structured response.',
      });
    }
    const usage = extractUsageStats(payload, this.config);
    return usage ? { content, usage } : { content };
  }
}

async function isUnsupportedSchemaResponse(response: Response): Promise<boolean> {
  try {
    const body = (await response.clone().text()).slice(0, 4096);
    return /(?:(?:unsupported|not supported|does not support).{0,80}(?:json[_ -]?schema|structured outputs?|text\.format|schema)|(?:json[_ -]?schema|structured outputs?|text\.format|schema).{0,80}(?:unsupported|not supported|does not support))/i.test(
      body,
    );
  } catch {
    return false;
  }
}

interface OpenAiResponse {
  output_text?: string;
  output?: Array<{
    content?: Array<{
      text?: string;
    }>;
  }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
}

const OpenAiResponseSchema = z
  .object({
    output_text: z.string().optional(),
    output: z
      .array(
        z
          .object({
            content: z.array(z.object({ text: z.string().optional() }).passthrough()).optional(),
          })
          .passthrough(),
      )
      .optional(),
    usage: z
      .object({
        input_tokens: z.number().optional(),
        output_tokens: z.number().optional(),
        total_tokens: z.number().optional(),
      })
      .passthrough()
      .optional()
      .catch(undefined),
  })
  .passthrough();

async function fetchWithRetries(
  url: string,
  init: RequestInit,
  options: { timeoutMs: number; maxRetries: number },
  fetchImpl: typeof openAiFetch,
): Promise<Response> {
  let lastError: AiPipelineError | undefined;

  for (let attempt = 0; attempt <= options.maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs);

    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      if (response.ok || !isRetryableStatus(response.status) || attempt === options.maxRetries) {
        return response;
      }
      lastError = requestStatusError(response.status, {
        model: extractRequestModel(init),
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });
    } catch (error) {
      lastError = isAiPipelineError(error)
        ? error
        : providerError(
            {
              model: extractRequestModel(init),
              timeoutMs: options.timeoutMs,
              maxRetries: options.maxRetries,
            },
            controller.signal.aborted || isAbortError(error)
              ? {
                  errorName: 'AiProviderTimeoutError',
                  stage: 'provider_timeout',
                  retryable: true,
                  sanitizedMessage: 'The AI provider request timed out.',
                }
              : {
                  errorName: 'AiProviderRequestError',
                  stage: 'provider_request',
                  retryable: true,
                  sanitizedMessage: 'The AI provider request failed.',
                },
            error,
          );
      if (attempt === options.maxRetries) {
        throw lastError;
      }
    } finally {
      clearTimeout(timeout);
    }

    await delay(250 * 2 ** attempt);
  }

  throw (
    lastError ??
    providerError(
      {
        model: extractRequestModel(init),
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      },
      {
        errorName: 'AiProviderRequestError',
        stage: 'provider_request',
        retryable: true,
        sanitizedMessage: 'The AI provider request failed.',
      },
    )
  );
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readResponsePayload(
  response: Response,
  config: Pick<OpenAiAnswerProviderConfig, 'model' | 'timeoutMs' | 'maxRetries'>,
): Promise<OpenAiResponse> {
  try {
    const decoded = await response.json();
    const parsed = OpenAiResponseSchema.safeParse(decoded);
    if (!parsed.success) {
      throw providerError(config, {
        errorName: 'AiOutputValidationError',
        stage: 'output_validation',
        retryable: false,
        sanitizedMessage: 'The AI provider response did not match the expected envelope.',
      });
    }
    return parsed.data;
  } catch (error) {
    if (isAiPipelineError(error)) throw error;
    throw providerError(
      config,
      {
        errorName: 'AiOutputParseError',
        stage: 'output_parse',
        retryable: false,
        sanitizedMessage: 'The AI provider response was not valid JSON.',
      },
      error,
    );
  }
}

function requestStatusError(
  status: number,
  config: Pick<OpenAiAnswerProviderConfig, 'model' | 'timeoutMs' | 'maxRetries'>,
): AiPipelineError {
  if (status === 408) {
    return providerError(config, {
      errorName: 'AiProviderTimeoutError',
      stage: 'provider_timeout',
      retryable: true,
      sanitizedMessage: 'The AI provider request timed out.',
    });
  }
  return providerError(config, {
    errorName: 'AiProviderRequestError',
    stage: 'provider_request',
    retryable: isRetryableStatus(status),
    sanitizedMessage: 'The AI provider request was rejected.',
  });
}

function providerError(
  config: Pick<OpenAiAnswerProviderConfig, 'model' | 'timeoutMs' | 'maxRetries'>,
  failure: {
    errorName: string;
    stage: AiFailureStage;
    retryable: boolean;
    sanitizedMessage: string;
  },
  cause?: unknown,
): AiPipelineError {
  return new AiPipelineError(
    { ...failure, provider: 'openai', model: config.model },
    cause === undefined ? undefined : { cause },
  );
}

function extractRequestModel(init: RequestInit): string {
  try {
    const body = JSON.parse(String(init.body)) as { model?: unknown };
    return typeof body.model === 'string' ? body.model : 'unknown';
  } catch {
    return 'unknown';
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function extractOutputText(payload: OpenAiResponse): string | undefined {
  if (payload.output_text?.trim()) {
    return payload.output_text.trim();
  }

  return payload.output
    ?.flatMap((item) => item.content ?? [])
    .map((content) => content.text)
    .filter((text): text is string => Boolean(text?.trim()))
    .join('\n')
    .trim();
}

function extractUsageStats(
  payload: OpenAiResponse,
  config: OpenAiAnswerProviderConfig,
): AiUsageStats | undefined {
  if (!payload.usage) {
    return undefined;
  }

  const inputTokens = toSafeInteger(payload.usage.input_tokens);
  const outputTokens = toSafeInteger(payload.usage.output_tokens);
  const totalTokens = toSafeInteger(payload.usage.total_tokens) || inputTokens + outputTokens;

  return {
    model: config.model,
    inputTokens,
    outputTokens,
    totalTokens,
  };
}

function toSafeInteger(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }

  return Math.max(0, Math.trunc(value));
}
