import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { SourceProvenance } from '@onboarding/shared';
import { localHashEmbeddingProfile } from '@/server/embeddingProfile';
import { LocalHashEmbeddingService } from '@/server/embeddingService';
import { RagService } from '@/server/modules/rag/rag.service';
import { PgvectorKnowledgeBase } from '@/server/pgvectorKnowledgeBase';
import { DisabledWebSearchProvider } from '@/server/webSearchProvider';
import {
  publish,
  visibleIndex,
  withVectorFixture,
  type Database,
  type Example,
  type Material,
} from './rag-evaluate-vector';

const grid = [0, 0.4, 0.5, 0.6, 0.75, 0.9, 0.99, 1];
const limit = 5;

interface Ranking {
  candidates: Map<string, number>;
  ranked: string[];
}

interface Observation {
  expected: string[];
  indexed: Set<string>;
  wide: Set<string>;
  zero: Map<string, number>;
  current: Ranking;
}

async function lookup(
  rag: RagService,
  question: string,
  scopes: string[],
  index: Map<string, string>,
): Promise<Ranking> {
  const result = await rag.retrieve(question, {
    webSearchEnabled: false,
    allowedAccessScopes: scopes,
  });
  const steps = result.agent?.steps;
  if (
    !steps?.some((step) => step.tool === 'vector_knowledge' && step.status === 'completed') ||
    steps.some((step) => step.status === 'failed')
  )
    throw new Error();

  function document(source: SourceProvenance) {
    const key = index.get(source.id);
    if (!key || key !== source.metadata?.documentKey) throw new Error();
    return key;
  }
  // The service keeps the pre-rerank union from all subqueries separately.
  const candidates = new Map<string, number>();
  for (const source of result.knowledgeBaseSources) {
    const key = document(source);
    const score = source.score;
    if (score === undefined || !Number.isFinite(score) || score <= 0) throw new Error();
    candidates.set(key, Math.max(score, candidates.get(key) ?? 0));
  }
  return { candidates, ranked: [...new Set(result.sources.map(document))] };
}

export function summarize(minScore: number, rows: Observation[]) {
  const missesAt5 = {
    missingIndex: 0,
    noMatch: 0,
    candidateLimit: 0,
    belowThreshold: 0,
    ranking: 0,
  };
  const counts = {
    minScore,
    cases: rows.length,
    withEvidence: 0,
    compound: 0,
    noEvidence: 0,
    noEvidenceEmpty: 0,
    candidates: 0,
    limitDrops: 0,
    thresholdDrops: 0,
    ranked: 0,
    hitAt1: 0,
    hitAt3: 0,
    hitAt5: 0,
    compoundAt3: 0,
    compoundAt5: 0,
    expectedDocuments: 0,
    foundAt5: 0,
    missesAt5,
  };
  for (const { expected, indexed, wide, zero, current } of rows) {
    const { candidates, ranked } = current;
    // Check actual retrieval against the score boundary. Never use this check
    // to construct the ranking or substitute a filtered baseline for a run.
    if (
      new Set(expected).size !== expected.length ||
      [...wide].some((key) => !indexed.has(key)) ||
      [...zero.keys()].some((key) => !wide.has(key)) ||
      !isDeepStrictEqual(candidates, new Map([...zero].filter(([, score]) => score >= minScore))) ||
      ranked.some((key) => !candidates.has(key))
    )
      throw new Error();

    counts.candidates += candidates.size;
    counts.limitDrops += wide.size - zero.size;
    counts.thresholdDrops += zero.size - candidates.size;
    counts.ranked += ranked.length;
    if (!expected.length) {
      counts.noEvidence++;
      if (!ranked.length) counts.noEvidenceEmpty++;
      continue;
    }

    counts.withEvidence++;
    counts.expectedDocuments += expected.length;
    const positions = expected.map((key) => ranked.indexOf(key));
    const inTop3 = (position: number) => position >= 0 && position < 3;
    const inTop5 = (position: number) => position >= 0 && position < 5;
    if (positions.includes(0)) counts.hitAt1++;
    if (positions.some(inTop3)) counts.hitAt3++;
    if (positions.some(inTop5)) counts.hitAt5++;
    if (expected.length > 1) {
      counts.compound++;
      if (positions.every(inTop3)) counts.compoundAt3++;
      if (positions.every(inTop5)) counts.compoundAt5++;
    }

    // SQL limits candidates before applying minScore. Attribute each missed
    // expected document once, at the earliest stage where it disappeared.
    for (const key of expected) {
      if (!indexed.has(key)) missesAt5.missingIndex++;
      else if (!wide.has(key)) missesAt5.noMatch++;
      else if (!zero.has(key)) missesAt5.candidateLimit++;
      else if (!candidates.has(key)) missesAt5.belowThreshold++;
      else if (!ranked.slice(0, 5).includes(key)) missesAt5.ranking++;
      else counts.foundAt5++;
    }
  }
  return counts;
}

async function study(db: Database, documents: Material[], examples: Example[]) {
  const embeddings = new LocalHashEmbeddingService();
  function service(minScore?: number, candidateLimit?: number) {
    const vectors = new PgvectorKnowledgeBase(
      db,
      embeddings,
      candidateLimit,
      ['all_users'],
      localHashEmbeddingProfile,
      minScore === undefined ? undefined : { minScore },
    );
    return new RagService(new DisabledWebSearchProvider(), [], vectors, false);
  }
  // Exercise the constructor defaults independently of explicit limit 5 / score 0.
  const baseline = service();
  const trials = grid.map((minScore) => ({
    minScore,
    rag: service(minScore, limit),
    rows: [] as Observation[],
  }));
  let defaultMatchesZero = 0;
  await publish(db, embeddings, documents, 'managers', 'initial');
  let edition: Example['metadata']['edition'] | undefined;
  for (const { input, metadata } of examples) {
    if (edition !== metadata.edition) {
      edition = metadata.edition;
      await publish(db, embeddings, documents, 'all_users', edition);
    }
    const scopes = metadata.audience === 'managers' ? ['all_users', 'managers'] : ['all_users'];
    const index = await visibleIndex(db, scopes);
    const run = (rag: RagService) => lookup(rag, input.question, scopes, index);
    const actualDefault = await run(baseline);
    const wide = await run(service(0, index.size));
    const results: Ranking[] = [];
    for (const { rag } of trials) results.push(await run(rag));
    const zero = results[0]!;
    if (isDeepStrictEqual(actualDefault, zero)) defaultMatchesZero++;

    // Only now join the authorized results to the labels for scoring.
    const observation = {
      expected: metadata.expectedIds,
      indexed: new Set(index.values()),
      wide: new Set(wide.candidates.keys()),
      zero: zero.candidates,
    };
    trials.forEach(({ rows }, i) => rows.push({ ...observation, current: results[i]! }));
  }
  return {
    defaultMatchesZero,
    thresholds: trials.map(({ minScore, rows }) => summarize(minScore, rows)),
  };
}

export function passesCheck({ defaultMatchesZero, thresholds }: Awaited<ReturnType<typeof study>>) {
  if (
    defaultMatchesZero !== 14 ||
    !isDeepStrictEqual(
      thresholds.map((sample) => sample.minScore),
      grid,
    ) ||
    !thresholds.every(
      (sample) =>
        sample.cases === 14 &&
        sample.withEvidence === 12 &&
        sample.expectedDocuments === 14 &&
        sample.compound === 2 &&
        sample.noEvidence === 2 &&
        sample.missesAt5.missingIndex === 0 &&
        sample.foundAt5 + Object.values(sample.missesAt5).reduce((total, n) => total + n, 0) === 14,
    )
  )
    return false;

  const first = thresholds[0]!;
  const last = thresholds.at(-1)!;
  return (
    first.noEvidenceEmpty === 2 &&
    first.thresholdDrops === 0 &&
    first.hitAt1 === 12 &&
    first.hitAt3 === 12 &&
    first.hitAt5 === 12 &&
    first.compoundAt3 === 2 &&
    first.compoundAt5 === 2 &&
    first.foundAt5 === 14 &&
    last.noEvidenceEmpty === 2 &&
    last.hitAt1 === 0 &&
    last.hitAt3 === 0 &&
    last.hitAt5 === 0 &&
    last.compoundAt3 === 0 &&
    last.compoundAt5 === 0 &&
    last.thresholdDrops === first.candidates &&
    last.candidates === 0 &&
    last.ranked === 0 &&
    last.missesAt5.belowThreshold === 14
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== '--check')) throw new Error();
    const report = await withVectorFixture(study, false);
    process.stdout.write(JSON.stringify(report) + '\n');
    if (args.includes('--check') && !passesCheck(report)) process.exitCode = 1;
  } catch {
    console.error('Offline threshold study failed. Only --check is supported.');
    process.exitCode = 2;
  }
}
