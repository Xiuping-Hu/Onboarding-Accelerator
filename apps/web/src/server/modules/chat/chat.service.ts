import { randomUUID } from 'node:crypto';
import { readAssistantMemory } from '../memory/assistantMemory';
import { retrievalTiming, type GroundedAnswerCache } from '../assistant/answerCache';
import { requireAssistantScopes } from '../assistant/assistantAccess';
import {
  assistantStageFailure,
  bypassForAnswerContext,
  retrievalTraceFailure,
} from '../assistant/assistantWorkflow';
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
import { projectedNodeIds } from '../../knowledgeMapProjection';
import {
  DirectSourceLinkResolver,
  PERSISTED_SOURCE_EXCERPT,
  type ResolvedSourceSet,
  type SourceLinkResolver,
} from '../../sourceLinkService';
import {
  followsCompanyQuestion,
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
    private readonly answerCache?: GroundedAnswerCache,
  ) {}

  async chat(
    sessionId: string,
    request: ChatRequest,
    ownerId: string,
    requestId?: string,
    reservedReplyId?: string,
  ): Promise<ChatResponse> {
    const session = await this.sessions.get(sessionId, ownerId);
    const webSearchEnabled = request.webSearchEnabled ?? session.settings.webSearchEnabled;
    let retrieval = emptyRetrieval(request.message);
    let timing: ReturnType<typeof retrievalTiming> | undefined;
    let roadmapReference: {
      reference?: RoadmapNodeReference;
      sources: SourceProvenance[];
      relatedNodeIds: string[];
    } = { sources: [], relatedNodeIds: [] };
    let pipelineFailure: AiFailure | undefined;
    let authorizedAccessScopes: string[] | undefined;

    try {
      authorizedAccessScopes = requireAssistantScopes(await this.resolveAccessScopes(ownerId));
      const start = performance.now();
      retrieval = await this.rag.retrieve(request.message, {
        webSearchEnabled,
        allowedAccessScopes: authorizedAccessScopes,
      });
      timing = retrievalTiming(start, retrieval.agent);
    } catch (error) {
      pipelineFailure = assistantStageFailure('retrieval', error);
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
          ownerId,
          request.message,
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
      ...roadmapReference.relatedNodeIds,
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
          ownerId,
          session,
          request.message,
          retrieval.sources,
          guideNodeIds,
          authorizedAccessScopes ?? [],
          webSearchEnabled,
          Boolean(partialRetrievalFailure || roadmapReference.reference),
          timing,
        );
      } catch (error) {
        const failure = assistantStageFailure('provider_request', error);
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
      id: reservedReplyId ?? randomUUID(),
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
    // A slow answer may cross a publication or membership change. Reuse this
    // final authorization snapshot for both the new answer and older messages.
    const needsReview =
      answerSources.length > 0 ||
      savedSession.chatHistory.length > 2 ||
      Object.keys(savedSession.guide.nodes).length > 0;
    let deliveryScopes = authorizedAccessScopes ?? [];
    if (needsReview) {
      try {
        deliveryScopes = await this.resolveAccessScopes(ownerId);
      } catch {
        deliveryScopes = [];
      }
    }
    let resolvedSources: ResolvedSourceSet;
    let sourceResolutionFailureRecorded = false;
    if (answerSources.length === 0) {
      resolvedSources = { sources: [], status: 'ready' };
    } else {
      try {
        resolvedSources = await this.sourceLinks.resolveSources(
          answerSources,
          ownerId,
          deliveryScopes,
          'delivery',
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
    const responseAssistantMessage: ChatMessage =
      resolvedSources.status === 'unavailable'
        ? {
            id: assistantMessage.id,
            role: 'assistant',
            createdAt: now,
            content: materializeFailedAnswer().content,
            sources: [],
            citationSegments: [],
            guideNodeIds: [],
            sourceLinkStatus: 'unavailable',
            usage: answer.usage,
          }
        : { ...assistantMessage, sources: resolvedSources.sources };
    const responseSession = await this.sourceLinks.hydrateSession(
      withAuthorizedResponseMessage(savedSession, responseAssistantMessage),
      ownerId,
      deliveryScopes,
      responseAssistantMessage.id,
    );

    if (answer.usage) {
      await this.recordAiUsageSafely({
        operation: 'chat',
        userId: ownerId,
        sessionId,
        usage: answer.usage,
      });
    }

    const delivered =
      responseSession.chatHistory.find((message) => message.id === responseAssistantMessage.id) ??
      responseAssistantMessage;
    return {
      message: delivered,
      session: responseSession,
      sources: delivered.sources ?? [],
      guideNodeIds: delivered.guideNodeIds ?? [],
      focusStepIds: delivered.focusStepIds,
      usage: answer.usage,
    };
  }

  private async resolveRoadmapReference(
    session: OnboardingSession,
    nodeId: string | undefined,
    accessScopes: string[],
    ownerId: string,
    query: string,
  ): Promise<{
    reference?: RoadmapNodeReference;
    sources: SourceProvenance[];
    relatedNodeIds: string[];
  }> {
    // Projected nodes carry no embedded sources. They are usable only through
    // the current publication lookup below, never as local matches.
    const projected = projectedNodeIds(session.guide);
    const matches = findRelevantGuideNodeIds(session, query, projected);
    const localId = nodeId && !this.knowledgeMaps && !projected.has(nodeId) ? nodeId : undefined;
    const candidates = unique([...matches, ...(localId ? [localId] : [])]);
    const visible = new Map<string, GuideNode>();
    await Promise.all(
      candidates.map(async (id) => {
        if (!Object.hasOwn(session.guide.nodes, id)) return;
        const stored = session.guide.nodes[id]!;
        const resolved = await this.sourceLinks.resolveSources(
          stored.sources,
          ownerId,
          accessScopes,
          'history',
        );
        if (resolved.status === 'ready') visible.set(id, { ...stored, sources: resolved.sources });
      }),
    );
    const relatedNodeIds = matches.filter((id) => visible.has(id));
    if (!nodeId) return { sources: [], relatedNodeIds };

    if (this.knowledgeMaps) {
      const map = await this.knowledgeMaps.getPublished(accessScopes);
      const node = await this.knowledgeMaps.getNodeDetail(map.versionId, nodeId, accessScopes);
      return {
        reference: { nodeId: node.id, title: node.title, summary: node.summary },
        sources: node.sources,
        relatedNodeIds,
      };
    }

    const node = visible.get(nodeId);
    if (!node) return { sources: [], relatedNodeIds };
    return {
      reference: { nodeId: node.id, title: node.title, summary: node.summary },
      sources: node.sources,
      relatedNodeIds,
    };
  }

  private async composeAnswer(
    ownerId: string,
    session: OnboardingSession,
    prompt: string,
    sources: SourceProvenance[] = [],
    guideNodeIds: string[],
    accessScopes: string[],
    webSearchEnabled: boolean,
    partialFailure: boolean,
    timing: ReturnType<typeof retrievalTiming> | undefined,
  ): Promise<MaterializedAssistantAnswer> {
    const memory =
      this.answers.usesConversationHistory === false
        ? undefined
        : await readAssistantMemory(this.sessions, {
            ownerId,
            sessionId: session.id,
            currentMessage: prompt,
          });
    const request = {
      prompt,
      sources,
      chatHistory: memory?.chatHistory,
      guideNodeIds,
    };
    const companyFollowUp =
      !sources.length &&
      followsCompanyQuestion(prompt, memory?.chatHistory ?? [], session.chatHistory);
    const generate = async () =>
      materializeProviderAnswer(
        await this.answers.answer(request),
        prompt,
        sources,
        companyFollowUp,
      );
    if (!this.answerCache) return generate();
    return this.answerCache.compose(
      {
        operation: 'chat',
        retrieval: timing,
        ownerId,
        sessionId: session.id,
        accessScopes,
        webSearchEnabled,
        partialFailure: bypassForAnswerContext(partialFailure, memory),
      },
      request,
      generate,
    );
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
    chatHistory: session.chatHistory.map((message, index) => {
      if (message.id === assistantMessage.id) return assistantMessage;
      if (
        assistantMessage.sourceLinkStatus === 'unavailable' &&
        index === session.chatHistory.length - 2 &&
        message.role === 'user'
      ) {
        const { id, role, content, createdAt } = message;
        return { id, role, content, createdAt };
      }
      return message;
    }),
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

function findRelevantGuideNodeIds(
  session: OnboardingSession,
  query: string,
  projected: Set<string>,
): string[] {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

  return Object.values(session.guide.nodes)
    .filter((node) => !projected.has(node.id) && nodeMatchesTerms(node, terms))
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

export { normalizeCitationSegments };

function nodeMatchesTerms(node: GuideNode, terms: string[]): boolean {
  const haystack = `${node.title} ${node.summary} ${node.detail ?? ''}`.toLowerCase();
  return terms.some((term) => term.length > 2 && haystack.includes(term));
}
