import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import type { SourceProvenance } from '@onboarding/shared';
import type { Prisma } from '@/generated/prisma/client';
import { localHashEmbeddingProfile as profile } from '@/server/embeddingProfile';
import { LocalHashEmbeddingService } from '@/server/embeddingService';
import { PgvectorKnowledgeBase } from '@/server/pgvectorKnowledgeBase';
import { rankChunks, type TextChunk } from '@/server/ragAdapters/textRetrieval';
import { buildRetrievalQueries, retrievalConcepts, splitRequests } from '@/server/retrievalQuery';
import { mergeAndRerankSources } from '@/server/sourceMerger';
import { publish, visibleIndex, withVectorFixture, type Database } from './rag-evaluate-vector';
import { diagnosePassage, fallback, passageFixture, scorePassages } from './rag-passage-study';
import { summarize } from './rag-threshold-study';
import { localManuals, manuals, questions } from './rag-passage-holdout-fixture';

const modes = ['onMissingPart', 'always', 'focused'] as const;
type Mode = (typeof modes)[number];
type Sources = SourceProvenance[];
const scopes = ['all_users'];
const cap = 5;
const floor = 0.99;
const ids = (sources: Sources) => sources.map((source) => source.id);
const position = (ranked: string[], id: string) => ranked.indexOf(id) + 1 || null;
const hit = (rank: number | null) => rank !== null && rank <= cap;

function check(value: unknown): asserts value {
  if (!value) throw new Error('Inconsistent local replay');
}

// Only the real request and the bodies of local top-five results are available.
// One instruction must cover a part. A union of words from unrelated passages
// and the title alone are insufficient. Work stays within the original plan.
export function focusedQueries(question: string, bodies: string[]) {
  const parts = splitRequests(question);
  const planned = buildRetrievalQueries(question);
  if (!parts.length || parts.length > 2) return planned;
  const concepts = bodies.map((body) => new Set(retrievalConcepts(body)));
  const gaps = parts.filter((part) => {
    const terms = retrievalConcepts(part);
    return !terms.length || !concepts.some((body) => terms.every((term) => body.has(term)));
  });
  if (!gaps.length) return [];
  if (parts.length === 1) return planned.slice(0, 1);
  return planned
    .slice(1)
    .filter((query) => gaps.some((part) => part.toLowerCase() === query.toLowerCase()));
}

function select(mode: Mode, question: string, local: Sources, bodies: string[]) {
  if (mode === 'focused') return focusedQueries(question, bodies);
  return fallback(mode, question, local) ? buildRetrievalQueries(question) : [];
}

function searcher(
  db: Database,
  calls: { embeddings: number; rankings: number; revalidations?: number },
  limit = cap,
  minScore = 0,
) {
  const local = new LocalHashEmbeddingService();
  const observed = new Proxy(db, {
    get(target, key, receiver) {
      if (key !== '$queryRaw') return Reflect.get(target, key, receiver);
      return (query: Prisma.Sql) => {
        if (query.text.includes('<=>')) calls.rankings++;
        else {
          check(calls.revalidations !== undefined && query.text.includes('where chunks.id in'));
          calls.revalidations++;
        }
        return target.$queryRaw(query);
      };
    },
  });
  return new PgvectorKnowledgeBase(
    observed,
    {
      embed(text) {
        calls.embeddings++;
        return local.embed(text);
      },
    },
    limit,
    scopes,
    profile,
    { maxEntries: calls.revalidations === undefined ? 0 : 128, ttlMs: 60_000, minScore },
  );
}

function localCandidates(query: string, local: TextChunk[], limit = cap) {
  return rankChunks(query, local, limit).map((source) => ({
    ...source,
    id: String(source.metadata?.sourceVersionId) + ':' + String(source.metadata?.logicalChunkId),
  }));
}

async function corpus(db: Database, localBooks = localManuals) {
  const index = await visibleIndex(db, scopes);
  const all = await visibleIndex(db, [...scopes, 'managers']);
  check(
    all.size === index.size + 1 &&
      ![...index.values()].includes('restricted') &&
      [...all.values()].includes('restricted'),
  );
  const rows = await db.knowledgeChunk.findMany({
    where: { embeddingProfile: profile, id: { in: [...index.keys()] } },
    select: { id: true, title: true, metadata: true, sourceId: true, excerpt: true, uri: true },
  });
  const local: TextChunk[] = [];
  const bodies = new Map<string, string>();
  const titles = new Map<string, string>();
  for (const row of rows) {
    const metadata = row.metadata as SourceProvenance['metadata'];
    check(
      row.sourceId &&
        row.uri &&
        metadata &&
        metadata.documentKey === index.get(row.id) &&
        row.id === String(metadata.sourceVersionId) + ':' + String(metadata.logicalChunkId),
    );
    titles.set(row.id, row.title);
    bodies.set(
      row.id,
      row.excerpt
        .split(/\r?\n\r?\n/)
        .at(-1)!
        .trim(),
    );
    if (localBooks.has(String(metadata.documentKey)))
      local.push({
        sourceId: row.sourceId,
        title: row.title,
        metadata,
        text: row.excerpt,
        uri: row.uri,
        sourceType: 'knowledge_base',
      });
  }
  local.sort(
    (a, b) =>
      String(a.metadata?.documentKey).localeCompare(String(b.metadata?.documentKey)) ||
      Number(a.metadata?.chunkIndex) - Number(b.metadata?.chunkIndex),
  );
  check(bodies.size === index.size);
  return { index, local, bodies, titles };
}

function bind(bodies: Map<string, string>, anchor: string) {
  const matches = [...bodies].filter(([, text]) => text.includes(anchor));
  check(matches.length === 1);
  return matches[0]![0];
}

function scores(sources: Sources) {
  const result = new Map<string, number>();
  for (const { id, score } of sources) {
    check(score && Number.isFinite(score) && score > 0);
    result.set(id, Math.max(result.get(id) ?? 0, score));
  }
  return result;
}

const rank = (question: string, sources: Sources, limit = cap) =>
  ids(mergeAndRerankSources(sources, [], limit, question));

// Re-run the same probe against a single changed setting. No offline score
// filtering or slicing substitutes for a changed vector search.
async function controls(db: Database, calls: { embeddings: number; rankings: number }) {
  const prompt = (key: string) => questions.find(([id]) => id === key)!;
  const publishScope = (edition: 'initial' | 'updated') =>
    publish(db, new LocalHashEmbeddingService(), manuals, 'all_users', edition);
  await publish(db, new LocalHashEmbeddingService(), manuals, 'managers', 'initial');
  await publishScope('initial');
  const earlier = await corpus(db);
  const probe = async (question: string, limit = cap, minScore = 0) => {
    const vector = searcher(db, calls, limit, minScore);
    const rows: Sources = [];
    for (const query of buildRetrievalQueries(question))
      rows.push(...(await vector.retrieve(query)));
    return rows;
  };
  const [, parcel, parcelAnchor] = prompt('h12');
  const initial = await probe(parcel);
  const initialWide = await probe(parcel, earlier.index.size);
  await publishScope('updated');
  const current = await corpus(db);
  const { index, bodies } = current;
  const target = bind(bodies, parcelAnchor!);
  // Publishing changes physical IDs across the whole edition. Require the
  // document itself to have been absent, independently of the version prefix.
  check(
    ![...earlier.index.values()].includes(index.get(target)!) &&
      earlier.index.size + 1 === index.size &&
      ![...earlier.bodies.values()].some((text) => text.includes(parcelAnchor!)),
  );
  const compare = (
    question: string,
    id: string,
    sourceIndex: Map<string, string>,
    narrow: Sources,
    wide: Sources,
  ) => {
    check(
      [...narrow, ...wide].every(
        (s) => sourceIndex.get(s.id) === s.metadata?.documentKey && sourceIndex.has(s.id),
      ),
    );
    return diagnosePassage(question, id, sourceIndex, narrow, new Set(ids(wide)), new Set());
  };
  const publication = {
    question: 'h12',
    before: compare(parcel, target, earlier.index, initial, initialWide),
    after: compare(parcel, target, index, await probe(parcel), await probe(parcel, index.size)),
  };

  const [, permit, permitAnchor] = prompt('h13');
  const permitId = bind(bodies, permitAnchor!);
  const narrow = await probe(permit);
  const wide = await probe(permit, index.size);
  const depth = {
    question: 'h13',
    limit: cap,
    expandedLimit: index.size,
    narrow: compare(permit, permitId, index, narrow, wide),
    wide: compare(permit, permitId, index, wide, wide),
    foundAtFiveAfterExpansion: rank(permit, wide).includes(permitId),
    foundWithWiderWindow: rank(permit, wide, cap + 1).includes(permitId),
  };

  const [, instrument, instrumentAnchor] = prompt('h11');
  const instrumentId = bind(bodies, instrumentAnchor!);
  const zero = await probe(instrument),
    expanded = await probe(instrument, index.size);
  const raised = await probe(instrument, cap, floor);
  const expected = [instrumentId];
  const observed = summarize(floor, [
    {
      expected,
      indexed: new Set(index.keys()),
      wide: new Set(ids(expanded)),
      zero: scores(zero),
      current: { candidates: scores(raised), ranked: rank(instrument, raised) },
    },
  ]);
  const score = {
    question: 'h11',
    floor,
    targetScore: scores(zero).get(instrumentId) ?? null,
    zero: compare(instrument, instrumentId, index, zero, expanded),
    raised: {
      rank: position(rank(instrument, raised), instrumentId),
      missAt5: Object.entries(observed.missesAt5).find(([, count]) => count)?.[0] ?? null,
    },
  };
  return { current, comparisons: { publication, depth, score } };
}

type Attempt = { expected: string[]; ranked: string[] };
function tracker(db: Database) {
  const calls = { localQueries: 0, vectorQuestions: 0, embeddings: 0, rankings: 0 };
  const cache = {
    embeddings: 0,
    rankings: 0,
    revalidations: 0,
    hit: 0,
    miss: 0,
    bypass: 0,
    coalesced: 0,
    verified: 0,
  };
  return {
    calls,
    vector: searcher(db, calls),
    cache,
    cached: searcher(db, cache),
    attempts: [] as Attempt[],
  };
}

async function comparePolicies(
  db: Database,
  { index, bodies, titles, local }: Awaited<ReturnType<typeof corpus>>,
  cases: typeof questions,
  diagnosticCalls: { embeddings: number; rankings: number },
) {
  const trackers = { always: tracker(db), onMissingPart: tracker(db), focused: tracker(db) };
  const wide = searcher(db, diagnosticCalls, index.size);
  const rows = [];
  for (const [name, question, ...anchors] of cases) {
    const plan = buildRetrievalQueries(question);
    const expanded = new Map<string, Sources>();
    for (const query of plan) expanded.set(query, await wide.retrieve(query));
    const firstFive = new Set([...expanded.values()].flatMap((s) => ids(s.slice(0, cap))));
    const wideLocal = plan.flatMap((query) => localCandidates(query, local, local.length));
    for (const policy of modes) {
      const { calls, vector, attempts, cache, cached } = trackers[policy];
      const lexical = plan.flatMap((query) => localCandidates(query, local));
      calls.localQueries += plan.length;
      const top = mergeAndRerankSources(lexical, [], cap, question);
      const selected = select(
        policy,
        question,
        top,
        top.map((item) => bodies.get(item.id)!),
      );
      const pool: Sources = [];
      const available = new Set(ids(wideLocal));
      if (selected.length) calls.vectorQuestions++;
      for (const query of selected) {
        const retrieved = await vector.retrieve(query);
        const measured = await cached.retrieveWithStats(query);
        check(isDeepStrictEqual(measured.sources, retrieved));
        cache[measured.cacheStatus]++;
        cache.verified++;
        const wider = expanded.get(query);
        check(wider && isDeepStrictEqual(retrieved, wider.slice(0, cap)));
        for (const source of wider) available.add(source.id);
        pool.push(...retrieved);
      }
      pool.push(...lexical);
      check(
        [...pool, ...wideLocal, ...[...expanded.values()].flat()].every(
          (source) => index.has(source.id) && index.get(source.id) === source.metadata?.documentKey,
        ),
      );
      const ranked = rank(question, pool);
      const expected = anchors.map((anchor) => bind(bodies, anchor));
      attempts.push({ expected, ranked });
      for (const [part, target] of expected.entries()) {
        const details = diagnosePassage(question, target, index, pool, available, firstFive);
        check((hit(details.rank) ? details.rank : null) === position(ranked, target));
        rows.push({
          question: name,
          part: part + 1,
          policy,
          vectorQueries: selected.length,
          localRank: position(ids(top), target),
          sameTitleRank:
            ranked.findIndex((id) => id !== target && titles.get(id) === titles.get(target)) + 1 ||
            null,
          otherPartIn5: expected.some((id) => id !== target && ranked.includes(id)),
          ...details,
        });
      }
    }
  }
  const result = (mode: Mode) => ({
    ...scorePassages(index, trackers[mode].attempts),
    calls: trackers[mode].calls,
  });
  const policies = {
    onMissingPart: result('onMissingPart'),
    always: result('always'),
    focused: result('focused'),
  };
  function difference(mode: Mode) {
    const atCutoff = (size: number) => {
      let gained = 0,
        lost = 0;
      for (const [i, { expected, ranked }] of trackers.focused.attempts.entries()) {
        const previous = trackers[mode].attempts[i]!.ranked.slice(0, size);
        const current = ranked.slice(0, size);
        for (const target of expected) {
          if (!previous.includes(target) && current.includes(target)) gained++;
          if (previous.includes(target) && !current.includes(target)) lost++;
        }
      }
      return { gained, lost };
    };
    return {
      ...atCutoff(5),
      at1: atCutoff(1),
      at3: atCutoff(3),
      extraQuestions: policies.focused.calls.vectorQuestions - policies[mode].calls.vectorQuestions,
      extraRankings: policies.focused.calls.rankings - policies[mode].calls.rankings,
    };
  }
  return {
    passages: index.size,
    localPassages: local.length,
    policies,
    cacheReplay: {
      onMissingPart: trackers.onMissingPart.cache,
      always: trackers.always.cache,
      focused: trackers.focused.cache,
    },
    vsAlways: difference('always'),
    vsMissingPart: difference('onMissingPart'),
    diagnosticCalls,
    rows,
  };
}

async function originalStudy(db: Database) {
  const original = passageFixture();
  const embeddings = new LocalHashEmbeddingService();
  await publish(db, embeddings, original.books, 'all_users', 'initial');
  await publish(db, embeddings, original.books, 'managers', 'initial');
  const cases = original.cases.map((row, i): (typeof questions)[number] => [
    'q' + String(i + 1).padStart(2, '0'),
    ...row,
  ]);
  return comparePolicies(db, await corpus(db, original.localBooks), cases, {
    embeddings: 0,
    rankings: 0,
  });
}

async function holdout(db: Database) {
  const calls = { embeddings: 0, rankings: 0 };
  const { current, comparisons } = await controls(db, calls);
  return { ...(await comparePolicies(db, current, questions, calls)), controls: comparisons };
}

async function study() {
  // Sequential, independent databases keep the fixed publications and timing
  // counters isolated while respecting the two-connection fixture limit.
  const trial = await withVectorFixture(holdout, false);
  const original = await withVectorFixture(originalStudy, false);
  const { vsAlways, vsMissingPart, rows, controls: comparisons } = trial;
  const { publication, depth, score } = comparisons;
  const passed =
    original.vsAlways.lost === 0 &&
    original.vsMissingPart.lost === 0 &&
    original.vsMissingPart.extraRankings <= 0 &&
    original.policies.always.calls.rankings === 36 &&
    original.policies.onMissingPart.calls.rankings === 21 &&
    modes.every((mode) => {
      const before = original.policies[mode];
      const after = trial.policies[mode];
      return (
        before.cases === 16 &&
        before.references === 18 &&
        before.at5.found === 18 &&
        before.at5.compoundComplete === 4 &&
        after.cases === 20 &&
        after.references === 25 &&
        after.compound === 7
      );
    }) &&
    trial.policies.focused.at5.found >= 23 &&
    trial.policies.focused.at3.found >= 22 &&
    trial.policies.focused.at5.compoundComplete === 7 &&
    vsAlways.lost === 0 &&
    vsMissingPart.lost === 0 &&
    vsMissingPart.gained > 0 &&
    vsMissingPart.extraRankings <= 0 &&
    vsAlways.extraRankings < 0 &&
    [trial, original].every(({ policies, cacheReplay }) =>
      modes.every(
        (mode) =>
          policies[mode].noEvidenceEmpty === 2 &&
          cacheReplay[mode].verified === policies[mode].calls.rankings &&
          cacheReplay[mode].rankings + cacheReplay[mode].revalidations ===
            cacheReplay[mode].verified &&
          policies[mode].calls.embeddings === policies[mode].calls.rankings,
      ),
    ) &&
    publication.before.missAt5 === 'missingIndex' &&
    publication.after.missAt5 === null &&
    depth.narrow.missAt5 === 'candidateLimit' &&
    depth.narrow.copies === 0 &&
    depth.wide.missAt5 === 'ranking' &&
    depth.wide.copies > 0 &&
    depth.wide.rank === cap + 1 &&
    !depth.foundAtFiveAfterExpansion &&
    depth.foundWithWiderWindow &&
    score.zero.missAt5 === null &&
    score.raised.missAt5 === 'belowThreshold' &&
    rows.some((row) => row.missAt5 === 'vectorSkipped' && row.otherPartIn5) &&
    rows.some((row) => row.missAt5 === 'noMatch');
  return {
    mode: 'synthetic-holdout',
    ...trial,
    original,
    passed,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (args.length && !(args.length === 1 && args[0] === '--check')) throw new Error();
    const report = await study();
    process.stdout.write(JSON.stringify(report) + '\n');
    if (args.includes('--check') && !report.passed) process.exitCode = 1;
  } catch {
    console.error('Offline holdout failed. Only --check is supported.');
    process.exitCode = 2;
  }
}
