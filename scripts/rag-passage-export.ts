import { z } from 'zod';

const maxBytes = 8 * 1024 * 1024;
const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value === value.trim() && !/\p{Cc}/u.test(value));
const list = z.array(id).max(20_000);
const ids = list.refine((values) => new Set(values).size === values.length);
const evidence = z
  .object({
    indexComplete: z.boolean().optional(),
    authorizedIds: ids.optional(),
    restrictedIds: ids.optional(),
    vectorSearched: z.boolean().optional(),
    skippedVectorIds: ids.optional(),
    wideIds: ids.optional(),
    zeroIds: ids.optional(),
    candidateIds: ids.optional(),
    filteredIds: ids.optional(),
    deduplicated: z
      .array(z.object({ id, keptId: id }).strict())
      .max(20_000)
      .optional(),
    passages: z
      .array(
        z
          .object({
            id,
            documentKey: id,
            headingKey: id.optional(),
            rankScore: z.number().finite().optional(),
          })
          .strict(),
      )
      .max(20_000)
      .optional(),
  })
  .strict();

const exported = z
  .object({
    id,
    expectedIds: ids.optional(),
    rankedIds: list,
    indexedIds: ids.optional(),
    unit: z.enum(['passage', 'document']).optional(),
    trace: evidence.default({}),
    // Existing gold cases may carry text. Never use it as retrieval evidence.
    metadata: z.object({ expectedIds: z.string() }).optional(),
    input: z.unknown().optional(),
    expectedOutput: z.unknown().optional(),
  })
  .strict();
type Entry = z.infer<typeof exported>;

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw new Error('Inconsistent export');
}

function labels(entry: Entry) {
  const csv = entry.metadata?.expectedIds;
  const labels =
    csv === undefined
      ? undefined
      : ids.parse(csv === '' ? [] : csv.split(',').map((s) => s.trim()));
  const expected = entry.expectedIds ?? labels;
  requireEvidence(expected && expected.length <= 32);
  if (labels)
    requireEvidence(
      labels.length === expected.length && labels.every((key, i) => key === expected[i]),
    );
  return expected;
}

function prepare(entry: Entry, expected: string[]) {
  const { rankedIds, indexedIds, trace } = entry;
  const indexed = indexedIds && new Set(indexedIds);
  const authorized = new Set(trace.authorizedIds);
  const restricted = new Set(trace.restrictedIds);
  const wide = trace.wideIds && new Set(trace.wideIds);
  const zero = trace.zeroIds && new Set(trace.zeroIds);
  const candidates = trace.candidateIds && new Set(trace.candidateIds);
  const skipped = new Set(trace.skippedVectorIds);
  const ranked = new Set(rankedIds);
  const passages = new Map(trace.passages?.map((item) => [item.id, item]));
  const duplicates = new Set(trace.deduplicated?.map((item) => item.id));
  const filtered = new Set(trace.filteredIds);
  requireEvidence(!trace.indexComplete || indexed);
  requireEvidence(passages.size === (trace.passages?.length ?? 0));
  requireEvidence(duplicates.size === (trace.deduplicated?.length ?? 0));
  for (const key of authorized) requireEvidence(expected.includes(key) && !restricted.has(key));
  for (const key of restricted) requireEvidence(expected.includes(key));

  // Supplying a stage attests a complete set for that stage. Missing stages
  // stay unknown. Never infer visible membership from an answer label.
  let previous: Set<string> | undefined;
  for (const stage of [indexed, wide, zero, candidates, ranked]) {
    if (!stage) continue;
    for (const key of stage)
      requireEvidence(!restricted.has(key) && (!previous || previous.has(key)));
    previous = stage;
  }
  for (const key of passages.keys()) {
    requireEvidence((indexed ?? wide ?? zero ?? candidates ?? ranked).has(key));
  }
  if (trace.skippedVectorIds) requireEvidence(trace.vectorSearched === false && indexed && wide);
  for (const key of skipped) requireEvidence(indexed?.has(key));
  for (const key of filtered) requireEvidence(candidates?.has(key) && !ranked.has(key));
  for (const { id, keptId } of trace.deduplicated ?? []) {
    requireEvidence(
      candidates?.has(id) && !ranked.has(id) && ranked.has(keptId) && !filtered.has(id),
    );
    const removed = passages.get(id),
      retained = passages.get(keptId);
    if (removed && retained) requireEvidence(removed.documentKey === retained.documentKey);
  }
  return {
    indexed,
    authorized,
    restricted,
    wide,
    zero,
    candidates,
    skipped,
    passages,
    duplicates,
    filtered,
  };
}

function emptyMisses() {
  return {
    missingIndex: 0,
    restricted: 0,
    vectorSkipped: 0,
    noMatch: 0,
    candidateLimit: 0,
    belowThreshold: 0,
    ranking: 0,
    insufficientEvidence: 0,
  };
}
type Miss = keyof ReturnType<typeof emptyMisses>;

function explain(
  entry: Entry,
  proof: ReturnType<typeof prepare>,
  key: string,
  rank: number | null,
): [Miss | null, string | null] {
  if (rank !== null) return rank <= 5 ? [null, null] : ['ranking', 'outsideWindow'];
  if (proof.restricted.has(key)) return ['restricted', null];
  if (proof.indexed && !proof.indexed.has(key)) {
    if (entry.trace.indexComplete && proof.authorized.has(key)) return ['missingIndex', null];
    return ['insufficientEvidence', 'outsideSnapshot'];
  }
  if (proof.duplicates.has(key)) return ['ranking', 'duplicatePassage'];
  if (proof.filtered.has(key)) return ['ranking', 'filtered'];
  if (proof.wide && !proof.wide.has(key)) {
    if (proof.skipped.has(key)) return ['vectorSkipped', null];
    if (entry.trace.vectorSearched === false) return ['insufficientEvidence', 'unobservedBranch'];
    if (proof.indexed?.has(key)) return ['noMatch', null];
  }
  if (proof.wide?.has(key) && proof.zero && !proof.zero.has(key)) return ['candidateLimit', null];
  if (proof.zero?.has(key) && proof.candidates && !proof.candidates.has(key))
    return ['belowThreshold', null];
  return ['insufficientEvidence', proof.candidates?.has(key) ? 'unobservedMerge' : 'missingStages'];
}

const ordinal = (prefix: string, i: number) => prefix + String(i + 1).padStart(2, '0');

function observe(entry: Entry, question: string) {
  const expected = labels(entry);
  const proof = prepare(entry, expected);
  const { rankedIds } = entry;
  return expected.map((key, i) => {
    const rank = rankedIds.indexOf(key) + 1 || null;
    const [missAt5, detail] = explain(entry, proof, key, rank);
    const item = proof.passages.get(key);
    let siblingRank: number | null = null;
    let sameHeadingRank: number | null = null;
    let unknownHeading = !item?.headingKey;
    if (item && entry.unit === 'passage') {
      for (const [position, candidate] of rankedIds.entries()) {
        if (candidate === key) continue;
        const other = proof.passages.get(candidate);
        if (!other) unknownHeading = true;
        if (other?.documentKey !== item.documentKey) continue;
        siblingRank ??= position + 1;
        if (!other.headingKey) unknownHeading = true;
        if (item.headingKey && item.headingKey === other.headingKey) {
          sameHeadingRank = position + 1;
          break;
        }
      }
    }
    const fifth = rankedIds[4] && proof.passages.get(rankedIds[4]);
    return {
      question,
      passage: ordinal('p', i),
      unit: entry.unit ?? 'unspecified',
      rank,
      siblingRank,
      sameHeadingRank,
      sameHeading: sameHeadingRank ? true : siblingRank && !unknownHeading ? false : null,
      tiedAt5:
        rank && rank > 5 && fifth && fifth.rankScore !== undefined && item?.rankScore !== undefined
          ? item.rankScore === fifth.rankScore
          : null,
      vectorSearched: entry.trace.vectorSearched ?? null,
      missAt5,
      detail,
    };
  });
}

export function exportReport(text: string, diagnose: boolean) {
  requireEvidence(Buffer.byteLength(text) <= maxBytes);
  const data = text.trim();
  const records: unknown[] = data.startsWith('[')
    ? JSON.parse(data)
    : data
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line));
  requireEvidence(Array.isArray(records) && records.length && records.length <= 5000);
  const window = () => ({ hit: 0, found: 0, compoundComplete: 0, wrongSectionOnly: 0 });
  const summary = {
    cases: records.length,
    units: { passage: 0, document: 0, unspecified: 0 },
    references: 0,
    compound: 0,
    noEvidence: 0,
    noEvidenceEmpty: 0,
    at1: window(),
    at3: window(),
    at5: window(),
    missesAt5: emptyMisses(),
  };
  const rows = [];
  const questions = [];
  const seen = new Set<string>();
  for (const [i, value] of records.entries()) {
    const entry = exported.parse(value);
    summary.units[entry.unit ?? 'unspecified']++;
    requireEvidence(!seen.has(entry.id));
    seen.add(entry.id);
    const question = ordinal('q', i);
    const results = observe(entry, question);
    summary.references += results.length;
    requireEvidence(summary.references <= 20_000);
    if (results.length > 1) summary.compound++;
    if (!results.length) {
      summary.noEvidence++;
      if (!entry.rankedIds.length) summary.noEvidenceEmpty++;
    }
    for (const k of [1, 3, 5] as const) {
      const metrics = summary[`at${k}`];
      const count = results.filter((r) => r.rank !== null && r.rank <= k).length;
      metrics.found += count;
      if (count) metrics.hit++;
      else if (results.some((r) => r.siblingRank !== null && r.siblingRank <= k))
        metrics.wrongSectionOnly++;
      if (results.length > 1 && count === results.length) metrics.compoundComplete++;
    }
    for (const result of results) if (result.missAt5) summary.missesAt5[result.missAt5]++;
    if (diagnose) {
      const found = results.filter((r) => !r.missAt5).length;
      const top = entry.rankedIds.slice(0, 5);
      const status = !results.length
        ? top.length
          ? 'unexpectedEvidence'
          : 'empty'
        : found === results.length
          ? 'covered'
          : found
            ? 'partial'
            : 'missed';
      questions.push({ question, status, repeatedAt5: top.length - new Set(top).size });
      rows.push(...results);
    }
  }
  const passed =
    summary.references === summary.at5.found && summary.noEvidence === summary.noEvidenceEmpty;
  return { ...summary, passed, ...(diagnose ? { diagnostics: { questions, rows } } : {}) };
}

export async function readExport(diagnose: boolean) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    requireEvidence(bytes <= maxBytes);
    chunks.push(chunk);
  }
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  return exportReport(raw, diagnose);
}
