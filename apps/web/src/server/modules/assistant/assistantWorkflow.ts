import { normalizeAiPipelineError, type AiFailure } from '../../core/errors/aiFailure';
import type { AssistantMemory } from '../memory/assistantMemory';
import type { RetrievalContext } from '../rag/rag.service';

/** Preserve a typed failure's stage and retryability. A fallback never exposes the raw cause. */
export function assistantStageFailure(
  stage: 'retrieval' | 'provider_request',
  error: unknown,
): AiFailure {
  const retrieval = stage === 'retrieval';
  return normalizeAiPipelineError(error, {
    errorName: retrieval ? 'AiRetrievalError' : 'AiProviderRequestError',
    stage,
    retryable: true,
    sanitizedMessage: retrieval
      ? 'Authorized onboarding retrieval failed.'
      : 'The assistant provider request failed.',
  }).failure;
}

export function retrievalTraceFailure(retrieval: RetrievalContext): AiFailure | undefined {
  const failedSteps = retrieval.agent?.steps.filter((step) => step.status === 'failed') ?? [];
  if (failedSteps.length === 0) return undefined;
  return {
    errorName: 'AiRetrievalError',
    stage: 'retrieval',
    retryable: true,
    sanitizedMessage: `${failedSteps.length} authorized retrieval step(s) failed.`,
  };
}

// Ask may have no memory repository. A configured reader that failed or overflowed
// can also yield empty history, but that request must bypass both lookup and storage.
export function bypassForAnswerContext(
  bypassForEvidence: boolean,
  memory: Pick<AssistantMemory, 'status'> | undefined,
): boolean {
  return bypassForEvidence || (memory !== undefined && memory.status !== 'ready');
}
