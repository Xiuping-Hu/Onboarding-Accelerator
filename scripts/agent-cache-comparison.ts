import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { vectorCacheKey } from '../apps/web/src/server/pgvectorRetrievalCache';

export const limits = { maxEntries: 4, ttlMs: 60_000 };
type Policy = 'lru' | 'slru';
type Entry = { revision: string; expiresAt: number };

// Only model serial, completed reads. The two layers have independent entry budgets.
class Cache {
  private readonly recent = new Map<string, Entry>();
  private readonly protectedEntries = new Map<string, Entry>();

  constructor(private readonly policy: Policy) {}

  access(key: string, now: number, revision?: string) {
    const segment = this.protectedEntries.has(key) ? this.protectedEntries : this.recent;
    const entry = segment.get(key);
    segment.delete(key);
    const checked = !!entry && entry.expiresAt > now;
    if (checked && entry.revision === revision) {
      const target = this.policy === 'slru' ? this.protectedEntries : this.recent;
      target.set(key, entry);
      if (this.protectedEntries.size > limits.maxEntries / 2) {
        const oldest = this.protectedEntries.entries().next().value!;
        this.protectedEntries.delete(oldest[0]);
        this.recent.set(...oldest);
      }
      return { status: 'hit', checked };
    }
    if (!revision) return { status: 'bypass', checked };
    if (this.recent.size + this.protectedEntries.size >= limits.maxEntries) {
      this.recent.delete(this.recent.keys().next().value!);
    }
    this.recent.set(key, { revision, expiresAt: now + limits.ttlMs });
    return { status: 'miss', checked };
  }
}

interface Options {
  ownerId?: string;
  sessionId?: string;
  accessScopes?: string[];
  version?: string;
  hidden?: boolean;
}

function step(prompt: string, now: number, options: Options = {}) {
  const {
    sessionId,
    ownerId = 'first',
    accessScopes = ['all_users', 'employees'],
    version = 'v1',
  } = options;
  const source = {
    id: 'guide',
    title: 'Guide',
    sourceType: 'knowledge_base',
    excerpt: 'Synthetic passage',
    metadata: { sourceVersionId: version, accessScope: 'all_users' },
  };
  return {
    now,
    ctx: { operation: sessionId ? 'chat' : 'ask', ownerId, sessionId, accessScopes },
    request: { prompt, sources: options.hidden ? [] : [source] },
  };
}

const series = (sequence: string) => [...sequence].map((id, i) => step(id, i));
const updated = { version: 'v2' };
export const workloads = {
  repeated: [
    ...series('ABABABAB'),
    step('A', 8, { ownerId: 'second' }),
    step('A', 9, { ownerId: 'second' }),
  ],
  oneOffStream: [...'ABABCDEFGHIJAB'].map((id, i) =>
    step(id, i, id === 'A' || id === 'B' ? {} : { sessionId: 'fresh-' + id }),
  ),
  shift: series('ABABCDECDECDE'),
  invalidation: [
    step('A', 0),
    step('A', 59_999),
    step('A', 60_000),
    step('A', 60_001, updated),
    step('A', 60_002, updated),
    step('A', 60_003, { ...updated, accessScopes: ['all_users'] }),
    step('A', 60_004, { ...updated, accessScopes: [] }),
    step('A', 60_005, { ...updated, hidden: true }),
  ],
};

export function replay(steps: ReturnType<typeof step>[], policy: Policy) {
  const vectors = new Cache(policy);
  const answers = new Cache(policy);
  return steps.map(({ ctx, request, now }) => {
    if (!ctx.accessScopes.length) return null;
    const scopes = [...new Set(ctx.accessScopes)].sort();
    const key = vectorCacheKey(request.prompt, scopes, 'offline', 1, 0);
    const revision = request.sources[0]?.metadata.sourceVersionId;
    const { status: vector, checked } = vectors.access(key, now, revision);
    // Only versioned, eligible fixtures reach the answer key. A missing row bypasses it.
    if (!revision) return { vector, checked, answer: 'bypass' };
    const answerKey = createHash('sha256')
      .update(JSON.stringify([ctx.operation, ctx.ownerId, ctx.sessionId, scopes, request]))
      .digest('hex');
    // The full evidence is already part of this key. A marker stands in for a reusable reply.
    const answer = answers.access(answerKey, now, 'cited').status;
    return { vector, checked, answer };
  });
}

function summarize(decisions: ReturnType<typeof replay>) {
  const allowed = decisions.filter((item) => item !== null);
  const vectorHits = allowed.filter((item) => item.vector === 'hit').length;
  const checks = allowed.filter((item) => item.checked).length;
  const answerHits = allowed.filter((item) => item.answer === 'hit').length;
  return {
    requests: decisions.length,
    denied: decisions.length - allowed.length,
    vectorHits,
    checks,
    rejected: checks - vectorHits,
    searches: allowed.length - vectorHits,
    answerHits,
    answerBypasses: allowed.filter((item) => item.answer === 'bypass').length,
    generations: allowed.length - answerHits,
  };
}

export function compare() {
  return Object.fromEntries(
    Object.entries(workloads).map(([name, steps]) => [
      name,
      { lru: summarize(replay(steps, 'lru')), slru: summarize(replay(steps, 'slru')) },
    ]),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(JSON.stringify(compare()) + '\n');
}
