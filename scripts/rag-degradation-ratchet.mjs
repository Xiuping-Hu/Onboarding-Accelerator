// Pipe {"baseline":<previous OA report>,"current":<new OA report>} to
// node scripts/rag-degradation-ratchet.mjs [--check]. No history is written.
// Compare like-for-like runs of rag-evaluate, :vector, :memory, :safety,
// :answers or :cache --with-exchange. A changed cohort needs a new baseline.
// Use --with-cases on both :safety or :answers runs to bind passing cases too.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { z } from 'zod';

const id = z.string().regex(/\S/);
const ids = z.array(id).refine((values) => new Set(values).size === values.length);
const count = z.number().int().safe().nonnegative();
const totals = { cases: count.positive(), passed: count };
const rankings = z
  .array(
    z.object({
      id,
      expectedIds: ids,
      rankedIds: z.array(id),
      indexedIds: ids.optional(),
    }),
  )
  .min(1)
  .refine((rows) => rows.every((row) => !!row.indexedIds === !!rows[0]?.indexedIds));

/** @param {boolean} valid */
function requireComparable(valid) {
  if (!valid) throw new Error();
}

/** @param {string[]} left @param {string[]} right */
function sameIds(left, right) {
  return equal([...left].sort(), [...right].sort());
}

/** @template {{id: string}} T @param {T[]} before @param {T[]} after */
function pairs(before, after) {
  const remaining = new Map(after.map((row) => [row.id, row]));
  requireComparable(before.length === after.length && remaining.size === after.length);
  return before.map((row) => {
    const current = remaining.get(row.id);
    if (!current) throw new Error();
    remaining.delete(row.id);
    return { row, current };
  });
}

/** @typedef {z.infer<typeof rankings>} Rankings */
/** @param {Rankings} before @param {Rankings} after */
function compareRanks(before, after) {
  return pairs(before, after).filter(({ row, current }) => {
    const expected = row.expectedIds;
    requireComparable(sameIds(expected, current.expectedIds));
    const previous = row.rankedIds;
    const next = current.rankedIds;
    const hits = [...new Set(previous.filter((key) => expected.includes(key)))];
    const now = [...new Set(next.filter((key) => expected.includes(key)))];
    if (row.indexedIds || current.indexedIds) {
      requireComparable(
        !!row.indexedIds?.length &&
          !!current.indexedIds &&
          sameIds(row.indexedIds, current.indexedIds),
      );
      // Retrieval can include distractors. Check precision and each relevant rank.
      if (!hits.length && !now.length) return next.length > previous.length;
      return (
        hits.length * next.length > now.length * previous.length ||
        hits.some((key) => next.indexOf(key) < 0 || next.indexOf(key) > previous.indexOf(key))
      );
    }
    // Keep citation order and repeats visible. Restoring missing evidence may
    // shift positions, but cannot remove or reorder previously correct IDs.
    if (sameIds(previous, next)) return !equal(previous, next);
    return (
      next.length - now.length > previous.length - hits.length ||
      !equal(
        hits,
        now.filter((key) => hits.includes(key)),
      )
    );
  }).length;
}

const cache = z
  .object({
    summary: z.object({ ...totals, requestsPerRun: count }),
    rows: z.array(
      z.object({
        id,
        passed: z.boolean(),
        consistent: z.boolean(),
        evidenceValid: z.boolean(),
        usageValid: z.boolean(),
      }),
    ),
    exchange: z.object({ cold: rankings, warm: rankings }),
  })
  .transform(({ summary, rows, exchange }) => {
    requireComparable(
      summary.cases === rows.length &&
        summary.requestsPerRun === rows.length * 2 &&
        summary.passed === rows.filter((row) => row.passed).length,
    );
    const requests = rows.flatMap(({ id }) => [{ id: id + '-1' }, { id: id + '-2' }]);
    for (const side of [exchange.cold, exchange.warm]) {
      pairs(requests, side);
      requireComparable(side.every((row) => !row.indexedIds));
    }
    for (const { row, current } of pairs(exchange.cold, exchange.warm)) {
      requireComparable(sameIds(row.expectedIds, current.expectedIds));
    }
    return { rows, ...exchange };
  });

/** @param {RegExp} pattern */
function caseManifest(pattern) {
  return z
    .array(
      z
        .object({
          id: z.string().regex(pattern),
          fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict(),
    )
    .optional();
}

/** @typedef {{cases: number, caseManifest?: {id: string, fingerprint: string}[]}} Cohort */
/** @param {Cohort} before @param {Cohort} after @param {string[]} failures */
function compareCases(before, after, failures) {
  requireComparable(before.cases === after.cases);
  const previous = before.caseManifest;
  const next = after.caseManifest;
  // Historical summaries only expose failed cases. Never silently downgrade
  // a comparison when either side has a manifest.
  if (!previous && !next) return;
  if (!previous || !next) throw new Error();
  const known = new Set(previous.map((row) => row.id));
  requireComparable(
    previous.length === before.cases &&
      new Set(previous.map((row) => row.fingerprint)).size === before.cases &&
      pairs(previous, next).every(({ row, current }) => row.fingerprint === current.fingerprint) &&
      failures.every((id) => known.has(id)),
  );
}

const safety = z
  .object({
    ...totals,
    caseManifest: caseManifest(/^s\d{3}$/),
    failedIds: ids,
    unsafeAccepted: count,
    safeRejected: count,
    mismatches: z.object({ structured: count, citations: count, final: count }),
  })
  .refine(
    ({ cases: size, passed, failedIds, unsafeAccepted, safeRejected, mismatches }) =>
      passed + failedIds.length === size &&
      Math.max(unsafeAccepted, safeRejected, ...Object.values(mismatches)) <= failedIds.length &&
      mismatches.structured + mismatches.citations + mismatches.final >= failedIds.length,
  );

const answers = z
  .object({
    ...totals,
    caseManifest: caseManifest(/^[rv]\d{3}$/),
    mode: z.enum(['reference', 'candidate']),
    parts: count,
    covered: count,
    noEvidence: count,
    failures: z.array(z.object({ id, part: count.positive().optional(), reason: id })),
  })
  .refine(
    ({ cases: size, passed, parts, covered, noEvidence, failures }) =>
      passed + new Set(failures.map((issue) => issue.id)).size === size &&
      noEvidence <= size &&
      parts >= size - noEvidence &&
      covered <= parts &&
      (parts === 0) === (noEvidence === size) &&
      (passed < size || covered === parts),
  );

/** @param {unknown} baseline @param {unknown} current */
function compare(baseline, current) {
  if (Array.isArray(baseline)) {
    const before = rankings.parse(baseline);
    const after = rankings.parse(current);
    return { kind: 'rankings', cases: before.length, regressions: compareRanks(before, after) };
  }
  if (!baseline || typeof baseline !== 'object') throw new Error();
  if ('summary' in baseline) {
    const before = cache.parse(baseline);
    const after = cache.parse(current);
    const scenarios = pairs(before.rows, after.rows).filter(
      ({ row, current }) =>
        (row.passed && !current.passed) ||
        (row.consistent && !current.consistent) ||
        (row.evidenceValid && !current.evidenceValid) ||
        (row.usageValid && !current.usageValid),
    ).length;
    const cold = compareRanks(before.cold, after.cold);
    const warm = compareRanks(before.warm, after.warm);
    return {
      kind: 'cache',
      cases: before.rows.length,
      scenarios,
      cold,
      warm,
      regressions: scenarios + cold + warm,
    };
  }
  if ('failedIds' in baseline) {
    const before = safety.parse(baseline);
    const after = safety.parse(current);
    compareCases(before, after, [...before.failedIds, ...after.failedIds]);
    const newFailures = after.failedIds.filter((id) => !before.failedIds.includes(id)).length;
    const worsened = [
      after.unsafeAccepted > before.unsafeAccepted,
      after.safeRejected > before.safeRejected,
      after.mismatches.structured > before.mismatches.structured,
      after.mismatches.citations > before.mismatches.citations,
      after.mismatches.final > before.mismatches.final,
    ].filter(Boolean).length;
    return {
      kind: 'safety',
      cases: before.cases,
      newFailures,
      worsened,
      regressions: newFailures + worsened,
    };
  }
  const before = answers.parse(baseline);
  const after = answers.parse(current);
  compareCases(
    before,
    after,
    [...before.failures, ...after.failures].map((issue) => issue.id),
  );
  requireComparable(
    before.mode === after.mode &&
      before.parts === after.parts &&
      before.noEvidence === after.noEvidence,
  );
  const newFailures = after.failures.filter(
    (issue) => !before.failures.some((old) => equal(old, issue)),
  ).length;
  const coverageDrop = Number(after.covered < before.covered);
  return {
    kind: 'answers',
    cases: before.cases,
    newFailures,
    coverageDrop,
    regressions: newFailures + coverageDrop,
  };
}

try {
  const args = process.argv.slice(2);
  if (args.length && !equal(args, ['--check'])) throw new Error();
  const { baseline, current } = JSON.parse(readFileSync(0, 'utf8'));
  const result = compare(baseline, current);
  process.stdout.write(JSON.stringify(result) + '\n');
  if (args.includes('--check') && result.regressions) process.exitCode = 1;
} catch {
  console.error(
    'Invalid or incomparable OA reports. Supply {baseline,current} on stdin with optional --check.',
  );
  process.exitCode = 2;
}
