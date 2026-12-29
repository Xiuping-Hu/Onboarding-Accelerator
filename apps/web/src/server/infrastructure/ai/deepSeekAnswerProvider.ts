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
import { deepSeekFetch } from './providerFetch';

export interface DeepSeekAnswerProviderConfig {
  apiKey?: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  fetch?: typeof deepSeekFetch;
}

export class DeepSeekAnswerProvider implements AnswerProvider {
  constructor(private readonly config: DeepSeekAnswerProviderConfig) {}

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
      `${this.config.baseUrl.replace(/\/$/, '')}/chat/completions`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.config.model,
          messages: [
            { role: 'system', content: onboardingSystemPrompt },
            ...formatGroundedHistory(input.chatHistory),
            {
              role: 'user',
              content: buildGroundedPrompt(input.prompt, input.sources, input.guideNodeIds ?? []),
            },
          ],
          thinking: { type: 'disabled' },
          response_format: { type: 'json_object' },
          stream: false,
        }),
      },
      { timeoutMs: this.config.timeoutMs, maxRetries: this.config.maxRetries },
      this.config.fetch ?? deepSeekFetch,
    );

    if (!response.ok) throw requestStatusError(response.status, this.config);
    const payload = await readResponsePayload(response, this.config);
    const content = payload.choices?.[0]?.message?.content?.trim();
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
      provider: 'deepseek',
      model: this.config.model,
    });
    const usage = extractUsage(payload, this.config.model);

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
    const response = await fetchWithRetries(
      `${this.config.baseUrl.replace(/\/$/, '')}/chat/completions`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.config.model,
          messages: [
            { role: 'system', content: buildStructuredSystemPrompt(input) },
            { role: 'user', content: input.prompt },
          ],
          thinking: { type: 'disabled' },
          response_format: { type: 'json_object' },
          stream: false,
        }),
      },
      { timeoutMs: this.config.timeoutMs, maxRetries: this.config.maxRetries },
      this.config.fetch ?? deepSeekFetch,
    );
    if (!response.ok) throw requestStatusError(response.status, this.config);
    const payload = await readResponsePayload(response, this.config);
    const content = payload.choices?.[0]?.message?.content?.trim();
    if (!content) {
      throw providerError(this.config, {
        errorName: 'AiOutputValidationError',
        stage: 'output_validation',
        retryable: false,
        sanitizedMessage: 'The AI provider returned an empty structured response.',
      });
    }
    const usage = extractUsage(payload, this.config.model);
    return usage ? { content, usage } : { content };
  }
}

function buildStructuredSystemPrompt(input: StructuredOutputRequest): string {
  if (!input.responseSchema) return input.system;
  return `${input.system}\n\nReturn JSON matching the ${input.responseSchema.name} JSON Schema below. The application will validate the result.\n${JSON.stringify(input.responseSchema.schema)}`;
}

interface DeepSeekResponse {
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

const DeepSeekResponseSchema = z
  .object({
    choices: z
      .array(
        z
          .object({
            message: z
              .object({ content: z.string().nullable().optional() })
              .passthrough()
              .optional(),
          })
          .passthrough(),
      )
      .optional(),
    usage: z
      .object({
        prompt_tokens: z.number().optional(),
        completion_tokens: z.number().optional(),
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
  fetchImpl: typeof deepSeekFetch,
): Promise<Response> {
  let lastError: AiPipelineError | undefined;
  for (let attempt = 0; attempt <= options.maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      if (response.ok || !isRetryable(response.status) || attempt === options.maxRetries) {
        return response;
      }
      lastError = requestStatusError(response.status, {
        baseUrl: url,
        model: extractRequestModel(init),
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });
    } catch (error) {
      lastError = isAiPipelineError(error)
        ? error
        : providerError(
            {
              baseUrl: url,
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
      if (attempt === options.maxRetries) throw lastError;
    } finally {
      clearTimeout(timeout);
    }
    await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
  }
  throw (
    lastError ??
    providerError(
      {
        baseUrl: url,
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

function isRetryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

async function readResponsePayload(
  response: Response,
  config: Pick<DeepSeekAnswerProviderConfig, 'baseUrl' | 'model' | 'timeoutMs' | 'maxRetries'>,
): Promise<DeepSeekResponse> {
  try {
    const decoded = await response.json();
    const parsed = DeepSeekResponseSchema.safeParse(decoded);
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
  config: Pick<DeepSeekAnswerProviderConfig, 'baseUrl' | 'model' | 'timeoutMs' | 'maxRetries'>,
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
    retryable: isRetryable(status),
    sanitizedMessage: 'The AI provider request was rejected.',
  });
}

function providerError(
  config: Pick<DeepSeekAnswerProviderConfig, 'baseUrl' | 'model' | 'timeoutMs' | 'maxRetries'>,
  failure: {
    errorName: string;
    stage: AiFailureStage;
    retryable: boolean;
    sanitizedMessage: string;
  },
  cause?: unknown,
): AiPipelineError {
  return new AiPipelineError(
    { ...failure, provider: 'deepseek', model: config.model },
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

function extractUsage(payload: DeepSeekResponse, model: string): AiUsageStats | undefined {
  if (!payload.usage) return undefined;
  const inputTokens = safeInteger(payload.usage.prompt_tokens);
  const outputTokens = safeInteger(payload.usage.completion_tokens);
  return {
    model,
    inputTokens,
    outputTokens,
    totalTokens: safeInteger(payload.usage.total_tokens) || inputTokens + outputTokens,
  };
}

function safeInteger(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}
