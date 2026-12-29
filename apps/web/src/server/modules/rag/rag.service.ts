import type { SourceProvenance } from '@onboarding/shared';
import { findSeedKnowledgeSource, retrieveKnowledge } from '../../knowledgeBase';
import type { RetrievalCacheStatus, VectorRetrieval } from '../../pgvectorRetrievalCache';
import type { RagInputAdapter } from '../../ragAdapters/types';
import { buildRetrievalQueries } from '../../retrievalQuery';
import { mergeAndRerankSources } from '../../sourceMerger';
import type { WebSearchProvider } from '../../webSearchProvider';

export interface RetrievalOptions {
  webSearchEnabled: boolean;
  allowedAccessScopes?: string[];
}

export type RetrievalAgentTool =
  | 'seed_knowledge'
  | 'vector_knowledge'
  | 'input_adapter'
  | 'web_search';

export type RetrievalAgentStepStatus = 'completed' | 'skipped' | 'failed';

export interface RetrievalMetric {
  tool: RetrievalAgentTool;
  status: RetrievalAgentStepStatus;
  cacheStatus: RetrievalCacheStatus;
  cacheHit: boolean;
  sourceCount: number;
  similarityScores: number[];
  durationMs: number;
}

export interface RetrievalAgentStep {
  id: string;
  tool: RetrievalAgentTool;
  label: string;
  query: string;
  status: RetrievalAgentStepStatus;
  sourceCount: number;
  durationMs: number;
  cacheStatus?: RetrievalCacheStatus;
  cacheHit?: boolean;
  similarityScores?: number[];
  reason?: string;
  error?: string;
}

export interface RetrievalAgentTrace {
  strategy: 'agentic-rag-v1';
  originalQuery: string;
  subqueries: string[];
  steps: RetrievalAgentStep[];
}

export interface RetrievalContext {
  query: string;
  sources: SourceProvenance[];
  knowledgeBaseSources: SourceProvenance[];
  webSources: SourceProvenance[];
  agent?: RetrievalAgentTrace;
}

export interface RagRetriever {
  retrieve(query: string, options: RetrievalOptions): Promise<RetrievalContext>;
}

export interface KnowledgeRetriever {
  retrieve(query: string, allowedAccessScopes?: string[]): Promise<SourceProvenance[]>;
  retrieveWithStats?(query: string, allowedAccessScopes?: string[]): Promise<VectorRetrieval>;
  resolveSource?(
    sourceId: string,
    allowedAccessScopes?: string[],
    sectionKey?: string,
  ): Promise<SourceProvenance | null>;
}

export class RagService implements RagRetriever {
  // An indexed identity only reserves its route. The registry keeps no vector content.
  private readonly sourceRegistry = new Map<string, SourceProvenance | null>();

  constructor(
    private readonly webSearchProvider: WebSearchProvider,
    private readonly inputAdapters: RagInputAdapter[] = [],
    private readonly vectorKnowledgeBase?: KnowledgeRetriever,
    private readonly seedKnowledgeEnabled = true,
    private readonly recordMetric?: (metric: RetrievalMetric) => void | Promise<void>,
  ) {}

  async retrieve(query: string, options: RetrievalOptions): Promise<RetrievalContext> {
    const agent = createAgentTrace(query);
    const knowledgeBaseSources: SourceProvenance[] = [];
    const webSources: SourceProvenance[] = [];
    const scopes = options.allowedAccessScopes;
    if (scopes?.length === 0) {
      return { query, sources: [], knowledgeBaseSources, webSources, agent };
    }

    // Adapters can share the same directory or URL cache. Keep them in one
    // queue, even if an adapter also supplies vector retrieval or web search.
    const adapters = new Set<object>(this.inputAdapters);
    for (const subquery of agent.subqueries) {
      const tasks: Promise<ExecutedStep>[] = [];
      const tails = new Map<object, Promise<ExecutedStep>>();
      const schedule = (step: PlannedRetrievalStep, provider?: object) => {
        const id = `step-${agent.steps.length + tasks.length + 1}`;
        const queue = provider && adapters.has(provider) ? adapters : provider;
        const previous = queue && tails.get(queue);
        const run = () => this.executeStep(step, id);
        const task = previous ? previous.then(run) : run();
        if (queue) tails.set(queue, task);
        tasks.push(task);
      };

      // At most one active seed, vector, adapter and web lookup. Finish this
      // subquery before starting another on any of the same providers.
      schedule({
        tool: 'seed_knowledge',
        label: 'Built-in onboarding knowledge',
        query: subquery,
        skipReason: this.seedKnowledgeEnabled ? undefined : 'Seed knowledge is disabled.',
        run: () => retrieveKnowledge(subquery),
      });

      schedule(
        {
          tool: 'vector_knowledge',
          label: 'Pgvector knowledge chunks',
          query: subquery,
          skipReason: this.vectorKnowledgeBase ? undefined : 'Vector retrieval is not configured.',
          run: () =>
            this.vectorKnowledgeBase?.retrieveWithStats?.(subquery, scopes) ??
            this.vectorKnowledgeBase?.retrieve(subquery, scopes) ??
            Promise.resolve([]),
        },
        this.vectorKnowledgeBase,
      );

      for (const adapter of this.inputAdapters) {
        schedule(
          {
            tool: 'input_adapter',
            label: `${adapter.sourceKind}:${adapter.id}`,
            query: subquery,
            run: async () =>
              (await adapter.retrieve(subquery)).filter((source) =>
                sourceMatchesAccess(source, scopes),
              ),
          },
          adapter,
        );
      }

      schedule(
        {
          tool: 'web_search',
          label: 'Policy-gated web search',
          query: subquery,
          skipReason: options.webSearchEnabled
            ? undefined
            : 'Web search is disabled for this request.',
          run: async () =>
            (await this.webSearchProvider.search(subquery)).filter((source) =>
              sourceMatchesAccess(source, scopes),
            ),
        },
        this.webSearchProvider,
      );

      // All independent lookups have started. Consume them in plan order so a
      // slow provider cannot reorder tied results, traces or earlier log writes.
      for await (const { trace, sources, metric } of tasks) {
        agent.steps.push(trace);
        addSources(sources, knowledgeBaseSources, webSources);
        if (!metric) continue;
        try {
          await this.recordMetric?.(metric);
        } catch {
          // A failed log write cannot invalidate an authorized result.
        }
      }
    }

    const dedupedKnowledgeBaseSources = dedupeByBestScore(knowledgeBaseSources);
    const dedupedWebSources = dedupeByBestScore(webSources);
    const sources = mergeAndRerankSources(knowledgeBaseSources, webSources, undefined, query);
    this.rememberSources(sources);

    return {
      query,
      sources,
      knowledgeBaseSources: dedupedKnowledgeBaseSources,
      webSources: dedupedWebSources,
      agent,
    };
  }

  async resolveSource(
    sourceId: string,
    options: RetrievalOptions,
    sectionKey?: string,
  ): Promise<SourceProvenance | null> {
    if (options.allowedAccessScopes?.length === 0) return null;
    const cached = this.sourceRegistry.get(sourceId);
    if (cached === null || /(^|:)rag:/.test(sourceId)) {
      return (
        this.vectorKnowledgeBase?.resolveSource?.(
          sourceId,
          options.allowedAccessScopes,
          sectionKey,
        ) ?? null
      );
    }
    const seed = findSeedKnowledgeSource(sourceId);
    if (seed && this.seedKnowledgeEnabled) {
      return seed;
    }

    // Physical IDs and root aliases of DB sources must never fall back to an
    // earlier passage when a source is disabled, superseded or no longer visible.
    const adapterId = this.inputAdapters.some((adapter) => sourceId.startsWith(`${adapter.id}:`));
    if (this.vectorKnowledgeBase?.resolveSource && !adapterId) {
      return this.vectorKnowledgeBase.resolveSource(
        sourceId,
        options.allowedAccessScopes,
        sectionKey,
      );
    }

    if (cached && sourceMatchesAccess(cached, options.allowedAccessScopes)) {
      return cached;
    }

    for (const adapter of this.inputAdapters) {
      const sources = await adapter.retrieve('');
      const resolved = sources.find(
        (source) => source.id === sourceId || source.metadata?.rootSourceId === sourceId,
      );
      if (
        resolved &&
        !isIndexed(resolved) &&
        sourceMatchesAccess(resolved, options.allowedAccessScopes)
      ) {
        return resolved;
      }
    }

    return null;
  }

  private rememberSources(sources: SourceProvenance[]): void {
    for (const source of sources) {
      if (source.metadata?.retrievalTool === 'seed_knowledge') continue;
      const value = isIndexed(source) ? null : source;
      for (const id of [source.id, source.metadata?.rootSourceId]) {
        if (typeof id !== 'string' || !id || this.sourceRegistry.get(id) === null) continue;
        this.sourceRegistry.set(id, value);
      }
    }
    while (this.sourceRegistry.size > 512) {
      this.sourceRegistry.delete(this.sourceRegistry.keys().next().value!);
    }
  }

  private async executeStep(step: PlannedRetrievalStep, id: string): Promise<ExecutedStep> {
    if (step.skipReason) {
      return {
        sources: [],
        trace: {
          id,
          tool: step.tool,
          label: step.label,
          query: step.query,
          status: 'skipped',
          sourceCount: 0,
          durationMs: 0,
          reason: step.skipReason,
        },
      };
    }

    const startedAt = performance.now();
    let cacheStatus: RetrievalCacheStatus = 'bypass';
    let sources: SourceProvenance[] = [];
    let status: RetrievalAgentStepStatus = 'completed';
    try {
      const result = await step.run();
      if (!Array.isArray(result)) cacheStatus = result.cacheStatus;
      sources = (Array.isArray(result) ? result : result.sources).map((source) =>
        annotateSource(source, step, id),
      );
    } catch {
      status = 'failed';
    }
    const metric: RetrievalMetric = {
      tool: step.tool,
      status,
      cacheStatus,
      cacheHit: cacheStatus === 'hit',
      sourceCount: sources.length,
      similarityScores: sources
        .map((source) => source.score ?? source.confidence)
        .filter((score): score is number => typeof score === 'number' && Number.isFinite(score)),
      durationMs: Math.round(performance.now() - startedAt),
    };
    return {
      metric,
      sources,
      trace: {
        ...metric,
        id,
        label: step.label,
        query: step.query,
        ...(status === 'failed' ? { error: 'Retrieval step failed.' } : {}),
      },
    };
  }
}

interface ExecutedStep {
  trace: RetrievalAgentStep;
  sources: SourceProvenance[];
  metric?: RetrievalMetric;
}

interface PlannedRetrievalStep {
  tool: RetrievalAgentTool;
  label: string;
  query: string;
  skipReason?: string;
  run: () => Promise<SourceProvenance[] | VectorRetrieval>;
}

function createAgentTrace(query: string): RetrievalAgentTrace {
  return {
    strategy: 'agentic-rag-v1',
    originalQuery: query,
    subqueries: buildRetrievalQueries(query),
    steps: [],
  };
}

function annotateSource(
  source: SourceProvenance,
  step: PlannedRetrievalStep,
  stepId: string,
): SourceProvenance {
  return {
    ...source,
    metadata: {
      ...source.metadata,
      retrievalStrategy: 'agentic-rag-v1',
      retrievalTool: step.tool,
      retrievalStepId: stepId,
    },
  };
}

function addSources(
  sources: SourceProvenance[],
  knowledgeBaseSources: SourceProvenance[],
  webSources: SourceProvenance[],
): void {
  for (const source of sources) {
    if (source.sourceType === 'web') {
      webSources.push(source);
    } else {
      knowledgeBaseSources.push(source);
    }
  }
}

function dedupeByBestScore(sources: SourceProvenance[]): SourceProvenance[] {
  const byId = new Map<string, SourceProvenance>();

  for (const source of sources) {
    const existing = byId.get(source.id);
    if (!existing || sourceScore(source) > sourceScore(existing)) {
      byId.set(source.id, source);
    }
  }

  return [...byId.values()].sort((a, b) => sourceScore(b) - sourceScore(a));
}

function sourceScore(source: SourceProvenance): number {
  return source.score ?? source.confidence ?? 0;
}

function isIndexed(source: SourceProvenance): boolean {
  return (
    source.metadata?.retrievalTool === 'vector_knowledge' ||
    typeof source.metadata?.sourceVersionId === 'string' ||
    typeof source.metadata?.logicalChunkId === 'string' ||
    /(^|:)rag:/.test(source.id)
  );
}

function sourceMatchesAccess(
  source: SourceProvenance,
  allowedAccessScopes: string[] | undefined,
): boolean {
  const accessScope = source.metadata?.accessScope;
  const scopes = allowedAccessScopes ?? ['all_users'];
  if (accessScope !== undefined)
    return typeof accessScope === 'string' && scopes.includes(accessScope);
  if (allowedAccessScopes === undefined) return true;
  if (source.sourceType === 'web' || source.kind === 'web') return true;

  const sourceKind = source.metadata?.sourceKind;
  return (
    scopes.includes('all_users') &&
    typeof sourceKind === 'string' &&
    sourceKind.startsWith('shared_directory_')
  );
}
