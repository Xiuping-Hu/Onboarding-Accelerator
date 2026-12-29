import type {
  ChatMessage,
  GuideGraphState,
  OnboardingSession,
  SourceProvenance,
} from '@onboarding/shared';
import type { KnowledgeMapService } from './modules/knowledge-maps/knowledgeMap.application.service';
import { UNAVAILABLE_HISTORY_RESPONSE } from '../lib/assistantResponsePolicy';
import { KnowledgeMapNotFoundError } from './knowledgeMapService';
import { projectedNodeIds, projectKnowledgeMapToGuide } from './knowledgeMapProjection';
import { reviewUncitedHistory } from './modules/assistant/assistantResponse';
import type { RagService, RetrievalOptions } from './modules/rag/rag.service';

export const PERSISTED_SOURCE_EXCERPT =
  'Evidence is resolved after the current access policy is checked.';

export interface ResolvedSourceSet {
  sources: SourceProvenance[];
  status: 'ready' | 'unavailable';
}

type SourceUse = 'live' | 'history' | 'delivery';
type ResolveHistory = (sources: SourceProvenance[]) => Promise<ResolvedSourceSet>;
type SourceLookups = Map<string, Promise<SourceProvenance | null>>;
const bindingKeys = ['rootSourceId', 'sourceId', 'sourceVersionId', 'sectionKey'] as const;

export interface SourceLinkResolver {
  resolveSources(
    sources: SourceProvenance[],
    userId: string,
    authorizedAccessScopes?: string[],
    origin?: SourceUse,
  ): Promise<ResolvedSourceSet>;
  hydrateSession<T extends OnboardingSession>(
    session: T,
    userId: string,
    authorizedAccessScopes?: string[],
    authorizedMessageId?: string,
  ): Promise<T>;
  hydrateSessions?<T extends OnboardingSession>(sessions: T[], userId: string): Promise<T[]>;
}

export class SourceLinkService implements SourceLinkResolver {
  constructor(
    private readonly rag: Pick<RagService, 'resolveSource'>,
    private readonly resolveAccessScopes: (userId: string) => Promise<string[]>,
    private readonly knowledgeMaps?: Pick<KnowledgeMapService, 'resolveSource'> &
      Partial<Pick<KnowledgeMapService, 'getPublished'>>,
  ) {}

  async resolveSources(
    sources: SourceProvenance[],
    userId: string,
    authorizedAccessScopes?: string[],
    origin: SourceUse = 'live',
  ): Promise<ResolvedSourceSet> {
    if (sources.length === 0) return { sources: [], status: 'ready' };

    try {
      const accessScopes = authorizedAccessScopes ?? (await this.resolveAccessScopes(userId));
      return await this.resolveSet(
        sources,
        accessScopes,
        origin === 'history' || authorizedAccessScopes ? origin : 'unverified',
      );
    } catch {
      console.error('Assistant source-link resolution failed.');
      return { sources: [], status: 'unavailable' };
    }
  }

  private async resolveSet(
    sources: SourceProvenance[],
    accessScopes: string[],
    origin: SourceUse | 'unverified',
    lookups?: SourceLookups,
  ): Promise<ResolvedSourceSet> {
    const resolved = await Promise.all(
      sources.map(async (reference) => {
        const metadata = reference.metadata;
        const rootId = metadata?.rootSourceId ?? metadata?.sourceId;
        const mapBinding =
          (metadata?.sourceVersionId || metadata?.sectionKey) &&
          (!rootId || rootId === reference.id);
        const mustResolve =
          origin === 'history' ||
          (origin === 'delivery' &&
            (rootId ||
              metadata?.sourceVersionId ||
              metadata?.sectionKey ||
              metadata?.accessScope ||
              metadata?.retrievalTool === 'vector_knowledge')) ||
          reference.excerpt === PERSISTED_SOURCE_EXCERPT ||
          (origin === 'unverified' && !isPublicWebSource(reference)) ||
          mapBinding;
        let source: SourceProvenance | null = reference;
        if (mustResolve) {
          const key =
            lookups &&
            JSON.stringify([
              reference.id,
              Object.fromEntries(bindingKeys.map((name) => [name, metadata?.[name]])),
            ]);
          let pending = key && lookups?.get(key);
          if (!pending) {
            pending = this.lookupSource(reference.id, accessScopes, metadata);
            if (key) lookups?.set(key, pending);
          }
          source = await pending;
        }
        if (!source || !matchesScope(source, accessScopes)) return null;

        // Citation segments retain their stored ID even when an old root resolves to a chunk.
        return { ...source, id: reference.id, href: sourceHref(source) };
      }),
    );
    if (resolved.some((source) => !source)) return { sources: [], status: 'unavailable' };
    return { sources: resolved as SourceProvenance[], status: 'ready' };
  }

  async hydrateSession<T extends OnboardingSession>(
    session: T,
    userId: string,
    authorizedAccessScopes?: string[],
    authorizedMessageId?: string,
  ): Promise<T> {
    const [view] = await this.hydrateSessions(
      [session],
      userId,
      authorizedAccessScopes,
      authorizedMessageId,
    );
    return view!;
  }

  async hydrateSessions<T extends OnboardingSession>(
    sessions: T[],
    userId: string,
    authorizedAccessScopes?: string[],
    authorizedMessageId?: string,
  ): Promise<T[]> {
    // Only the sessions returned in this one request share authority. Never
    // cache a principal's grants or a published map across requests.
    let grants: Promise<string[]> | undefined;
    const scopes = () =>
      (grants ??= Promise.resolve()
        .then(() => authorizedAccessScopes ?? this.resolveAccessScopes(userId))
        .catch(() => {
          console.error('Assistant source-link resolution failed.');
          return [];
        }));
    const publications = new Map<string | undefined, Promise<GuideGraphState | undefined>>();
    const published = (id?: string) => {
      const prior = publications.get(id);
      if (prior) return prior;
      const view = scopes()
        .then(async (access) => {
          if (!access.length || !this.knowledgeMaps?.getPublished) return;
          const map = await this.knowledgeMaps.getPublished(access, id);
          if (id && map.id !== id) return;
          return projectKnowledgeMapToGuide(map);
        })
        .catch(() => undefined);
      publications.set(id, view);
      return view;
    };
    // Store in-flight requests as well as results, scoped to this single history read.
    const lookups: SourceLookups = new Map();
    const resolveHistory: ResolveHistory = async (sources) =>
      this.resolveSet(sources, await scopes(), 'history', lookups);
    return Promise.all(
      sessions.map((session) =>
        this.hydrateView(session, scopes, published, resolveHistory, authorizedMessageId),
      ),
    );
  }

  private async hydrateView<T extends OnboardingSession>(
    session: T,
    scopes: () => Promise<string[]>,
    published: (id?: string) => Promise<GuideGraphState | undefined>,
    resolveHistory: ResolveHistory,
    authorizedMessageId?: string,
  ): Promise<T> {
    const latest = session.chatHistory.at(-1);
    const authorized = latest?.id === authorizedMessageId ? latest : undefined;
    const review = (message: ChatMessage) =>
      message !== authorized && needsHistoricalReview(message);
    // Only pair a reply with its own adjacent request. Missing or revoked
    // bindings still go through the existing source authorization path.
    const uncited = (message: ChatMessage, index: number) => {
      const previous = session.chatHistory[index - 1];
      if (message === authorized || message.role !== 'assistant' || previous?.role !== 'user')
        return message;
      return reviewUncitedHistory(previous.content, message);
    };
    const hasGuideSources = Object.values(session.guide.nodes).some((node) => node.sources.length);
    const hasReferences = session.chatHistory.some(
      (message) =>
        message.roadmapReferences?.length ||
        message.guideNodeIds?.length ||
        message.focusStepIds?.length,
    );
    const stored = session.guide;
    const projected = Boolean(
      stored.knowledgeMapId ||
      stored.knowledgeMapVersionId ||
      stored.projectedKnowledgeMapNodeIds?.length,
    );
    if (!session.chatHistory.some(review) && !hasGuideSources && !hasReferences && !projected)
      return { ...session, chatHistory: session.chatHistory.map(uncited) };
    const accessScopes = await scopes();

    const chatHistory = await Promise.all(
      session.chatHistory.map((message, index) =>
        review(message) ? this.hydrateMessage(message, resolveHistory) : uncited(message, index),
      ),
    );
    if (!hasGuideSources && !hasReferences && !projected) return { ...session, chatHistory };
    const current = projected || hasReferences ? await published(stored.knowledgeMapId) : undefined;
    const guide =
      hasGuideSources || projected
        ? await this.hydrateGuide(stored, resolveHistory, current)
        : stored;
    const nodeFor = (id: string) => {
      if (current && Object.hasOwn(current.nodes, id)) return current.nodes[id];
      if (Object.hasOwn(guide.nodes, id)) return guide.nodes[id];
    };
    const visible = (id: string) => Boolean(nodeFor(id));
    const currentTurn = latest?.id === authorizedMessageId && authorizedMessageId !== undefined;
    return {
      ...session,
      guide,
      chatHistory: chatHistory.map((message, index) => {
        if (
          currentTurn &&
          index >= chatHistory.length - 2 &&
          accessScopes.length &&
          !projected &&
          !this.knowledgeMaps?.getPublished
        )
          return message;
        return {
          ...message,
          ...(message.guideNodeIds && { guideNodeIds: message.guideNodeIds.filter(visible) }),
          ...(message.focusStepIds && { focusStepIds: message.focusStepIds.filter(visible) }),
          ...(message.roadmapReferences && {
            roadmapReferences: message.roadmapReferences.flatMap(({ nodeId }) => {
              const node = nodeFor(nodeId);
              return node ? [{ nodeId, title: node.title, summary: node.summary }] : [];
            }),
          }),
        };
      }),
      ...('guideNodeCount' in session ? { guideNodeCount: Object.keys(guide.nodes).length } : {}),
    };
  }

  private async hydrateGuide(
    guide: GuideGraphState,
    resolveHistory: ResolveHistory,
    current?: GuideGraphState,
  ): Promise<GuideGraphState> {
    const projected = projectedNodeIds(guide);
    const entries = await Promise.all(
      Object.entries(guide.nodes).map(async ([id, node]) => {
        if (projected.has(id)) {
          if (!current || !Object.hasOwn(current.nodes, id)) return null;
          return [id, current.nodes[id]!] as const;
        }
        if (!node.sources.length) return [id, node] as const;
        const resolved = await resolveHistory(node.sources).catch(() => null);
        if (resolved?.status !== 'ready') return null;
        return [id, { ...node, sources: resolved.sources }] as const;
      }),
    );
    const nodes = Object.fromEntries(entries.filter((entry) => entry !== null));
    const visible = (id: string) => Object.hasOwn(nodes, id);
    for (const node of Object.values(nodes)) {
      nodes[node.id] = {
        ...node,
        children: node.children.filter(visible),
        parentId: node.parentId && visible(node.parentId) ? node.parentId : undefined,
      };
    }
    return {
      ...guide,
      ...(guide.knowledgeMapId || guide.knowledgeMapVersionId
        ? {
            knowledgeMapId: current?.knowledgeMapId,
            knowledgeMapVersionId: current?.knowledgeMapVersionId,
          }
        : {}),
      nodes,
      rootNodeIds: guide.rootNodeIds.filter(visible),
      expandedNodeIds: guide.expandedNodeIds.filter(visible),
      selectedNodeId:
        guide.selectedNodeId && visible(guide.selectedNodeId) ? guide.selectedNodeId : undefined,
      projectedKnowledgeMapNodeIds: guide.projectedKnowledgeMapNodeIds?.filter(visible),
    };
  }

  async resolveSource(
    sourceId: string,
    userId: string,
    expected?: SourceProvenance['metadata'],
  ): Promise<SourceProvenance | null> {
    try {
      const accessScopes = await this.resolveAccessScopes(userId);
      return await this.lookupSource(sourceId, accessScopes, expected);
    } catch {
      console.error('Assistant source lookup failed.');
      return null;
    }
  }

  private async hydrateMessage(
    message: ChatMessage,
    resolveHistory: ResolveHistory,
  ): Promise<ChatMessage> {
    if (!message.sources?.length) return unavailableMessage(message);
    const ids = new Set(message.sources.map((source) => source.id));
    if (message.citationSegments?.some((segment) => segment.sourceIds.some((id) => !ids.has(id)))) {
      return unavailableMessage(message);
    }
    try {
      const resolved = await resolveHistory(message.sources);
      if (resolved.status === 'unavailable') return unavailableMessage(message);
      return { ...withoutSourceLinkStatus(message), sources: resolved.sources };
    } catch {
      console.error('Assistant source-link resolution failed.');
      return unavailableMessage(message);
    }
  }

  private async lookupSource(
    sourceId: string,
    accessScopes: string[],
    expected?: SourceProvenance['metadata'],
  ): Promise<SourceProvenance | null> {
    if (!accessScopes.length) return null;
    const section = typeof expected?.sectionKey === 'string' ? expected.sectionKey : undefined;
    let knowledgeSource: SourceProvenance | null | undefined;
    try {
      knowledgeSource = await this.knowledgeMaps?.resolveSource(sourceId, accessScopes, section);
    } catch (error) {
      if (error instanceof KnowledgeMapNotFoundError) return null;
      throw error;
    }
    const options: RetrievalOptions = {
      webSearchEnabled: false,
      allowedAccessScopes: accessScopes,
    };
    const source = knowledgeSource ?? (await this.rag.resolveSource(sourceId, options, section));
    if (!source || !matchesScope(source, accessScopes)) return null;
    if (
      source.id !== sourceId &&
      source.metadata?.rootSourceId !== sourceId &&
      source.metadata?.sourceId !== sourceId
    )
      return null;
    for (const key of bindingKeys) {
      if (expected?.[key] !== undefined && expected[key] !== source.metadata?.[key]) return null;
    }
    return source;
  }
}

export class DirectSourceLinkResolver extends SourceLinkService {
  constructor() {
    // A caller without an authoritative resolver can link the current response only.
    super({ resolveSource: async () => null }, async () => []);
  }

  override async resolveSources(
    sources: SourceProvenance[],
    _userId?: string,
    authorizedAccessScopes?: string[],
    origin: SourceUse = 'live',
  ): Promise<ResolvedSourceSet> {
    // Only unbound, inline demo evidence is usable without an authority.
    if (
      origin === 'history' &&
      (!authorizedAccessScopes?.includes('all_users') ||
        sources.some(
          (source) =>
            source.metadata ||
            source.uri ||
            source.href ||
            source.sourceType !== 'knowledge_base' ||
            source.excerpt === PERSISTED_SOURCE_EXCERPT,
        ))
    ) {
      return { sources: [], status: 'unavailable' };
    }
    const resolved = sources.map((source) => ({
      ...source,
      href: sourceHref(source),
    }));
    return { sources: resolved, status: 'ready' };
  }
}

export function safeHttpHref(value: string | undefined): string | undefined {
  if (!value) return undefined;

  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username || url.password) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

export function internalSourceHref(
  sourceId: string,
  metadata?: SourceProvenance['metadata'],
): string {
  const query = new URLSearchParams();
  if (typeof metadata?.sourceVersionId === 'string' && metadata.sourceVersionId) {
    query.set('version', metadata.sourceVersionId);
  }
  if (typeof metadata?.sectionKey === 'string' && metadata.sectionKey) {
    query.set('section', metadata.sectionKey);
  }
  return `/api/sources/${encodeURIComponent(sourceId)}${query.size ? `?${query}` : ''}`;
}

function isPublicWebSource(source: SourceProvenance): boolean {
  const metadata = source.metadata;
  return (
    (source.sourceType === 'web' || (!source.sourceType && source.kind === 'web')) &&
    !metadata?.rootSourceId &&
    !metadata?.sourceVersionId &&
    !metadata?.sectionKey &&
    !metadata?.accessScope
  );
}

function sourceHref(source: SourceProvenance): string {
  if (isPublicWebSource(source)) {
    const href = safeHttpHref(source.uri);
    if (href) return href;
  }
  return internalSourceHref(source.id, source.metadata);
}

function matchesScope(source: SourceProvenance, accessScopes: string[]): boolean {
  const scope = source.metadata?.accessScope;
  return (
    accessScopes.length > 0 &&
    (scope === undefined || (typeof scope === 'string' && accessScopes.includes(scope)))
  );
}

function needsHistoricalReview(message: ChatMessage): boolean {
  return (
    message.role === 'assistant' &&
    Boolean(
      message.sources?.length ||
      message.sourceLinkStatus === 'unavailable' ||
      message.citationSegments?.some((segment) => segment.sourceIds.length),
    )
  );
}

function unavailableMessage(message: ChatMessage): ChatMessage {
  // Both the plain answer and the structured Markdown can contain restricted information.
  return {
    id: message.id,
    role: 'assistant',
    createdAt: message.createdAt,
    content: UNAVAILABLE_HISTORY_RESPONSE,
    sources: [],
    sourceLinkStatus: 'unavailable',
  };
}

function withoutSourceLinkStatus(message: ChatMessage): ChatMessage {
  const result = { ...message };
  delete result.sourceLinkStatus;
  return result;
}
