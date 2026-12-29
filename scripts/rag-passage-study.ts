import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { SourceProvenance } from '@onboarding/shared';
import type { Prisma } from '@/generated/prisma/client';
import { localHashEmbeddingProfile as profile } from '@/server/embeddingProfile';
import { LocalHashEmbeddingService } from '@/server/embeddingService';
import { PgvectorKnowledgeBase } from '@/server/pgvectorKnowledgeBase';
import { rankChunks, type TextChunk } from '@/server/ragAdapters/textRetrieval';
import { buildRetrievalQueries, splitRequests } from '@/server/retrievalQuery';
import { mergeAndRerankSources } from '@/server/sourceMerger';
import {
  publish,
  visibleIndex,
  withVectorFixture,
  type Database,
  type Material,
} from './rag-evaluate-vector';
import { summarize } from './rag-threshold-study';

// Both retrievers use the same physical IDs. Only the first two manuals are
// in the local index. Labels never participate in retrieval.
const localBooks = new Set(['arrival', 'remote']);
const books: Material[] = [
  {
    id: 'arrival',
    title: 'Office handbook',
    audience: 'all_users',
    text: [
      '# Lost badge\nReport a lost badge at reception.',
      '# Lost badge\nBlock a lost badge using the security console.',
      '# Lost badge\nRecover a lost badge from the returns box.',
      '# Lost badge\nTo reissue a lost badge, visit the blue counter.',
      '# Pickup\nCollect a new badge at the kiosk.',
      '# Locker\nCollect the locker key from facilities.',
      '# Departure\nReturn your locker key to security.',
    ].join('\n\n'),
  },
  {
    id: 'remote',
    title: 'Working remotely',
    audience: 'all_users',
    text: '# Connection\nStart the VPN client to connect from home.\n\n# Shutdown\nDisconnect the VPN before leaving.',
  },
  {
    id: 'expenses',
    title: 'Travel handbook',
    audience: 'all_users',
    text: '# Mileage\nAttach a receipt to every mileage claim.\n\n# Taxi\nUpload a taxi invoice through travel.\n\n# Meals\nFile a meal receipt in expenses.',
  },
  {
    id: 'devices',
    title: 'Equipment handbook',
    audience: 'all_users',
    text: '# Laptop\nCollect your laptop at the staging desk.\n\n# Monitor\nRequest a monitor from inventory.\n\n# Headset\nReturn a headset to the equipment room.',
  },
  {
    id: 'restricted',
    title: 'Benefits',
    audience: 'managers',
    text: '# Sabbatical\nObtain a sabbatical voucher at the planning desk.',
  },
];

// These independent body anchors bind a human-selected instruction to one
// visible physical passage, even when two sections have identical headings.
const cases: [string, ...string[]][] = [
  ['Where can I collect a new badge?', 'at the kiosk'],
  ['Where do I renew a lost badge?', 'the blue counter'],
  ['Where do I collect the locker key?', 'from facilities'],
  ['Where do I return my locker key?', 'to security'],
  ['How do I connect to the VPN?', 'from home'],
  ['How do I disconnect the virtual private network?', 'before leaving'],
  ['Where do I collect a laptop?', 'staging desk'],
  ['How do I submit a mileage claim?', 'every mileage claim'],
  ['Where do I request a monitor?', 'from inventory'],
  ['Where do I upload a taxi invoice?', 'through travel'],
  [
    'Where can I collect a new badge and how do I report a lost badge?',
    'at the kiosk',
    'at reception',
  ],
  [
    'How do I connect to the VPN and how do I submit a mileage claim?',
    'from home',
    'every mileage claim',
  ],
  [
    'Where do I get the locker key and where do I request a monitor?',
    'from facilities',
    'from inventory',
  ],
  [
    'Where do I collect a laptop and where do I upload a taxi invoice?',
    'staging desk',
    'through travel',
  ],
  ['Where can I park my bicycle?'],
  ['How do I obtain a sabbatical voucher?'],
];

// Secondary offline checks receive a copy and cannot change the original study.
export function passageFixture() {
  return structuredClone({ books, localBooks, cases });
}

interface Observation {
  expected: string[];
  ranked: string[];
}

export function scorePassages(index: Map<string, string>, rows: Observation[]) {
  const window = () => ({ hit: 0, found: 0, compoundComplete: 0, wrongSectionOnly: 0 });
  const report = {
    cases: rows.length,
    references: 0,
    compound: 0,
    noEvidence: 0,
    noEvidenceEmpty: 0,
    at1: window(),
    at3: window(),
    at5: window(),
  };
  for (const { expected, ranked } of rows) {
    for (const ids of [expected, ranked]) {
      if (new Set(ids).size !== ids.length || ids.some((id) => !index.has(id)))
        throw new Error('Invalid passage IDs');
    }
    if (!expected.length) {
      report.noEvidence++;
      if (!ranked.length) report.noEvidenceEmpty++;
      continue;
    }
    report.references += expected.length;
    if (expected.length > 1) report.compound++;
    const expectedDocuments = new Set(expected.map((id) => index.get(id)));
    for (const size of [1, 3, 5] as const) {
      const top = ranked.slice(0, size);
      const found = expected.filter((id) => top.includes(id)).length;
      const counts = report[`at${size}`];
      counts.found += found;
      if (found) counts.hit++;
      else if (top.some((id) => expectedDocuments.has(index.get(id)))) counts.wrongSectionOnly++;
      if (expected.length > 1 && found === expected.length) counts.compoundComplete++;
    }
  }
  return report;
}

const modes = ['localOnly', 'onEmpty', 'onMissingPart', 'always'] as const;
type Policy = (typeof modes)[number];

export function fallback(policy: Policy, question: string, local: SourceProvenance[]) {
  if (policy === 'localOnly') return false;
  if (policy === 'always' || !local.length) return true;
  const parts = splitRequests(question);
  return (
    policy === 'onMissingPart' &&
    parts.length > 1 &&
    parts.some((part) => !mergeAndRerankSources(local, [], 5, part).length)
  );
}

function vectorSearch(db: Database, calls: { embeddings: number; rankings: number }, limit = 5) {
  const embeddings = new LocalHashEmbeddingService();
  const observed = new Proxy(db, {
    get(target, key, receiver) {
      if (key !== '$queryRaw') return Reflect.get(target, key, receiver);
      return (query: Prisma.Sql) => {
        if (!query.text.includes('<=>')) throw new Error('Unexpected retrieval query');
        calls.rankings++;
        return target.$queryRaw(query);
      };
    },
  });
  return new PgvectorKnowledgeBase(
    observed,
    {
      embed(input) {
        calls.embeddings++;
        return embeddings.embed(input);
      },
    },
    limit,
    ['all_users'],
    profile,
    { maxEntries: 0 },
  );
}

interface Attempt extends Observation {
  policy: Policy;
  caseIndex: number;
  lexical: SourceProvenance[];
  vectorRuns: SourceProvenance[][];
}

function rankLocal(query: string, local: TextChunk[], limit = 5) {
  return rankChunks(query, local, limit).map((source) => ({
    ...source,
    id: `${source.metadata?.sourceVersionId}:${source.metadata?.logicalChunkId}`,
  }));
}

// Run the existing threshold classifier on one physical ID. Keep every
// candidate occurrence for the merger, including repeated subquery results.
export function diagnosePassage(
  question: string,
  target: string,
  index: Map<string, string>,
  candidates: SourceProvenance[],
  wide: Set<string>,
  skippedVector: Set<string>,
) {
  const scores = new Map<string, number>();
  for (const { id, score } of candidates) {
    if (!score || !Number.isFinite(score) || score < 0) throw new Error('Invalid candidate score');
    scores.set(id, Math.max(scores.get(id) ?? 0, score));
  }
  const ranked = mergeAndRerankSources(
    candidates,
    [],
    Math.max(5, candidates.length),
    question,
  ).map(({ id }) => id);
  const { missesAt5 } = summarize(0, [
    {
      expected: [target],
      indexed: new Set(index.keys()),
      wide,
      zero: scores,
      current: { candidates: scores, ranked },
    },
  ]);
  const rank = ranked.indexOf(target) + 1 || null;
  const siblingRank =
    ranked.findIndex((id) => id !== target && index.get(id) === index.get(target)) + 1 || null;
  const copies = candidates.filter((source) => source.id === target);
  const cause = Object.entries(missesAt5).find(([, count]) => count)?.[0] ?? null;
  const missAt5 = cause === 'noMatch' && skippedVector.has(target) ? 'vectorSkipped' : cause;
  let detail: string | null = null;
  if (missAt5 === 'ranking') {
    // With the cutoff removed, an otherwise eligible ID can disappear only
    // through passage deduplication. An isolated rejection is lexical filtering.
    if (rank) detail = 'outsideWindow';
    else
      detail = mergeAndRerankSources(copies, [], 5, question).length
        ? 'duplicatePassage'
        : 'filtered';
  }
  return { rank, siblingRank, copies: copies.length, missAt5, detail };
}

async function compare(
  policy: Policy,
  db: Database,
  index: Map<string, string>,
  passages: TextChunk[],
  attempts?: Attempt[],
) {
  const calls = { localQueries: 0, vectorQuestions: 0, embeddings: 0, rankings: 0 };
  const vector = vectorSearch(db, calls);
  const local = passages.filter((chunk) => localBooks.has(String(chunk.metadata?.documentKey)));
  const rows: Observation[] = [];
  for (const [caseIndex, [question, ...anchors]] of cases.entries()) {
    const queries = buildRetrievalQueries(question);
    const lexical = queries.flatMap((query) => {
      calls.localQueries++;
      return rankLocal(query, local);
    });
    const candidates = mergeAndRerankSources(lexical, [], 5, question);
    const vectorRuns: SourceProvenance[][] = [];
    if (fallback(policy, question, candidates)) {
      calls.vectorQuestions++;
      for (const query of queries) vectorRuns.push(await vector.retrieve(query));
    }
    const vectors = vectorRuns.flat();
    for (const source of [...lexical, ...vectors]) {
      if (!index.has(source.id) || index.get(source.id) !== source.metadata?.documentKey)
        throw new Error('Unbound candidate');
    }
    const ranked = mergeAndRerankSources([...vectors, ...lexical], [], 5, question).map(
      (source) => source.id,
    );
    const expected = anchors.map((anchor) => {
      const matches = passages.filter((p) => p.text.includes(anchor));
      if (matches.length !== 1) throw new Error('Ambiguous reference');
      return `${matches[0]!.metadata?.sourceVersionId}:${matches[0]!.metadata?.logicalChunkId}`;
    });
    rows.push({ expected, ranked });
    attempts?.push({ policy, caseIndex, lexical, vectorRuns, expected, ranked });
  }
  return { ...scorePassages(index, rows), calls };
}

async function inspect(
  db: Database,
  index: Map<string, string>,
  passages: TextChunk[],
  attempts: Attempt[],
) {
  const calls = { embeddings: 0, rankings: 0 };
  const repeat = vectorSearch(db, calls);
  const expanded = vectorSearch(db, calls, index.size);
  const local = passages.filter((p) => localBooks.has(String(p.metadata?.documentKey)));
  const alias = new Map(
    passages.map(({ metadata }, i) => [
      `${metadata?.sourceVersionId}:${metadata?.logicalChunkId}`,
      'p' + String(i + 1).padStart(2, '0'),
    ]),
  );
  const rows = [];
  let stableQueries = 0;
  let sameDocumentTies = 0;
  let repeatedPassages = 0;
  for (const [caseIndex, [question]] of cases.entries()) {
    const group = attempts.filter((item) => item.caseIndex === caseIndex);
    const baseline = group.find((item) => item.policy === 'always')!;
    const vectorIds = new Set<string>();
    const wideLocal = new Set<string>();
    const wideBoth = new Set<string>();
    for (const [i, query] of buildRetrievalQueries(question).entries()) {
      const original = baseline.vectorRuns[i]!;
      const narrow = await repeat.retrieve(query);
      const all = await expanded.retrieve(query);
      if (
        !isDeepStrictEqual(original, narrow) ||
        !isDeepStrictEqual(original, all.slice(0, 5)) ||
        group.some(
          (item) => item.vectorRuns.length && !isDeepStrictEqual(item.vectorRuns[i], original),
        )
      )
        throw new Error('Unstable vector retrieval');
      stableQueries++;
      if (
        original.some((a, j) =>
          original
            .slice(j + 1)
            .some(
              (b) => a.id !== b.id && index.get(a.id) === index.get(b.id) && a.score === b.score,
            ),
        )
      )
        sameDocumentTies++;
      for (const source of original) vectorIds.add(source.id);
      for (const source of rankLocal(query, local, local.length)) wideLocal.add(source.id);
      for (const source of all) wideBoth.add(source.id);
    }
    repeatedPassages += baseline.vectorRuns.flat().length - vectorIds.size;
    for (const id of wideLocal) wideBoth.add(id);
    for (const item of group) {
      const usedVector = item.vectorRuns.length > 0;
      const candidates = [...item.vectorRuns.flat(), ...item.lexical];
      for (const id of item.expected) {
        const result = diagnosePassage(
          question,
          id,
          index,
          candidates,
          usedVector ? wideBoth : wideLocal,
          usedVector ? new Set() : vectorIds,
        );
        const position = item.ranked.indexOf(id) + 1 || null;
        if (!alias.has(id) || (result.rank && result.rank <= 5 ? result.rank : null) !== position)
          throw new Error('Diagnostic report disagrees with retrieval');
        rows.push({
          policy: item.policy,
          question: 'q' + String(caseIndex + 1).padStart(2, '0'),
          passage: alias.get(id)!,
          ...result,
        });
      }
    }
  }
  return { calls, stableQueries, sameDocumentTies, repeatedPassages, rows };
}

async function study(db: Database, diagnose = false) {
  const embeddings = new LocalHashEmbeddingService();
  await publish(db, embeddings, books, 'all_users', 'initial');
  await publish(db, embeddings, books, 'managers', 'initial');
  const index = await visibleIndex(db, ['all_users']);
  const full = await visibleIndex(db, ['all_users', 'managers']);
  if (
    full.size !== index.size + 1 ||
    ![...full.values()].includes('restricted') ||
    [...index.values()].includes('restricted')
  )
    throw new Error('Unexpected audience');
  const chunks = await db.knowledgeChunk.findMany({
    where: { embeddingProfile: profile, id: { in: [...index.keys()] } },
    orderBy: { id: 'asc' },
    select: { id: true, sourceId: true, title: true, excerpt: true, uri: true, metadata: true },
  });
  const passages = chunks.map((chunk): TextChunk => {
    const metadata = chunk.metadata as SourceProvenance['metadata'];
    if (
      !chunk.uri ||
      !chunk.sourceId ||
      metadata?.documentKey !== index.get(chunk.id) ||
      chunk.id !== `${metadata?.sourceVersionId}:${metadata?.logicalChunkId}`
    )
      throw new Error('Unexpected passage');
    return {
      sourceId: chunk.sourceId,
      title: chunk.title,
      text: chunk.excerpt,
      uri: chunk.uri,
      metadata,
      sourceType: 'knowledge_base',
    };
  });
  // Source order is the tie breaker for the lexical retriever.
  passages.sort(
    (a, b) =>
      String(a.metadata?.documentKey).localeCompare(String(b.metadata?.documentKey)) ||
      Number(a.metadata?.chunkIndex) - Number(b.metadata?.chunkIndex),
  );
  const policies = {} as Record<Policy, Awaited<ReturnType<typeof compare>>>;
  const attempts = diagnose ? ([] as Attempt[]) : undefined;
  for (const mode of modes) policies[mode] = await compare(mode, db, index, passages, attempts);
  return {
    documents: new Set(index.values()).size,
    passages: passages.length,
    localDocuments: localBooks.size,
    localPassages: passages.filter((p) => localBooks.has(String(p.metadata?.documentKey))).length,
    policies,
    ...(attempts ? { diagnostics: await inspect(db, index, passages, attempts) } : {}),
  };
}

export function passesCheck(report: Awaited<ReturnType<typeof study>>) {
  const { localOnly, onEmpty, onMissingPart, always } = report.policies;
  const diagnostics = report.diagnostics;
  if (
    diagnostics &&
    (diagnostics.stableQueries !== always.calls.rankings ||
      diagnostics.calls.rankings !== 2 * diagnostics.stableQueries ||
      diagnostics.calls.embeddings !== diagnostics.calls.rankings ||
      !diagnostics.sameDocumentTies ||
      !diagnostics.repeatedPassages ||
      modes.some((mode) => {
        const rows = diagnostics.rows.filter((row) => row.policy === mode);
        const policy = report.policies[mode];
        return (
          rows.length !== policy.references ||
          new Set(rows.map((row) => row.question + row.passage)).size !== rows.length ||
          ([1, 3, 5] as const).some(
            (size) =>
              rows.filter((row) => row.rank !== null && row.rank <= size).length !==
              policy[`at${size}`].found,
          ) ||
          // The fixed public collection is complete. Only skipped vector lookups
          // account for the current fixture's misses.
          rows.some((row) => row.missAt5 !== (row.rank && row.rank <= 5 ? null : 'vectorSkipped'))
        );
      }))
  )
    return false;
  // Fixed question and subquery counts catch duplicate vector work even when
  // the returned IDs and the ratio of embeddings to SQL calls are unchanged.
  const expectedWork = {
    localOnly: [0, 0],
    onEmpty: [7, 15],
    onMissingPart: [9, 21],
    always: [16, 36],
  } as const;
  return (
    report.documents === 4 &&
    report.localDocuments === 2 &&
    report.passages === 15 &&
    report.localPassages === 9 &&
    modes.every((mode) => {
      const row = report.policies[mode];
      return (
        row.cases === 16 &&
        row.references === 18 &&
        row.compound === 4 &&
        row.noEvidence === 2 &&
        row.noEvidenceEmpty === 2 &&
        row.calls.localQueries === 36 &&
        row.calls.vectorQuestions === expectedWork[mode][0] &&
        row.calls.embeddings === row.calls.rankings &&
        row.calls.rankings === expectedWork[mode][1]
      );
    }) &&
    localOnly.at1.wrongSectionOnly > 0 &&
    localOnly.at3.wrongSectionOnly > localOnly.at5.wrongSectionOnly &&
    localOnly.at3.found < localOnly.at5.found &&
    onMissingPart.at5.compoundComplete > onEmpty.at5.compoundComplete &&
    always.at5.found === always.references &&
    onMissingPart.at5.found === always.at5.found
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (
      new Set(args).size !== args.length ||
      args.some((arg) => !['--check', '--diagnose', '--stdin'].includes(arg))
    )
      throw new Error();
    const diagnose = args.includes('--diagnose');
    const report = args.includes('--stdin')
      ? await (await import('./rag-passage-export')).readExport(diagnose)
      : await withVectorFixture(async (db) => {
          const result = await study(db, diagnose);
          return { ...result, passed: passesCheck(result) };
        }, false);
    process.stdout.write(JSON.stringify(report) + '\n');
    if (args.includes('--check') && !report.passed) process.exitCode = 1;
  } catch {
    console.error(
      'Offline passage study failed. Check the export and --check, --diagnose or --stdin arguments.',
    );
    process.exitCode = 2;
  }
}
