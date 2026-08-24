import type { AskResponse } from '@onboarding/shared';
import type { LogService } from '../../logService';
import type { AnswerProvider } from '../../core/ports/answerProvider';
import { normalizeAiPipelineError, type AiFailure } from '../../core/errors/aiFailure';
import type { RagRetriever, RetrievalContext } from '../rag/rag.service';
import {
  materializeFailedAnswer,
  materializeProviderAnswer,
  selectAnswerSources,
  type MaterializedAssistantAnswer,
} from '../assistant/assistantResponse';
import type { AskBody } from './ask.dto';

export class AskService {
  constructor(
    private readonly rag: RagRetriever,
    private readonly answers: AnswerProvider,
    private readonly logs: LogService,
  ) {}

  async ask(input: AskBody, userId: string, requestId?: string): Promise<AskResponse> {
    let retrieval: RetrievalContext;
    try {
      retrieval = await this.rag.retrieve(input.question, {
        webSearchEnabled: input.webSearchEnabled ?? false,
      });
    } catch (error) {
      const failure = normalizeAiPipelineError(error, {
        errorName: 'AiRetrievalError',
        stage: 'retrieval',
        retryable: true,
        sanitizedMessage: 'Authorized onboarding retrieval failed.',
      }).failure;
      await this.recordAiFailureSafely(failure, input, userId, requestId);
      return toAskResponse(materializeFailedAnswer(), []);
    }

    const partialRetrievalFailure = retrievalTraceFailure(retrieval);
    if (partialRetrievalFailure) {
      await this.recordAiFailureSafely(partialRetrievalFailure, input, userId, requestId);
      if (retrieval.sources.length === 0) {
        return toAskResponse(materializeFailedAnswer(), []);
      }
    }

    let answer: MaterializedAssistantAnswer;
    try {
      const providerAnswer = await this.answers.answer({
        prompt: input.question,
        sources: retrieval.sources,
      });
      answer = materializeProviderAnswer(providerAnswer, input.question, retrieval.sources);
    } catch (error) {
      const failure = normalizeAiPipelineError(error, {
        errorName: 'AiProviderRequestError',
        stage: 'provider_request',
        retryable: true,
        sanitizedMessage: 'The assistant provider request failed.',
      }).failure;
      await this.recordAiFailureSafely(failure, input, userId, requestId);
      answer = materializeFailedAnswer();
    }

    if (answer.usage) {
      await this.recordAiUsageSafely({
        operation: 'ask',
        userId,
        sessionId: input.conversationId,
        usage: answer.usage,
      });
    }

    return toAskResponse(answer, retrieval.sources);
  }

  private async recordAiFailureSafely(
    failure: AiFailure,
    input: AskBody,
    userId: string,
    requestId: string | undefined,
  ): Promise<void> {
    try {
      await this.logs.recordAiFailure({
        ...failure,
        operation: 'ask',
        userId,
        requestId,
        sessionId: input.conversationId,
      });
    } catch {
      console.error(
        JSON.stringify({
          event: 'ai.failure_log.write_failed',
          errorName: failure.errorName,
          operation: 'ask',
        }),
      );
    }
  }

  private async recordAiUsageSafely(
    input: Parameters<LogService['recordAiUsage']>[0],
  ): Promise<void> {
    try {
      await this.logs.recordAiUsage(input);
    } catch {
      console.error(JSON.stringify({ event: 'ai.usage_log.write_failed', operation: 'ask' }));
    }
  }
}

function toAskResponse(
  answer: MaterializedAssistantAnswer,
  retrievedSources: AskResponse['sources'],
): AskResponse {
  return {
    answer: answer.content,
    sources: selectAnswerSources(retrievedSources, answer.citationSegments),
    citationSegments: answer.citationSegments,
    usage: answer.usage,
  };
}

function retrievalTraceFailure(retrieval: RetrievalContext): AiFailure | undefined {
  const failedSteps = retrieval.agent?.steps.filter((step) => step.status === 'failed') ?? [];
  if (failedSteps.length === 0) return undefined;
  return {
    errorName: 'AiRetrievalError',
    stage: 'retrieval',
    retryable: true,
    sanitizedMessage: `${failedSteps.length} authorized retrieval step(s) failed.`,
  };
}
