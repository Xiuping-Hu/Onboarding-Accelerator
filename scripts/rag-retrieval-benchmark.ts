import { pathToFileURL } from 'node:url';
import type { SourceProvenance } from '@onboarding/shared';
import { Prisma } from '@/generated/prisma/client';
import { localHashEmbeddingProfile as profile } from '@/server/embeddingProfile';
import { LocalHashEmbeddingService } from '@/server/embeddingService';
import { PgvectorKnowledgeBase } from '@/server/pgvectorKnowledgeBase';
import type { VectorRetrieval } from '@/server/pgvectorRetrievalCache';
import { publish, withVectorFixture, type Database, type Material } from './rag-evaluate-vector';

const warmupPairs = 3;
const measuredPairs = 24;
const question = 'virtual private network';
type Ranked = Pick<SourceProvenance, 'id' | 'score'>;

export function matchingRankings(left: Ranked[], right: Ranked[], expectedIds: string[]) {
  return (
    expectedIds.length > 0 &&
    left.length === expectedIds.length &&
    right.length === left.length &&
    new Set(left.map(({ id }) => id)).size === expectedIds.length &&
    left.every(
      ({ id, score }, i) =>
        expectedIds.includes(id) &&
        right[i]?.id === id &&
        score !== undefined &&
        Number.isFinite(score) &&
        score > 0 &&
        right[i]?.score === score,
    )
  );
}

export function latencyPercentiles(samples: number[]) {
  if (!samples.length || samples.some((ms) => !Number.isFinite(ms) || ms < 0)) {
    throw new Error('Invalid timing sample.');
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = (p: number) => Number(sorted[Math.ceil((p * sorted.length) / 100) - 1]!.toFixed(3));
  return { p50: rank(50), p95: rank(95) };
}

function emptyCalls() {
  return { embeddings: 0, rankings: 0, validations: 0 };
}

interface Sample extends VectorRetrieval {
  calls: ReturnType<typeof emptyCalls>;
  durationMs: number;
}

// Count the calls actually issued by the service, independently of its cache status.
// Each mode has one sequential caller and its own cache for the entire run.
function runner(db: Database, embeddings: LocalHashEmbeddingService, enabled: boolean) {
  let calls = emptyCalls();
  const observed = new Proxy(db, {
    get(target, key, receiver) {
      if (key !== '$queryRaw') return Reflect.get(target, key, receiver);
      return (query: Prisma.Sql) => {
        if (query.text.includes('<=>')) calls.rankings++;
        else if (/chunks\.id\s+in\s*\(/i.test(query.text) && query.text.includes('row_revision')) {
          calls.validations++;
        } else throw new Error('Unrecognized retrieval query.');
        return target.$queryRaw(query);
      };
    },
  });
  const kb = new PgvectorKnowledgeBase(
    observed,
    {
      embed(text) {
        calls.embeddings++;
        return embeddings.embed(text);
      },
    },
    5,
    ['all_users'],
    profile,
    enabled ? {} : { maxEntries: 0 },
  );
  return async (text: string): Promise<Sample> => {
    calls = emptyCalls();
    const start = performance.now();
    const result = await kb.retrieveWithStats(text);
    const durationMs = performance.now() - start;
    return { ...result, durationMs, calls };
  };
}

function expectedWork(sample: Sample, status: 'hit' | 'miss' | 'bypass') {
  const searches = status === 'hit' ? 0 : 1;
  return (
    sample.cacheStatus === status &&
    sample.calls.embeddings === searches &&
    sample.calls.rankings === searches &&
    sample.calls.validations === 1 - searches
  );
}

function summarize(samples: Sample[]) {
  const calls = emptyCalls();
  const byStatus = { hit: 0, miss: 0, coalesced: 0, bypass: 0 };
  for (const sample of samples) {
    byStatus[sample.cacheStatus]++;
    calls.embeddings += sample.calls.embeddings;
    calls.rankings += sample.calls.rankings;
    calls.validations += sample.calls.validations;
  }
  const lookups = byStatus.hit + byStatus.miss;
  return {
    requests: samples.length,
    byStatus,
    hitRate: lookups ? byStatus.hit / lookups : null,
    calls,
    durationMs: latencyPercentiles(samples.map((sample) => sample.durationMs)),
  };
}

async function benchmark(db: Database, materials: Material[]) {
  const embeddings = new LocalHashEmbeddingService();
  const distractors = Array.from(
    { length: 119 },
    (_, i): Material => ({
      id: 'synthetic' + i,
      title: 'Training guide ' + i,
      text: 'Project equipment is available from the onboarding office. Confirm the workstation number with your team.',
      audience: 'all_users',
    }),
  );
  await publish(db, embeddings, [...materials, ...distractors], 'all_users', 'initial');
  await db.$executeRaw(Prisma.sql`analyze knowledge_chunks`);
  await db.$executeRaw(Prisma.sql`analyze knowledge_sources`);
  const rows = await db.$queryRaw<Array<{ id: string; document: string }>>(Prisma.sql`
    select c.id, c.metadata->>'documentKey' as document
      from knowledge_chunks c
      join knowledge_sources s on s.id = c.source_id and s.current_version_id = c.source_version_id
     where s.enabled and s.access_scope = 'all_users'
       and c.metadata->>'accessScope' = 'all_users' and c.embedding_profile = ${profile}`);
  const index = new Map(rows.map(({ document, id }) => [document, id]));
  if (rows.length !== 128 || index.size !== 128) throw new Error('Unexpected corpus size.');
  const physicalId = (document: string) => {
    const id = index.get(document);
    if (!id) throw new Error('Required benchmark document missing.');
    return id;
  };

  const expected = [physicalId('network-setup')];
  const disabled = runner(db, embeddings, false);
  const warm = runner(db, embeddings, true);
  const disabledSamples: Sample[] = [];
  const warmSamples: Sample[] = [];
  const checks = { warmup: true, matchingPairs: 0, orderedProbe: false, calls: true };
  for (let i = -warmupPairs; i < measuredPairs; i++) {
    const { before, after } =
      i % 2 === 0
        ? { before: await disabled(question), after: await warm(question) }
        : { after: await warm(question), before: await disabled(question) };
    const same = matchingRankings(before.sources, after.sources, expected);
    const work =
      expectedWork(before, 'bypass') && expectedWork(after, i === -warmupPairs ? 'miss' : 'hit');
    if (i < 0) {
      checks.warmup &&= same && work;
      continue;
    }
    disabledSamples.push(before);
    warmSamples.push(after);
    if (same) checks.matchingPairs++;
    checks.calls &&= work;
  }

  // The timed question has one answer. Check nontrivial ordering separately.
  const probe = 'identity dashboard';
  const ids = ['sign-in', 'verification'].map(physicalId);
  const baseline = await disabled(probe);
  const cold = await warm(probe);
  const repeat = await warm(probe);
  checks.orderedProbe =
    matchingRankings(baseline.sources, cold.sources, ids) &&
    matchingRankings(baseline.sources, repeat.sources, ids) &&
    expectedWork(baseline, 'bypass') &&
    expectedWork(cold, 'miss') &&
    expectedWork(repeat, 'hit');
  return {
    passed:
      checks.warmup &&
      checks.matchingPairs === measuredPairs &&
      checks.orderedProbe &&
      checks.calls,
    passages: rows.length,
    warmupPairs,
    measuredPairs,
    checks,
    disabled: summarize(disabledSamples),
    warm: summarize(warmSamples),
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--check')) {
    console.error('Usage: rag-retrieval-benchmark.ts [--check]');
    process.exitCode = 2;
  } else {
    try {
      const report = await withVectorFixture(benchmark, false);
      process.stdout.write(JSON.stringify(report) + '\n');
      if (args.includes('--check') && !report.passed) process.exitCode = 1;
    } catch {
      console.error('Offline retrieval benchmark failed.');
      process.exitCode = 2;
    }
  }
}
