export type AiFailureStage =
  | 'retrieval'
  | 'provider_configuration'
  | 'provider_request'
  | 'provider_timeout'
  | 'output_parse'
  | 'output_validation'
  | 'citation_validation'
  | 'source_resolution';

export interface AiFailure {
  errorName: string;
  stage: AiFailureStage;
  provider?: string;
  model?: string;
  retryable?: boolean;
  sanitizedMessage?: string;
}

/**
 * A server-only representation of an AI pipeline failure.
 *
 * Callers may record `failure`, but must never serialize this error or its cause
 * into an assistant response.
 */
export class AiPipelineError extends Error {
  readonly failure: Readonly<AiFailure>;
  readonly errorName: string;
  readonly stage: AiFailureStage;
  readonly provider?: string;
  readonly model?: string;
  readonly retryable?: boolean;
  readonly sanitizedMessage?: string;

  constructor(failure: AiFailure, options?: ErrorOptions) {
    super(failure.sanitizedMessage ?? 'The AI pipeline could not complete.', options);
    this.name = failure.errorName;
    this.failure = { ...failure };
    this.errorName = failure.errorName;
    this.stage = failure.stage;
    this.provider = failure.provider;
    this.model = failure.model;
    this.retryable = failure.retryable;
    this.sanitizedMessage = failure.sanitizedMessage;
  }
}

export function isAiPipelineError(error: unknown): error is AiPipelineError {
  return error instanceof AiPipelineError;
}

export function normalizeAiPipelineError(
  error: unknown,
  fallbackFailure: AiFailure,
): AiPipelineError {
  return isAiPipelineError(error) ? error : new AiPipelineError(fallbackFailure, { cause: error });
}
