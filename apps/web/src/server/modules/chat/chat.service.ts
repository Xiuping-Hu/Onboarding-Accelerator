import { randomUUID } from 'node:crypto';
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  GuideNode,
  OnboardingSession,
  RoadmapNodeReference,
  SourceProvenance,
} from '@onboarding/shared';
import type { RagRetriever, RetrievalContext } from '../rag/rag.service';
import type { AnswerProvider } from '../../core/ports/answerProvider';
import { normalizeAiPipelineError, type AiFailure } from '../../core/errors/aiFailure';
import { NoopLogService, type LogService } from '../../logService';
import type { SessionRepository } from '../../sessionRepository';
import { touchSession } from '../../sessionRepository';
import type { KnowledgeMapService } from '../knowledge-maps/knowledgeMap.application.service';
import {
  DirectSourceLinkResolver,
  PERSISTED_SOURCE_EXCERPT,
  type ResolvedSourceSet,
  type SourceLinkResolver,
} from '../../sourceLinkService';
import {
  materializeFailedAnswer,
  materializeProviderAnswer,
  normalizeCitationSegments,
  selectAnswerSources,
  type MaterializedAssistantAnswer,
} from '../assistant/assistantResponse';

type AccessScopeResolver = (userId: string) => Promise<string[]>;

const defaultAccessScopeResolver: AccessScopeResolver = async () => ['all_users'];

export class ChatService {
  constructor(
    private readonly sessions: SessionRepository,
    private readonly rag: RagRetriever,
    private readonly answers: AnswerProvider,
    private readonly logs: LogService = new NoopLogService(),
    private readonly knowledgeMaps?: KnowledgeMapService,
    private readonly sourceLinks: SourceLinkResolver = new DirectSourceLinkResolver(),
    private readonly resolveAccessScopes: AccessScopeResolver = defaultAccessScopeResolver,
  ) {}

  async chat(
    sessionId: string,
    request: ChatRequest,
    ownerId: string,
    requestId?: string,
  ): Promise<ChatResponse> {
    const session = await this.sessions.get(sessionId, ownerId);
    const webSearchEnabled = request.webSearchEnabled ?? session.settings.webSearchEnabled;
    let retrieval = emptyRetrieval(request.message);
    let roadmapReference: { reference?: RoadmapNodeReference; sources: SourceProvenance[] } = {
      sources: [],
    };
    let pipelineFailure: AiFailure | undefined;
    let authorizedAccessScopes: string[] | undefined;

    try {
      authorizedAccessScopes = await this.resolveAccessScopes(ownerId);
      retrieval = await this.rag.retrieve(request.message, {
        webSearchEnabled,
        allowedAccessScopes: authorizedAccessScopes,
      });
    } catch (error) {
      pipelineFailure = normalizeAiPipelineError(error, {
        errorName: 'AiRetrievalError',
        stage: 'retrieval',
        retryable: true,
        sanitizedMessage: 'Authorized onboarding retrieval failed.',
      }).failure;
    }

    const partialRetrievalFailure = retrievalTraceFailure(retrieval);
    if (!pipelineFailure && partialRetrievalFailure) {
      if (retrieval.sources.length === 0) {
        pipelineFailure = partialRetrievalFailure;
      } else {
        await this.recordAiFailureSafely(partialRetrievalFailure, {
          operation: 'chat',
          userId: ownerId,
          requestId,
          sessionId,
        });
      }
    }

    if (!pipelineFailure) {
      try {
        roadmapReference = await this.resolveRoadmapReference(
          session,
          request.referencedNodeId,
          authorizedAccessScopes ?? [],
        );
      } catch (error) {
        pipelineFailure = normalizeAiPipelineError(error, {
          errorName: 'AiRetrievalError',
          stage: 'retrieval',
          retryable: true,
          sanitizedMessage: 'The referenced onboarding evidence could not be loaded.',
        }).failure;
      }
    }

    if (roadmapReference.sources.length) {
      retrieval.sources = dedupeSources([...roadmapReference.sources, ...retrieval.sources]);
    }
    const guideNodeIds = unique([
      ...(roadmapReference.reference ? [roadmapReference.reference.nodeId] : []),
      ...findRelevantGuideNodeIds(session, request.message),
    ]);
    const now = new Date().toISOString();
    const userMessage: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      content: request.message,
      createdAt: now,
      ...(roadmapReference.reference
        ? {
            guideNodeIds: [roadmapReference.reference.nodeId],
            roadmapReferences: [roadmapReference.reference],
          }
        : {}),
    };
    let answer: MaterializedAssistantAnswer;
    if (pipelineFailure) {
      await this.recordAiFailureSafely(pipelineFailure, {
        operation: 'chat',
        userId: ownerId,
        requestId,
        sessionId,
      });
      answer = materializeFailedAnswer();
    } else {
      try {
        answer = await this.composeAnswer(
          session,
          request.message,
          retrieval.sources,
          guideNodeIds,
        );
      } catch (error) {
        const failure = normalizeAiPipelineError(error, {
          errorName: 'AiProviderRequestError',
          stage: 'provider_request',
          retryable: true,
          sanitizedMessage: 'The assistant provider request failed.',
        }).failure;
        await this.recordAiFailureSafely(failure, {
          operation: 'chat',
          userId: ownerId,
          requestId,
          sessionId,
        });
        answer = materializeFailedAnswer();
      }
    }
    const answerSources = selectAnswerSources(retrieval.sources, answer.citationSegments);
    const responseGuideNodeIds = answer.kind === 'answered' ? guideNodeIds : [];
    const assistantMessage: ChatMessage = {
      id: randomUUID(),
      role: 'assistant',
      content: answer.content,
      createdAt: now,
      sources: answerSources,
      citationSegments: answer.citationSegments,
      guideNodeIds: responseGuideNodeIds,
      ...(answer.kind === 'answered' && roadmapReference.reference
        ? { focusStepIds: [roadmapReference.reference.nodeId] }
        : {}),
      usage: answer.usage,
    };
    const persistedAssistantMessage: ChatMessage = {
      ...assistantMessage,
      sources: toPersistedSourceReferences(answerSources),
    };
    session.chatHistory.push(userMessage, persistedAssistantMessage);
    const savedSession = await this.sessions.save(touchSession(session), ownerId);
    let resolvedSources: ResolvedSourceSet;
    let sourceResolutionFailureRecorded = false;
    if (answerSources.length === 0) {
      resolvedSources = { sources: [], status: 'ready' };
    } else {
      try {
        resolvedSources = await this.sourceLinks.resolveSources(
          answerSources,
          ownerId,
          authorizedAccessScopes,
        );
      } catch (error) {
        const failure = normalizeAiPipelineError(error, {
          errorName: 'AiSourceResolutionError',
          stage: 'source_resolution',
          retryable: true,
          sanitizedMessage: 'Assistant source links could not be resolved.',
        }).failure;
        await this.recordAiFailureSafely(failure, {
          operation: 'chat',
          userId: ownerId,
          requestId,
          sessionId,
        });
        sourceResolutionFailureRecorded = true;
        resolvedSources = { sources: [], status: 'unavailable' as const };
      }
    }
    if (
      !sourceResolutionFailureRecorded &&
      resolvedSources.status === 'unavailable' &&
      answerSources.length > 0
    ) {
      await this.recordAiFailureSafely(
        {
          errorName: 'AiSourceResolutionError',
          stage: 'source_resolution',
          retryable: true,
          sanitizedMessage: 'Assistant source links could not be resolved.',
        },
        { operation: 'chat', userId: ownerId, requestId, sessionId },
      );
    }
    const responseAssistantMessage: ChatMessage = {
      ...assistantMessage,
      sources: resolvedSources.sources,
      ...(resolvedSources.status === 'unavailable'
        ? { sourceLinkStatus: 'unavailable' as const }
        : {}),
    };
    const responseSession = await this.sourceLinks.hydrateSession(
      withAuthorizedResponseMessage(savedSession, responseAssistantMessage),
      ownerId,
      authorizedAccessScopes,
    );

    if (answer.usage) {
      await this.recordAiUsageSafely({
        operation: 'chat',
        userId: ownerId,
        sessionId,
        usage: answer.usage,
      });
    }

    return {
      message: responseAssistantMessage,
      session: responseSession,
      sources: resolvedSources.sources,
      guideNodeIds: responseGuideNodeIds,
      focusStepIds: assistantMessage.focusStepIds,
      usage: answer.usage,
    };
  }

  private async resolveRoadmapReference(
    session: OnboardingSession,
    nodeId: string | undefined,
    accessScopes: string[],
  ): Promise<{ reference?: RoadmapNodeReference; sources: SourceProvenance[] }> {
    if (!nodeId) return { sources: [] };

    if (this.knowledgeMaps) {
      const map = await this.knowledgeMaps.getPublished(accessScopes);
      const node = await this.knowledgeMaps.getNodeDetail(map.versionId, nodeId, accessScopes);
      return {
        reference: { nodeId: node.id, title: node.title, summary: node.summary },
        sources: node.sources,
      };
    }

    const node = session.guide.nodes[nodeId];
    if (!node) return { sources: [] };
    return {
      reference: { nodeId: node.id, title: node.title, summary: node.summary },
      sources: node.sources,
    };
  }

  private async composeAnswer(
    session: OnboardingSession,
    prompt: string,
    sources: SourceProvenance[] = [],
    guideNodeIds: string[],
  ): Promise<MaterializedAssistantAnswer> {
    const modelAnswer = await this.answers.answer({
      prompt,
      sources,
      chatHistory: session.chatHistory,
      guideNodeIds,
    });
    return materializeProviderAnswer(modelAnswer, prompt, sources);
  }

  private async recordAiFailureSafely(
    failure: AiFailure,
    context: {
      operation: 'ask' | 'chat';
      userId: string;
      requestId?: string;
      sessionId?: string;
    },
  ): Promise<void> {
    try {
      await this.logs.recordAiFailure({ ...failure, ...context });
    } catch {
      console.error(
        JSON.stringify({
          event: 'ai.failure_log.write_failed',
          errorName: failure.errorName,
          operation: context.operation,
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
      console.error(
        JSON.stringify({
          event: 'ai.usage_log.write_failed',
          operation: input.operation,
        }),
      );
    }
  }
}

function withAuthorizedResponseMessage(
  session: OnboardingSession,
  assistantMessage: ChatMessage,
): OnboardingSession {
  return {
    ...session,
    chatHistory: session.chatHistory.map((message) =>
      message.id === assistantMessage.id ? assistantMessage : message,
    ),
  };
}

function dedupeSources(sources: SourceProvenance[]): SourceProvenance[] {
  return [...new Map(sources.map((source) => [source.id, source])).values()];
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function toPersistedSourceReferences(sources: SourceProvenance[]): SourceProvenance[] {
  return sources.map((source) => ({
    id: source.id,
    title: source.title,
    excerpt: PERSISTED_SOURCE_EXCERPT,
    sourceType: source.sourceType,
    kind: source.kind,
    metadata: Object.fromEntries(
      Object.entries(source.metadata ?? {}).filter(([key]) =>
        ['sourceId', 'rootSourceId', 'sourceVersionId', 'sectionKey'].includes(key),
      ),
    ),
  }));
}

function findRelevantGuideNodeIds(session: OnboardingSession, query: string): string[] {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

  return Object.values(session.guide.nodes)
    .filter((node) => nodeMatchesTerms(node, terms))
    .slice(0, 5)
    .map((node) => node.id);
}

function emptyRetrieval(query: string): RetrievalContext {
  return {
    query,
    sources: [],
    knowledgeBaseSources: [],
    webSources: [],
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

export { normalizeCitationSegments };

function nodeMatchesTerms(node: GuideNode, terms: string[]): boolean {
  const haystack = `${node.title} ${node.summary} ${node.detail ?? ''}`.toLowerCase();
  return terms.some((term) => term.length > 2 && haystack.includes(term));
}
