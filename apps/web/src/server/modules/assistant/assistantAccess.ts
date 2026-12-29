import { AiPipelineError } from '../../core/errors/aiFailure';

/** An empty audience can mean an inactive account or no valid assignment. */
export function requireAssistantScopes(scopes: string[]): string[] {
  if (
    !Array.isArray(scopes) ||
    !scopes.length ||
    scopes.some((scope) => typeof scope !== 'string' || !scope.trim())
  ) {
    throw new AiPipelineError({
      errorName: 'AiRetrievalError',
      stage: 'retrieval',
      retryable: false,
      sanitizedMessage: 'No active onboarding audience is available.',
    });
  }
  return scopes;
}
