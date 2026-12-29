import type { AskResponse } from '@onboarding/shared';
import type { LogService } from '../../logService';
import { DirectSourceLinkResolver, type SourceLinkResolver } from '../../sourceLinkService';
import type { AnswerProvider } from '../../core/ports/answerProvider';
import type { AiFailure } from '../../core/errors/aiFailure';
import type { RagRetriever, RetrievalContext } from '../rag/rag.service';
import {
  materializeFailedAnswer,
  materializeProviderAnswer,
  selectAnswerSources,
  type MaterializedAssistantAnswer,
} from '../assistant/assistantResponse';
import type { AskBody } from './ask.dto';
import { retrievalTiming, type GroundedAnswerCache } from '../assistant/answerCache';
import { requireAssistantScopes } from '../assistant/assistantAccess';
import {
  assistantStageFailure,
  bypassForAnswerContext,
  retrievalTraceFailure,
} from '../assistant/assistantWorkflow';
import type { SessionRepository } from '../../sessionRepository';
import { readAssistantMemory } from '../memory/assistantMemory';

export class AskService {
  constructor(
    private readonly rag: RagRetriever,
    private readonly answers: AnswerProvider,
    private readonly logs: LogService,
    private readonly resolveAccessScopes: (userId: string) => Promise<string[]> = async () => [
      'all_users',
    ],
    private readonly sourceLinks: Pick<
      SourceLinkResolver,
      'resolveSources'
    > = new DirectSourceLinkResolver(),
    private readonly answerCache?: GroundedAnswerCache,
    private readonly sessions?: Pick<SessionRepository, 'list'>,
  ) {}

  async ask(input: AskBody, userId: string, requestId?: string): Promise<AskResponse> {
    let retrieval: RetrievalContext;
    let timing: ReturnType<typeof retrievalTiming>;
    let allowedAccessScopes: string[];
    try {
      allowedAccessScopes = requireAssistantScopes(await this.resolveAccessScopes(userId));
      const start = performance.now();
      retrieval = await this.rag.retrieve(input.question, {
        webSearchEnabled: input.webSearchEnabled ?? false,
        allowedAccessScopes,
      });
      timing = retrievalTiming(start, retrieval.agent);
    } catch (error) {
      const failure = assistantStageFailure('retrieval', error);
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
      // A client-supplied conversation ID does not authorize a session read.
      const memory =
        this.sessions && this.answers.usesConversationHistory !== false
          ? await readAssistantMemory(this.sessions, {
              ownerId: userId,
              currentMessage: input.question,
            })
          : undefined;
      const request = {
        prompt: input.question,
        sources: retrieval.sources,
        chatHistory: memory?.chatHistory,
      };
      const generate = async () =>
        materializeProviderAnswer(
          await this.answers.answer(request),
          input.question,
          retrieval.sources,
        );
      answer = this.answerCache
        ? await this.answerCache.compose(
            {
              operation: 'ask',
              retrieval: timing,
              ownerId: userId,
              accessScopes: allowedAccessScopes,
              webSearchEnabled: input.webSearchEnabled,
              partialFailure: bypassForAnswerContext(Boolean(partialRetrievalFailure), memory),
            },
            request,
            generate,
          )
        : await generate();
    } catch (error) {
      const failure = assistantStageFailure('provider_request', error);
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

    const response = toAskResponse(answer, retrieval.sources);
    if (!response.sources.length) return response;
    // The provider may take long enough for an audience assignment or publication to change.
    const links = await this.sourceLinks
      .resolveSources(response.sources, userId)
      .catch(() => ({ status: 'unavailable' as const, sources: [] }));
    if (links.status === 'unavailable') {
      await this.recordAiFailureSafely(
        {
          errorName: 'AiSourceResolutionError',
          stage: 'source_resolution',
          retryable: true,
          sanitizedMessage: 'Assistant source links could not be resolved.',
        },
        input,
        userId,
        requestId,
      );
      return toAskResponse(materializeFailedAnswer(), []);
    }
    return { ...response, sources: links.sources };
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
