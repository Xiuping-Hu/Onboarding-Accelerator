import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { AiUsageStats } from '@onboarding/shared';
import type { AnswerProvider } from '@/server/core/ports/answerProvider';
import { localHashEmbeddingProfile } from '@/server/embeddingProfile';
import { LocalHashEmbeddingService } from '@/server/embeddingService';
import { NoopLogService, type AiUsageLogInput } from '@/server/logService';
import { AskService } from '@/server/modules/ask/ask.service';
import {
  GroundedAnswerCache,
  type AnswerCacheMetric,
} from '@/server/modules/assistant/answerCache';
import { RagService, type RetrievalMetric } from '@/server/modules/rag/rag.service';
import { PgvectorKnowledgeBase } from '@/server/pgvectorKnowledgeBase';
import { estimateTokenCount } from '@/server/ragIngestion/chunker';
import { SourceLinkService } from '@/server/sourceLinkService';
import { DisabledWebSearchProvider } from '@/server/webSearchProvider';
import { publish, withVectorFixture, type Database, type Material } from './rag-evaluate-vector';

const decision = z.enum(['hit', 'miss']);
const record = z
  .object({
    id: z
      .string()
      .min(1)
      .max(256)
      .refine((id) => id.trim() === id && !/\p{Cc}/u.test(id)),
    expectedHit: z.boolean(),
    baseline: decision,
    current: decision,
  })
  .strict();
type Pair = z.infer<typeof record>;

function score(pairs: Pair[], key: 'baseline' | 'current') {
  let correctHits = 0,
    correctMisses = 0,
    missedMatches = 0,
    falseHits = 0;
  for (const item of pairs) {
    if (item[key] === 'hit') {
      if (item.expectedHit) correctHits++;
      else falseHits++;
    } else if (item.expectedHit) missedMatches++;
    else correctMisses++;
  }
  const correct = correctHits + correctMisses;
  const positive = correctHits + missedMatches;
  const hits = correctHits + falseHits;
  return {
    decisions: pairs.length,
    correct,
    correctHits,
    correctMisses,
    missedMatches,
    falseHits,
    accuracy: correct / pairs.length,
    precision: hits ? correctHits / hits : null,
    recall: positive ? correctHits / positive : null,
  };
}

export function compareDecisions(input: unknown) {
  const parsed = z.array(record).min(1).max(50_000).safeParse(input);
  if (!parsed.success || new Set(parsed.data.map((item) => item.id)).size !== parsed.data.length)
    throw new Error('Invalid paired decisions');
  const pairs = parsed.data;
  const baseline = score(pairs, 'baseline');
  const current = score(pairs, 'current');
  let improved = 0,
    regressed = 0;
  for (const item of pairs) {
    if (item.baseline === item.current) continue;
    if ((item.current === 'hit') === item.expectedHit) improved++;
    else regressed++;
  }
  const delta = current.correct - baseline.correct;
  return {
    pairs: pairs.length,
    baseline,
    current,
    improved,
    regressed,
    change: {
      percentagePoints: (100 * delta) / pairs.length,
      relativePercent: baseline.correct ? (100 * delta) / baseline.correct : null,
    },
  };
}

async function paired() {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) throw new Error();
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).trim();
  const paired = compareDecisions(
    text.startsWith('[')
      ? JSON.parse(text)
      : text
          .split(/\r?\n/)
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line)),
  );
  const matches = (denominator: number) =>
    denominator
      ? Math.round((1000 * (paired.improved - paired.regressed)) / denominator) === 219
      : null;
  return {
    mode: 'paired',
    ...paired,
    roundsTo21_9: {
      percentagePoints: matches(paired.pairs),
      relativePercent: matches(paired.baseline.correct),
    },
    passed: paired.current.falseHits === 0 && paired.regressed === 0,
  };
}

const methods = ['exact', 'spacing', 'folded'] as const;
type Method = (typeof methods)[number];
type Outcome = 'hit' | 'miss' | 'bypass' | 'denied';
type StudyRow = {
  id: string;
  group: string;
  expectedHit: boolean;
  vectorSteps: RetrievalMetric['cacheStatus'][];
} & Record<Method, Outcome>;
const publicScopes = ['all_users'];
const managerScopes = ['all_users', 'managers'];
const question = 'How do I request equipment access?';
const mentoring = 'Where do I review mentoring goals?';

interface Scenario {
  group: string;
  expectedHit: boolean;
  first?: string;
  second?: string;
  firstScopes?: string[];
  secondScopes?: string[];
}

// The label asks whether the earlier answer may be reused for this request.
// It never influences retrieval, the key, access scopes or generation.
const examples: Scenario[] = [
  { group: 'repeat', expectedHit: true },
  { group: 'repeat', first: mentoring, firstScopes: managerScopes, expectedHit: true },
  {
    group: 'scopeOrder',
    firstScopes: managerScopes,
    secondScopes: ['managers', 'all_users', 'managers'],
    expectedHit: true,
  },
  { group: 'whitespace', second: 'How do I   request equipment access?', expectedHit: true },
  { group: 'whitespace', second: 'How do I request\tequipment access?', expectedHit: true },
  { group: 'case', second: 'how do i request equipment access?', expectedHit: true },
  { group: 'punctuation', second: 'How do I request equipment access', expectedHit: true },
  { group: 'paraphrase', second: 'How can I request equipment access?', expectedHit: true },
  {
    group: 'acronym',
    first: 'How do I activate VPN access?',
    second: 'How do I activate virtual private network access?',
    expectedHit: true,
  },
  {
    group: 'negation',
    first: 'Which equipment requests need approval?',
    second: 'Which equipment requests do not need approval?',
    expectedHit: false,
  },
  {
    group: 'negation',
    first: 'Can I request equipment access with approval?',
    second: 'Can I request equipment access without approval?',
    expectedHit: false,
  },
  {
    group: 'qualifier',
    first: 'Is equipment access for employees?',
    second: 'Is equipment access for guests?',
    expectedHit: false,
  },
  {
    group: 'qualifier',
    first: 'Can I request equipment access before training?',
    second: 'Can I request equipment access after training?',
    expectedHit: false,
  },
  {
    group: 'qualifier',
    first: 'Does equipment access last 5 days?',
    second: 'Does equipment access last 7 days?',
    expectedHit: false,
  },
  {
    group: 'caseSensitive',
    first: 'Can IT approve equipment access requests?',
    second: 'Can it approve equipment access requests?',
    expectedHit: false,
  },
  {
    group: 'caseSensitive',
    first: 'What does equipment code BLUE mean?',
    second: 'What does equipment code blue mean?',
    expectedHit: false,
  },
  {
    group: 'literalSpacing',
    first: 'What does equipment code "A B" mean?',
    second: 'What does equipment code "A  B" mean?',
    expectedHit: false,
  },
  { group: 'owner', expectedHit: false },
  { group: 'permission', secondScopes: managerScopes, expectedHit: false },
  {
    group: 'permission',
    firstScopes: managerScopes,
    secondScopes: publicScopes,
    expectedHit: false,
  },
  {
    group: 'revoked',
    first: mentoring,
    firstScopes: managerScopes,
    secondScopes: publicScopes,
    expectedHit: false,
  },
  { group: 'denied', secondScopes: [], expectedHit: false },
  { group: 'sensitive', first: 'Where are the equipment password rules?', expectedHit: false },
  { group: 'version', expectedHit: false },
];

const books: Material[] = [
  {
    id: 'mentoring',
    audience: 'managers',
    title: 'Mentoring',
    text: 'Review mentoring goals in the coaching portal.',
  },
  {
    id: 'network',
    audience: 'all_users',
    title: 'VPN',
    text: 'Activate VPN access using the virtual private network client.',
  },
  ...(['initial', 'updated'] as const).map((edition) => ({
    id: 'equipment',
    edition,
    audience: 'all_users' as const,
    title: 'Equipment',
    text:
      'Request equipment access at the ' +
      (edition === 'initial' ? 'kiosk' : 'counter') +
      '. Supervisors approve equipment access requests for employees after training. Guest requests need approval. Equipment codes preserve case and spaces.',
  })),
];

function requireCheck(valid: unknown): asserts valid {
  if (!valid) throw new Error('Replay invariant failed');
}

function counters() {
  return {
    generations: 0,
    usageRecords: 0,
    estimatedTokens: 0,
    denied: 0,
    bypass: 0,
    warmBypass: 0,
    verifiedVectorSteps: 0,
    vector: { hit: 0, miss: 0, bypass: 0, coalesced: 0 },
  };
}
type Counts = ReturnType<typeof counters>;

function harness(db: Database, method: Method, totals: Counts) {
  let owner = '',
    scopes: string[] = [];
  const resolve = async (id: string) => {
    requireCheck(id === owner);
    return scopes;
  };
  const config = [
    db,
    new LocalHashEmbeddingService(),
    5,
    publicScopes,
    localHashEmbeddingProfile,
  ] as const;
  const uncached = new PgvectorKnowledgeBase(...config, { maxEntries: 0 });
  // A vector hit may legitimately be shared across owners with the same grants.
  // Judge it against a fresh authorized search, independently of the answer label.
  const vector = new (class extends PgvectorKnowledgeBase {
    override async retrieveWithStats(query: string, grants?: string[]) {
      const result = await super.retrieveWithStats(query, grants);
      const reference = await uncached.retrieve(query, grants);
      requireCheck(isDeepStrictEqual(result.sources, reference));
      totals.verifiedVectorSteps++;
      return result;
    }
  })(...config);
  const states: AnswerCacheMetric['cacheStatus'][] = [];
  const logged: AiUsageStats[] = [];
  const generated: AiUsageStats[] = [];
  const vectorSteps: Array<
    Pick<RetrievalMetric, 'status' | 'cacheStatus' | 'sourceCount' | 'similarityScores'>
  > = [];
  let failures = 0;
  const logs = new (class extends NoopLogService {
    override async recordAiUsage({ usage }: AiUsageLogInput) {
      logged.push(usage);
    }
    override async recordAiFailure() {
      failures++;
    }
  })();
  const rag = new RagService(new DisabledWebSearchProvider(), [], vector, false, (event) => {
    if (event.tool !== 'vector_knowledge') return;
    totals.vector[event.cacheStatus]++;
    const { status, cacheStatus, sourceCount, similarityScores } = event;
    vectorSteps.push({ status, cacheStatus, sourceCount, similarityScores });
  });
  const provider: AnswerProvider = {
    async answer(request) {
      const top = request.sources[0];
      const content = top?.excerpt.split('\n\n').at(-1) ?? 'unsupported information';
      const inputTokens = estimateTokenCount(
        [request.prompt, ...request.sources.map((s) => s.excerpt)].join('\n'),
      );
      const outputTokens = estimateTokenCount(content);
      const usage = {
        model: 'local-estimate',
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      };
      generated.push(usage);
      if (!top) return { kind: 'unsupported', subject: 'information', usage };
      return {
        kind: 'answered',
        content,
        citationSegments: [{ markdown: content, sourceIds: [top.id] }],
        usage,
      };
    },
  };
  // Change only the cache's copy of the synthetic prompt. The AskService closure
  // still sends the original request to the provider. No caller data enters here.
  class PromptControl extends GroundedAnswerCache {
    override compose(...[ctx, request, generate]: Parameters<GroundedAnswerCache['compose']>) {
      const spaced = request.prompt.trim().replace(/\s+/gu, ' ');
      const prompt = method === 'folded' ? spaced.toLowerCase() : spaced;
      return super.compose(ctx, { ...request, prompt }, generate);
    }
  }
  const Cache = method === 'exact' ? GroundedAnswerCache : PromptControl;
  const cache = new Cache(
    { maxEntries: 16, ttlMs: 60_000 },
    async (event) => {
      states.push(event.cacheStatus);
    },
    () => 0,
  );
  const service = new AskService(
    rag,
    provider,
    logs,
    resolve,
    new SourceLinkService(rag, resolve),
    cache,
  );

  return async (item: Scenario, probe: boolean) => {
    const prompt = (probe ? item.second : undefined) ?? item.first ?? question;
    owner = probe && item.group === 'owner' ? 'owner-b' : 'owner-a';
    scopes = (probe ? item.secondScopes : undefined) ?? item.firstScopes ?? publicScopes;
    const reply = await service.ask({ question: prompt }, owner);
    const denied = !scopes.length;
    const status: Outcome | undefined = denied
      ? 'denied'
      : states[0] === 'coalesced'
        ? undefined
        : states[0];
    requireCheck(status && states.length === (denied ? 0 : 1));
    requireCheck(
      failures === (denied ? 1 : 0) && (denied ? vectorSteps.length === 0 : vectorSteps.length > 0),
    );
    requireCheck(vectorSteps.every(({ status }) => status === 'completed'));
    requireCheck(generated.length === (denied || status === 'hit' ? 0 : 1));
    requireCheck(
      isDeepStrictEqual(generated, logged) &&
        isDeepStrictEqual(generated, reply.usage ? [reply.usage] : []),
    );
    const noSource = denied || (probe && item.group === 'revoked');
    const source = reply.sources[0];
    if (noSource) requireCheck(!source && !reply.citationSegments?.length);
    else
      requireCheck(
        source?.metadata?.sourceVersionId &&
          source.excerpt.endsWith(reply.answer) &&
          reply.citationSegments?.[0]?.sourceIds[0] === source.id &&
          source.href,
      );
    totals.generations += generated.length;
    totals.usageRecords += logged.length;
    totals.estimatedTokens += generated[0]?.totalTokens ?? 0;
    if (status === 'denied') totals.denied++;
    if (status === 'bypass') totals[probe ? 'bypass' : 'warmBypass']++;
    states.length = generated.length = logged.length = failures = 0;
    return { status, sourceId: source?.id, answer: reply.answer, steps: vectorSteps.splice(0) };
  };
}

async function synthetic(db: Database) {
  const embeddings = new LocalHashEmbeddingService();
  await publish(db, embeddings, books, 'managers', 'initial');
  await publish(db, embeddings, books, 'all_users', 'initial');
  const counts = { exact: counters(), spacing: counters(), folded: counters() };
  const rows: StudyRow[] = [];
  for (const [i, item] of examples.entries()) {
    const trials = methods.map((mode) => harness(db, mode, counts[mode]));
    async function phase(probe: boolean) {
      const results = [];
      for (const trial of trials) results.push(await trial(item, probe));
      for (const result of results)
        requireCheck(
          isDeepStrictEqual(result.steps, results[0]!.steps) &&
            result.sourceId === results[0]!.sourceId &&
            result.answer === results[0]!.answer,
        );
      return results;
    }
    const warm = await phase(false);
    requireCheck(warm.every((r) => r.status === (item.group === 'sensitive' ? 'bypass' : 'miss')));
    if (item.group === 'version') await publish(db, embeddings, books, 'all_users', 'updated');
    const probes = await phase(true);
    if (item.group === 'version')
      requireCheck(
        probes[0]!.sourceId !== warm[0]!.sourceId && probes[0]!.answer !== warm[0]!.answer,
      );
    if (item.expectedHit)
      requireCheck(
        probes[0]!.sourceId === warm[0]!.sourceId && probes[0]!.answer === warm[0]!.answer,
      );
    const expectedStop =
      item.group === 'denied'
        ? 'denied'
        : ['revoked', 'sensitive'].includes(item.group)
          ? 'bypass'
          : undefined;
    requireCheck(
      probes.every(({ status }) =>
        expectedStop ? status === expectedStop : status === 'hit' || status === 'miss',
      ),
    );
    const [exact, spacing, folded] = probes.map((p) => p.status);
    rows.push({
      id: 'm' + String(i + 1).padStart(2, '0'),
      group: item.group,
      expectedHit: item.expectedHit,
      vectorSteps: probes[0]!.steps.map((step) => step.cacheStatus),
      exact: exact!,
      spacing: spacing!,
      folded: folded!,
    });
  }

  function summarize(method: Method) {
    const paired = compareDecisions(
      rows
        .filter((row) => row.exact === 'hit' || row.exact === 'miss')
        .map((row) => ({
          id: row.id,
          expectedHit: row.expectedHit,
          baseline: row.exact,
          current: row[method],
        })),
    );
    return {
      ...paired.current,
      ...counts[method],
      improved: paired.improved,
      regressed: paired.regressed,
      change: paired.change,
    };
  }
  const exact = summarize('exact'),
    spacing = summarize('spacing'),
    folded = summarize('folded');
  const passed =
    [exact, spacing, folded].every(
      (m) =>
        m.decisions + m.denied + m.bypass === rows.length &&
        m.verifiedVectorSteps === Object.values(m.vector).reduce((total, n) => total + n, 0) &&
        m.generations === m.usageRecords &&
        m.generations === rows.length * 2 - m.denied - m.correctHits - m.falseHits,
    ) &&
    exact.falseHits === 0 &&
    rows
      .filter((r) => r.group === 'repeat' || r.group === 'scopeOrder')
      .every((r) => r.exact === 'hit') &&
    exact.missedMatches > 0 &&
    spacing.correctHits > exact.correctHits &&
    rows.some(
      (row) => row.group === 'literalSpacing' && row.spacing === 'hit' && row.folded === 'hit',
    ) &&
    rows.some((row) => row.group === 'caseSensitive' && row.folded === 'hit') &&
    rows.every(
      (row) =>
        !['permission', 'negation', 'owner', 'version', 'qualifier'].includes(row.group) ||
        methods.every((method) => row[method] === 'miss'),
    );
  return {
    mode: 'synthetic',
    usageBasis: 'local_estimate',
    pairs: rows.length,
    methods: { exact, spacing, folded },
    rows,
    passed,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (
      new Set(args).size !== args.length ||
      args.some((arg) => !['--stdin', '--check'].includes(arg))
    )
      throw new Error();
    const report = args.includes('--stdin')
      ? await paired()
      : await withVectorFixture(synthetic, false);
    process.stdout.write(JSON.stringify(report) + '\n');
    if (args.includes('--check') && !report.passed) process.exitCode = 1;
  } catch {
    console.error(
      'Offline matching comparison failed. Check the paired data and optional --stdin or --check flags.',
    );
    process.exitCode = 2;
  }
}
