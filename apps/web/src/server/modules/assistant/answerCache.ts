import { createHash } from 'node:crypto';
import type { AnswerRequest } from '../../core/ports/answerProvider';
import type { RetrievalAgentTrace } from '../rag/rag.service';
import type { MaterializedAssistantAnswer } from './assistantResponse';

export interface AnswerCacheContext {
  operation: 'ask' | 'chat';
  ownerId: string;
  accessScopes: string[];
  sessionId?: string;
  webSearchEnabled?: boolean;
  partialFailure?: boolean;
  retrieval?: RetrievalTiming;
}

export interface AnswerCacheMetric {
  operation: AnswerCacheContext['operation'];
  cacheStatus: 'hit' | 'miss' | 'coalesced' | 'bypass';
  status?: 'completed' | 'failed';
  durationMs?: number;
  retrieval?: RetrievalTiming;
}

interface RetrievalTiming {
  durationMs: number;
  vectorCacheStatus: AnswerCacheMetric['cacheStatus'] | 'failed' | 'mixed' | 'none' | 'unknown';
}

// Project one request's retrieval before it enters the cache. Never retain the trace,
// derive a join key from a request or add timing information to the answer cache key.
export function retrievalTiming(start: number, trace?: RetrievalAgentTrace): RetrievalTiming {
  const durationMs = Math.round(performance.now() - start);
  const states = new Set<RetrievalTiming['vectorCacheStatus']>();
  for (const step of trace?.steps ?? []) {
    if (step.tool !== 'vector_knowledge' || step.status === 'skipped') continue;
    states.add(step.status === 'failed' ? 'failed' : (step.cacheStatus ?? 'unknown'));
  }
  return {
    durationMs,
    vectorCacheStatus:
      states.size > 1 ? 'mixed' : (states.values().next().value ?? (trace ? 'none' : 'unknown')),
  };
}

type Answer = MaterializedAssistantAnswer;
type Entry = { answer: Answer; expiresAt: number };
type Limits = { maxEntries: number; ttlMs: number };

// Every request must finish authorized retrieval before it can reach this cache.
// Never keep raw questions, account identifiers, previous turns or passage text as keys.
function cacheKey(ctx: AnswerCacheContext, request: AnswerRequest): string | undefined {
  if (
    !ctx.ownerId.trim() ||
    !ctx.accessScopes.length ||
    ctx.webSearchEnabled ||
    ctx.partialFailure ||
    request.chatHistory?.length ||
    !request.sources.length ||
    request.prompt.length > 512 ||
    !request.prompt.trim() ||
    (ctx.operation === 'chat' && !ctx.sessionId)
  )
    return;
  if (sensitive.test(request.prompt)) return;
  for (const source of request.sources) {
    const version = source.metadata?.sourceVersionId;
    if (source.sourceType !== 'knowledge_base' || typeof version !== 'string' || !version.trim())
      return;
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        ctx.operation,
        ctx.ownerId,
        ctx.sessionId,
        [...new Set(ctx.accessScopes)].sort(),
        request,
      ]),
    )
    .digest('hex');
}

const sensitive =
  /@|\d{4}|https?:\/\/|\b(?:passwords?|pins?|credentials?|keys?|tokens?|secrets?|passports?|ssn|salary|bank|remember|forget)\b|密码|密钥|证件|身份证|工资|薪资|银行卡|记住|忘记/iu;

function reusable(answer: Answer, request: AnswerRequest): boolean {
  if (answer.kind !== 'answered' || !answer.content || sensitive.test(answer.content)) return false;
  const ids = new Set(request.sources.map((source) => source.id));
  const citations = answer.citationSegments.flatMap((segment) => segment.sourceIds);
  return (
    citations.length > 0 &&
    citations.every((id) => ids.has(id)) &&
    Buffer.byteLength(JSON.stringify(answer)) <= 16_384
  );
}

function copyWithoutUsage(answer: Answer): Answer {
  return {
    kind: answer.kind,
    content: answer.content,
    citationSegments: structuredClone(answer.citationSegments),
  };
}

/** One process and one provider configuration per instance. */
export class GroundedAnswerCache {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<Answer>>();

  constructor(
    private readonly limits: Limits,
    // Replay observers need the decision before the provider resolves. Log sinks
    // receive one measured outcome per caller after generation or reuse settles.
    private readonly record?:
      | ((metric: AnswerCacheMetric) => Promise<void>)
      | {
          recordAnswerCache(metric: AnswerCacheMetric): Promise<void>;
        },
    private readonly now: () => number = Date.now,
  ) {}

  async compose(
    ctx: AnswerCacheContext,
    request: AnswerRequest,
    generate: () => Promise<Answer>,
  ): Promise<Answer> {
    const sink = this.record;
    const start = performance.now();
    let cacheStatus: AnswerCacheMetric['cacheStatus'] = 'bypass';
    let status: 'completed' | 'failed' = 'failed';
    try {
      const answer = await this.resolve(ctx, request, generate, (decision) => {
        cacheStatus = decision;
        if (typeof sink === 'function') {
          void Promise.resolve()
            .then(() => sink({ operation: ctx.operation, cacheStatus: decision }))
            .catch(() => undefined);
        }
      });
      if (answer.kind !== 'failed') status = 'completed';
      return answer;
    } finally {
      if (sink && typeof sink !== 'function') {
        const metric = {
          operation: ctx.operation,
          cacheStatus,
          status,
          durationMs: Math.round(performance.now() - start),
          retrieval: ctx.retrieval,
        };
        void Promise.resolve()
          .then(() => sink.recordAnswerCache(metric))
          .catch(() => undefined);
      }
    }
  }

  private async resolve(
    ctx: AnswerCacheContext,
    request: AnswerRequest,
    generate: () => Promise<Answer>,
    report: (status: AnswerCacheMetric['cacheStatus']) => void,
  ): Promise<Answer> {
    const { maxEntries, ttlMs } = this.limits;
    const key = maxEntries > 0 && ttlMs > 0 ? cacheKey(ctx, request) : undefined;
    if (!key) {
      report('bypass');
      return generate();
    }
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      if (existing.expiresAt > this.now()) {
        this.entries.set(key, existing);
        report('hit');
        return copyWithoutUsage(existing.answer);
      }
    }
    const pending = this.pending.get(key);
    if (pending) {
      report('coalesced');
      return copyWithoutUsage(await pending);
    }
    if (this.pending.size >= maxEntries) {
      report('bypass');
      return generate();
    }
    report('miss');
    const work = Promise.resolve().then(generate);
    this.pending.set(key, work);
    try {
      const result = await work;
      if (reusable(result, request)) {
        while (this.entries.size >= maxEntries)
          this.entries.delete(this.entries.keys().next().value!);
        this.entries.set(key, { answer: copyWithoutUsage(result), expiresAt: this.now() + ttlMs });
      }
      return result;
    } finally {
      this.pending.delete(key);
    }
  }
}
