import type {
  GenerateGuideRootResponse,
  GuideNode,
  KnowledgeMapNodeDetail,
  OnboardingSession,
  PublishedKnowledgeMap,
  SourceProvenance,
} from '@onboarding/shared';
import { KnowledgeMapNotFoundError } from '../../knowledgeMapService';
import type { KnowledgeMapService } from '../knowledge-maps/knowledgeMap.application.service';
import { projectKnowledgeMapToGuide } from '../../knowledgeMapProjection';
import type { SessionRepository } from '../../sessionRepository';
import { DirectSourceLinkResolver, type SourceLinkResolver } from '../../sourceLinkService';
import type { GenerateGuideRootBody, GuideFeedbackBody } from './guide.dto';

export type GuideFeatureResult<T> =
  | { enabled: true; value: T }
  | { enabled: false; message: string };

export class GuideService {
  constructor(
    private readonly sessions: SessionRepository,
    private readonly knowledgeMaps?: KnowledgeMapService,
    private readonly sourceLinks: SourceLinkResolver = new DirectSourceLinkResolver(),
  ) {}

  async generateRoot(
    sessionId: string,
    _input: GenerateGuideRootBody,
    ownerId: string,
  ): Promise<GenerateGuideRootResponse> {
    const stored = await this.sessions.get(sessionId, ownerId);
    const session = await this.sourceLinks.hydrateSession(stored, ownerId);
    if (!this.knowledgeMaps) {
      const nodes = session.guide.rootNodeIds
        .map((nodeId) => session.guide.nodes[nodeId])
        .filter((node): node is GuideNode => Boolean(node));
      return {
        rootNodeIds: session.guide.rootNodeIds,
        nodes,
        session,
        sources: collectSources(Object.values(session.guide.nodes)),
        knowledgeMapEnabled: false,
      };
    }

    const published = await currentPublication(this.knowledgeMaps, ownerId);
    if (!published) {
      return {
        rootNodeIds: [],
        nodes: [],
        session: { ...session, guide: { rootNodeIds: [], nodes: {}, expandedNodeIds: [] } },
        sources: [],
        knowledgeMapEnabled: true,
      };
    }
    const { map } = published;
    const guide = projectKnowledgeMapToGuide(map);
    return {
      rootNodeIds: guide.rootNodeIds,
      nodes: guide.rootNodeIds
        .map((nodeId) => guide.nodes[nodeId])
        .filter((node): node is GuideNode => Boolean(node)),
      session: { ...session, guide },
      sources: map.nodes.flatMap((node) => node.sources),
      knowledgeMapEnabled: true,
    };
  }

  async getNodeDetail(
    sessionId: string,
    nodeId: string,
    ownerId: string,
  ): Promise<GuideFeatureResult<KnowledgeMapNodeDetail>> {
    if (!this.knowledgeMaps) return disabled();
    await this.sessions.get(sessionId, ownerId);
    const published = await currentPublication(this.knowledgeMaps, ownerId);
    const node = published?.map.nodes.find((item) => item.id === nodeId);
    return node ? { enabled: true, value: node } : noPublishedMap();
  }

  async search(
    sessionId: string,
    query: string,
    ownerId: string,
  ): Promise<GuideFeatureResult<KnowledgeMapNodeDetail[]>> {
    if (!this.knowledgeMaps) return disabled();
    await this.sessions.get(sessionId, ownerId);
    const published = await currentPublication(this.knowledgeMaps, ownerId);
    if (!published) return { enabled: true, value: [] };
    return {
      enabled: true,
      value: await this.knowledgeMaps.search(published.map.versionId, query, published.scopes),
    };
  }

  async submitFeedback(
    sessionId: string,
    input: GuideFeedbackBody,
    ownerId: string,
  ): Promise<GuideFeatureResult<void>> {
    if (!this.knowledgeMaps) return disabled();
    const session = await this.sessions.get(sessionId, ownerId);
    const published = await currentPublication(this.knowledgeMaps, ownerId);
    if (!published) return noPublishedMap();
    const messageNodeIds = checkedFeedbackReferences(input, published.map, session);
    if (!messageNodeIds) return noPublishedMap();
    try {
      await this.knowledgeMaps.submitFeedback(
        { ...input, mapVersionId: published.map.versionId },
        ownerId,
        { id: session.id, revision: session.revision ?? 0, messageNodeIds },
      );
    } catch (error) {
      if (error instanceof KnowledgeMapNotFoundError) return noPublishedMap();
      throw error;
    }
    return { enabled: true, value: undefined };
  }
}

// The root is a read-only projection. A version saved in an old session cannot
// establish either publication or map-level access for a subsequent request.
async function currentPublication(maps: KnowledgeMapService, ownerId: string) {
  const scopes = await maps.accessScopesFor(ownerId);
  if (!scopes.length) return;
  try {
    return { map: await maps.getPublished(scopes), scopes };
  } catch (error) {
    if (!(error instanceof KnowledgeMapNotFoundError)) throw error;
  }
}

function checkedFeedbackReferences(
  input: GuideFeedbackBody,
  map: PublishedKnowledgeMap,
  session: OnboardingSession,
): string[] | undefined {
  if (input.mapVersionId !== undefined && input.mapVersionId !== map.versionId) return;
  // Node IDs belong to a single version. Stable keys can recur across publications.
  const visible = (id: string) => map.nodes.some((node) => node.id === id);
  if (input.nodeId && !visible(input.nodeId)) return;
  if (input.messageId) {
    const message = session.chatHistory.find((item) => item.id === input.messageId);
    if (!message) return;
    const references = new Set([
      ...(message.guideNodeIds ?? []),
      ...(message.focusStepIds ?? []),
      ...(message.roadmapReferences ?? []).map((item) => item.nodeId),
    ]);
    const ids = [...references];
    if (!ids.length || !ids.every(visible) || (input.nodeId && !references.has(input.nodeId)))
      return;
    return ids;
  }
  // A map-wide report needs the displayed version, or a matching legacy binding.
  if (input.nodeId || (input.mapVersionId ?? session.guide.knowledgeMapVersionId) === map.versionId)
    return [];
}

function disabled<T>(): GuideFeatureResult<T> {
  return { enabled: false, message: 'Knowledge maps are disabled' };
}

function noPublishedMap<T>(): GuideFeatureResult<T> {
  return { enabled: false, message: 'Knowledge map not found' };
}

function collectSources(nodes: GuideNode[]): SourceProvenance[] {
  const sourceById = new Map<string, SourceProvenance>();
  for (const node of nodes) {
    for (const source of node.sources) sourceById.set(source.id, source);
  }
  return [...sourceById.values()];
}
