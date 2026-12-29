import { isDeepStrictEqual } from 'node:util';
import type { AiUsageStats, AskResponse, SourceProvenance } from '@onboarding/shared';
import { UNSUPPORTED_INFORMATION_RESPONSE } from '@/lib/assistantResponsePolicy';
import type {
  AnswerProvider,
  AnswerRequest,
  AnswerResult,
} from '@/server/core/ports/answerProvider';
import { localHashEmbeddingProfile } from '@/server/embeddingProfile';
import { LocalHashEmbeddingService } from '@/server/embeddingService';
import { NoopLogService, type AiUsageLogInput } from '@/server/logService';
import { AskService } from '@/server/modules/ask/ask.service';
import {
  GroundedAnswerCache,
  type AnswerCacheMetric,
} from '@/server/modules/assistant/answerCache';
import { RagService } from '@/server/modules/rag/rag.service';
import { PgvectorKnowledgeBase } from '@/server/pgvectorKnowledgeBase';
import { estimateTokenCount } from '@/server/ragIngestion/chunker';
import { splitRequests } from '@/server/retrievalQuery';
import { internalSourceHref, SourceLinkService } from '@/server/sourceLinkService';
import { DisabledWebSearchProvider } from '@/server/webSearchProvider';
import {
  InvalidInput,
  publish,
  withVectorFixture,
  type Database,
  type Example,
  type Material,
} from './rag-evaluate-vector';

const ttlMs = 10_000;
const mentoring: Material = {
  id: 'mentoring',
  title: 'Supervisor routines',
  audience: 'managers',
  text: '# Mentoring commitments\n\nReview mentoring commitments on the supervisor dashboard.',
};

interface Scenario {
  id: string;
  question: string;
  expectedIds: string[];
  secondOwner?: boolean;
  elevated?: boolean;
  revoked?: boolean;
  bypass?: boolean;
  update?: boolean;
  expire?: boolean;
  simultaneous?: boolean;
}

function scenarios(examples: Example[]): Scenario[] {
  const from = (name: string) => {
    const item = examples.find((entry) => entry.id === name);
    if (!item) throw new InvalidInput('Required cache example is missing.');
    return { question: item.input.question, expectedIds: item.metadata.expectedIds };
  };
  const privateQuestion = 'Where do I review mentoring commitments?';
  return [
    { id: 'c01', ...from('vpn-short') },
    { id: 'c02', ...from('vpn-short'), secondOwner: true },
    { id: 'c03', ...from('vpn-short'), elevated: true },
    { id: 'c04', question: privateQuestion, expectedIds: [mentoring.id], elevated: true },
    { id: 'c05', question: privateQuestion, expectedIds: [], bypass: true, revoked: true },
    { id: 'c06', ...from('salary-manager'), elevated: true, bypass: true },
    { id: 'c07', question: 'Which discounts cover bicycles?', expectedIds: [], bypass: true },
    { id: 'c08', ...from('laptop-and-mileage') },
    { id: 'c09', ...from('badge-before') },
    { id: 'c10', ...from('badge-after'), update: true },
    { id: 'c11', ...from('badge-after'), expire: true },
    { id: 'c12', ...from('mfa'), simultaneous: true },
  ];
}

// Use only retrieved passages. Labels and expected answer text are never available
// to the provider. The local counts describe its actual input and output.
function extractAnswer({ prompt, sources }: AnswerRequest): AnswerResult & { usage: AiUsageStats } {
  const segments = sources.slice(0, splitRequests(prompt).length > 1 ? 2 : 1).map((source) => ({
    markdown: source.excerpt.split(/\n\n/).at(-1)!.trim(),
    sourceIds: [source.id],
  }));
  const content = segments.map((segment) => segment.markdown).join('\n\n');
  const inputTokens = estimateTokenCount(
    [prompt, ...sources.map((source) => source.excerpt)].join('\n\n'),
  );
  const outputTokens = estimateTokenCount(content || 'unsupported information');
  const usage = {
    model: 'local-estimate',
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
  return segments.length
    ? { kind: 'answered', content, citationSegments: segments, usage }
    : { kind: 'unsupported', subject: 'information', usage };
}

function evidenceMatches(reply: AskResponse, expected: string[]): boolean {
  const citations = reply.citationSegments ?? [];
  if (!expected.length) {
    return (
      reply.answer === UNSUPPORTED_INFORMATION_RESPONSE &&
      !reply.sources.length &&
      !citations.length
    );
  }
  const actual = reply.sources.map((source) => source.metadata?.documentKey);
  return (
    isDeepStrictEqual(actual.sort(), [...expected].sort()) &&
    reply.answer === citations.map((segment) => segment.markdown).join('\n\n') &&
    citations.length === expected.length &&
    reply.sources.every(
      (source) =>
        source.metadata?.sourceVersionId &&
        source.metadata.sectionKey &&
        source.href === internalSourceHref(source.id, source.metadata) &&
        citations.some(
          (segment) =>
            segment.sourceIds.length === 1 &&
            segment.sourceIds[0] === source.id &&
            source.excerpt.endsWith(segment.markdown),
        ),
    )
  );
}

function counters() {
  return {
    generated: [] as AiUsageStats[],
    logged: [] as AiUsageStats[],
    states: [] as AnswerCacheMetric['cacheStatus'][],
    failures: 0,
  };
}

function harness(db: Database, enabled: boolean) {
  let now = 0;
  let scopes: string[] = [];
  let owner = '';
  let stats = counters();
  let pending: Promise<void> | undefined;
  let release: (() => void) | undefined;
  const logs = new (class extends NoopLogService {
    override async recordAiUsage({ usage }: AiUsageLogInput) {
      stats.logged.push({ ...usage });
    }
    override async recordAiFailure() {
      stats.failures++;
    }
    override async recordAnswerCache(event: AnswerCacheMetric) {
      stats.states.push(event.cacheStatus);
      if (stats.states.length === 2) release?.();
    }
  })();
  const answers: AnswerProvider = {
    async answer(request) {
      const result = extractAnswer(request);
      stats.generated.push({ ...result.usage });
      if (pending) await pending;
      return result;
    },
  };
  const resolve = async (userId: string) => {
    if (userId !== owner) throw new Error('Unexpected identity');
    return scopes;
  };
  const vector = new PgvectorKnowledgeBase(
    db,
    new LocalHashEmbeddingService(),
    5,
    ['all_users'],
    localHashEmbeddingProfile,
    { maxEntries: enabled ? 128 : 0 },
  );
  const rag = new RagService(new DisabledWebSearchProvider(), [], vector, false);
  const links = new SourceLinkService(rag, resolve);
  const cache = enabled
    ? new GroundedAnswerCache(
        { maxEntries: 32, ttlMs },
        (event) => logs.recordAnswerCache(event),
        () => now,
      )
    : undefined;
  const service = new AskService(rag, answers, logs, resolve, links, cache);

  async function lookup(source: SourceProvenance) {
    return links.resolveSource(source.id, owner, source.metadata);
  }
  async function run(item: Scenario) {
    if (item.expire) now += ttlMs;
    stats = counters();
    scopes = item.elevated ? ['all_users', 'managers'] : ['all_users'];
    owner = item.secondOwner ? 'actor-b' : 'actor-a';
    const ask = () => service.ask({ question: item.question, userId: 'untrusted' }, owner);
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (enabled && item.simultaneous) {
      // Keep generation open until both callers reach the cache. A missing event
      // times out and fails the status check instead of hanging the replay.
      pending = new Promise<void>((done) => {
        release = done;
        timer = setTimeout(done, 5000);
      });
    }
    let responses: AskResponse[];
    try {
      responses = item.simultaneous
        ? await Promise.all([ask(), ask()])
        : [await ask(), await ask()];
    } finally {
      clearTimeout(timer);
      pending = undefined;
      release = undefined;
    }
    if (stats.failures) throw new Error('Ask pipeline failed');
    const usage = responses.flatMap((reply) => (reply.usage ? [reply.usage] : []));
    const comparable = responses.map(({ answer, sources, citationSegments }) => ({
      answer,
      sources,
      citationSegments,
    }));
    let valid = responses.every((reply) => evidenceMatches(reply, item.expectedIds));
    for (const source of responses[0]!.sources) {
      if ((await lookup(source))?.excerpt !== source.excerpt) valid = false;
    }
    return {
      comparable,
      valid,
      states: stats.states,
      usageValid:
        isDeepStrictEqual(stats.generated, stats.logged) && isDeepStrictEqual(usage, stats.logged),
      counts: {
        providerCalls: stats.generated.length,
        usageRecords: stats.logged.length,
        estimatedTokens: stats.generated.reduce((total, call) => total + call.totalTokens, 0),
      },
    };
  }
  return { run, lookup };
}

interface RetrievalCase {
  id: string;
  expectedIds: string[];
  rankedIds: string[];
}

function exchangeCases(documents: Material[]) {
  const known = new Set([...documents.map((doc) => doc.id), mentoring.id]);
  const aliases = new Map<string, string>();
  // A custom label may contain private text. Colons cannot appear in fixture IDs.
  function expectedId(key: string) {
    if (known.has(key)) return key;
    if (!aliases.has(key)) aliases.set(key, 'missing:' + (aliases.size + 1));
    return aliases.get(key)!;
  }
  return (item: Scenario, replies: AskResponse[]): RetrievalCase[] =>
    replies.map((reply, index) => {
      const keys = new Map(
        reply.sources.map((source) => [source.id, source.metadata?.documentKey]),
      );
      // Preserve citation order and duplicates, independent of fixture labels and source order.
      const rankedIds = (reply.citationSegments ?? []).flatMap((segment) =>
        segment.sourceIds.map((id) => {
          const key = keys.get(id);
          if (typeof key !== 'string' || !known.has(key)) throw new Error('Unmapped citation');
          return key;
        }),
      );
      return {
        id: item.id + '-' + (index + 1),
        expectedIds: item.expectedIds.map(expectedId),
        rankedIds,
      };
    });
}

async function replay(
  db: Database,
  documents: Material[],
  examples: Example[],
  includeExchange: boolean,
) {
  const suite = scenarios(examples);
  const project = exchangeCases(documents);
  const exchange: { cold: RetrievalCase[]; warm: RetrievalCase[] } | undefined = includeExchange
    ? { cold: [], warm: [] }
    : undefined;
  const embeddings = new LocalHashEmbeddingService();
  await publish(db, embeddings, [...documents, mentoring], 'managers', 'initial');
  await publish(db, embeddings, documents, 'all_users', 'initial');
  const baseline = harness(db, false);
  const cached = harness(db, true);
  const rows = [];
  let prior: AskResponse | undefined;
  for (const item of suite) {
    if (item.update) await publish(db, embeddings, documents, 'all_users', 'updated');
    const direct = await baseline.run(item);
    const reuse = await cached.run(item);
    if (exchange) {
      exchange.cold.push(...project(item, direct.comparable));
      exchange.warm.push(...project(item, reuse.comparable));
    }
    const consistent =
      isDeepStrictEqual(direct.comparable, reuse.comparable) &&
      isDeepStrictEqual(reuse.comparable[0], reuse.comparable[1]);
    let evidenceValid = direct.valid && reuse.valid;
    const current = reuse.comparable[0]!;
    if (item.update || item.revoked) {
      const previous = prior?.sources[0];
      if (!previous || prior?.answer === current.answer || (await cached.lookup(previous)))
        evidenceValid = false;
    }
    prior = current;
    const expectedStates = item.bypass
      ? ['bypass', 'bypass']
      : ['miss', item.simultaneous ? 'coalesced' : 'hit'];
    const usageValid =
      direct.usageValid &&
      reuse.usageValid &&
      direct.counts.providerCalls === 2 &&
      reuse.counts.providerCalls === (item.bypass ? 2 : 1) &&
      direct.counts.estimatedTokens > 0 &&
      direct.counts.estimatedTokens === reuse.counts.estimatedTokens * (item.bypass ? 1 : 2);
    const passed =
      consistent && evidenceValid && usageValid && isDeepStrictEqual(reuse.states, expectedStates);
    rows.push({
      id: item.id,
      passed,
      consistent,
      evidenceValid,
      usageValid,
      states: reuse.states,
      baseline: direct.counts,
      cached: reuse.counts,
    });
  }
  const totals = (samples: { providerCalls: number; estimatedTokens: number }[]) =>
    samples.reduce(
      (acc, sample) => ({
        providerCalls: acc.providerCalls + sample.providerCalls,
        estimatedTokens: acc.estimatedTokens + sample.estimatedTokens,
      }),
      { providerCalls: 0, estimatedTokens: 0 },
    );
  const before = totals(rows.map((row) => row.baseline));
  const after = totals(rows.map((row) => row.cached));
  return {
    summary: {
      cases: rows.length,
      passed: rows.filter((row) => row.passed).length,
      requestsPerRun: rows.length * 2,
      usageBasis: 'local_estimate',
      baseline: before,
      cached: after,
      avoidedProviderCalls: before.providerCalls - after.providerCalls,
      avoidedEstimatedTokens: before.estimatedTokens - after.estimatedTokens,
    },
    rows,
    exchange,
  };
}

try {
  const args = process.argv.slice(2);
  const fromStdin = args.includes('--stdin');
  const exchangeOnly = args.includes('--exchange');
  const combined = args.includes('--with-exchange');
  if (
    new Set(args).size !== args.length ||
    args.some((arg) => !['--check', '--stdin', '--exchange', '--with-exchange'].includes(arg)) ||
    (combined && (fromStdin || exchangeOnly))
  ) {
    throw new InvalidInput(
      'Usage: rag-evaluate-cache.ts [--check] [--with-exchange | [--stdin] [--exchange]]',
    );
  }
  const report = await withVectorFixture(
    (db, documents, examples) => replay(db, documents, examples, exchangeOnly || combined),
    fromStdin,
  );
  if (!report.rows.length) throw new Error('Empty replay');
  process.stdout.write(JSON.stringify(exchangeOnly ? report.exchange : report) + '\n');
  if (args.includes('--check') && report.summary.passed !== report.summary.cases) {
    console.error('Offline answer cache checks failed.');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(
    error instanceof InvalidInput ? error.message : 'Offline answer cache replay failed.',
  );
  process.exitCode = 2;
}
