import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const dataset = z.enum(['retrieval', 'vector']);
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/);
const text = z
  .string()
  .max(8192)
  .refine((value) => value.trim().length > 0);
const segment = z
  .object({
    markdown: text,
    sourceIds: z
      .array(id)
      .max(16)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();
const segments = z.array(segment).min(1).max(32);
const candidate = z
  .object({
    dataset,
    id,
    question: text,
    answer: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('answered'),
          content: text.optional(),
          citationSegments: segments,
        })
        .strict(),
      z
        .object({
          kind: z.literal('unsupported'),
          subject: z.enum(['information', 'service', 'unknown']),
        })
        .strict(),
    ]),
  })
  .strict();
const gold = z.object({
  id,
  input: z.object({ question: text }),
  expectedOutput: text,
  metadata: z.object({
    expectedIds: z.string(),
    audience: z.string().optional(),
    edition: z.string().optional(),
  }),
});
const rule = z
  .object({
    dataset,
    id,
    checks: z.array(
      z
        .object({
          sourceId: id,
          terms: z.array(z.array(z.string().regex(/^[a-z0-9]+(?: [a-z0-9]+)*$/)).min(1)).min(1),
        })
        .strict(),
    ),
    example: segments.optional(),
  })
  .strict();
type Answer = z.infer<typeof candidate>['answer'];
type Case = z.infer<typeof rule> & z.infer<typeof gold> & { reportId: string };
type Failure = { id: string; part?: number; reason: string };
class InvalidCandidate extends Error {}

function lines(file: string) {
  return readFileSync(new URL('./fixtures/' + file + '.jsonl', import.meta.url), 'utf8')
    .replace(/^\uFEFF/, '')
    .trimEnd()
    .split(/\r?\n/)
    .map((line): unknown => JSON.parse(line));
}

function loadCases() {
  const rules = lines('onboarding-answer-coverage').map((line) => rule.parse(line));
  const byKey = new Map(rules.map((item) => [item.dataset + '/' + item.id, item]));
  if (byKey.size !== rules.length) throw new Error();
  const cases: Case[] = [];
  for (const name of dataset.options) {
    const rows = lines('onboarding-' + name);
    if (rows.length !== (name === 'retrieval' ? 11 : 14)) throw new Error();
    for (const [index, line] of rows.entries()) {
      const original = gold.parse(line);
      const key = name + '/' + original.id;
      const item = byKey.get(key);
      if (!item) throw new Error();
      byKey.delete(key);
      // One source may support several independently required facts.
      const ids = new Set(item.checks.map((check) => check.sourceId));
      const expected = original.metadata.expectedIds
        ? original.metadata.expectedIds.split(',')
        : [];
      if (ids.size !== expected.length || !expected.every((value) => ids.delete(value))) {
        throw new Error();
      }
      const reportId = name.charAt(0) + String(index + 1).padStart(3, '0');
      cases.push({ ...item, ...original, reportId });
    }
  }
  if (byKey.size) throw new Error();
  return cases;
}

function reference(item: Case): Answer {
  const first = item.checks[0];
  if (!first) return { kind: 'unsupported', subject: 'information' };
  return {
    kind: 'answered',
    citationSegments: item.example ?? [
      { markdown: item.expectedOutput, sourceIds: [first.sourceId] },
    ],
  };
}

function loadCandidates(cases: Case[]) {
  const data: unknown = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(data) || data.length !== cases.length) {
    throw new InvalidCandidate('Expected ' + cases.length + ' candidate(s) in one JSON array.');
  }
  const expected = new Map(cases.map((item) => [item.dataset + '/' + item.id, item]));
  const answers = new Map<string, Answer>();
  for (const [index, entry] of data.entries()) {
    const position = ' at item ' + (index + 1) + '.';
    const parsed = candidate.safeParse(entry);
    if (!parsed.success) throw new InvalidCandidate('Invalid candidate schema' + position);
    const row = parsed.data;
    const item = expected.get(row.dataset + '/' + row.id);
    if (!item || answers.has(item.reportId)) {
      throw new InvalidCandidate('Unknown or repeated case' + position);
    }
    if (item.input.question !== row.question) {
      throw new InvalidCandidate('Question mismatch' + position);
    }
    const { answer } = row;
    if (answer.kind === 'answered' && answer.content !== undefined) {
      const prose = answer.citationSegments.map(({ markdown }) => markdown).join(' ');
      const compact = (value: string) => value.trim().replace(/\s+/g, ' ');
      if (compact(prose) !== compact(answer.content)) {
        throw new InvalidCandidate('Answer and segments disagree' + position);
      }
    }
    answers.set(item.reportId, answer);
  }
  return answers;
}

function assess(item: Case, answer: Answer) {
  const { checks, reportId: id } = item;
  const failures: Failure[] = [];
  let covered = 0;
  if (checks.length === 0) {
    if (answer.kind === 'answered') failures.push({ id, reason: 'unsupported_claim' });
    else if (answer.subject !== 'information') failures.push({ id, reason: 'wrong_refusal' });
    return { covered, failures };
  }

  const clauses =
    answer.kind === 'unsupported'
      ? []
      : answer.citationSegments.flatMap(({ markdown, sourceIds }) =>
          markdown
            .split(/(?<=[.!?])\s+|[;\r\n]+/u)
            .filter((part) => part.trim())
            .map((part) => {
              const words =
                ' ' +
                part
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, ' ')
                  .trim() +
                ' ';
              const has = (terms: string[]) =>
                terms.some((phrase) => words.includes(' ' + phrase + ' '));
              const assertion =
                !/[?？]/u.test(part) && !/\b(?:not|never|cannot|don t|can t|no)\b/.test(words);
              return {
                sourceIds,
                has,
                matches: checks.map((check) => assertion && check.terms.every(has)),
              };
            }),
        );
  const unrelated = clauses.filter((clause) => !clause.matches.includes(true));
  for (const [index, check] of checks.entries()) {
    const part = index + 1;
    const matches = clauses.filter((clause) => clause.matches[index]);
    if (!matches.length) {
      const attempted = unrelated.some(
        (clause) => clause.sourceIds.includes(check.sourceId) || clause.has(check.terms[0]!),
      );
      const offTopic = attempted || (clauses.length > 0 && unrelated.length === clauses.length);
      failures.push({ id, part, reason: offTopic ? 'off_topic' : 'missing_part' });
    } else if (matches.some(({ sourceIds }) => !sourceIds.length)) {
      failures.push({ id, part, reason: 'missing_citation' });
    } else if (
      matches.some(({ sourceIds }) => sourceIds.length !== 1 || sourceIds[0] !== check.sourceId)
    ) {
      failures.push({ id, part, reason: 'wrong_citation' });
    } else {
      covered++;
    }
  }
  if (!failures.length && unrelated.length) failures.push({ id, reason: 'unmatched_claim' });
  return { covered, failures };
}

function run() {
  const args = process.argv.slice(2);
  const stdin = args.includes('--stdin');
  const check = args.includes('--check');
  const index = args.indexOf('--case');
  const key = index < 0 ? undefined : args[index + 1];
  if (index >= 0 && (!stdin || !key)) throw new Error();
  if (index >= 0) args.splice(index, 2);
  if (
    new Set(args).size !== args.length ||
    args.some((arg) => !['--stdin', '--check', '--with-cases'].includes(arg))
  ) {
    throw new Error();
  }

  const cases = loadCases().filter(
    (item) => key === undefined || item.dataset + '/' + item.id === key,
  );
  if (!cases.length) throw new Error();
  const candidates = stdin ? loadCandidates(cases) : undefined;
  const failures: Failure[] = [];
  let passed = 0;
  let covered = 0;
  for (const item of cases) {
    const answer = candidates ? candidates.get(item.reportId) : reference(item);
    if (!answer) throw new Error();
    const result = assess(item, answer);
    covered += result.covered;
    failures.push(...result.failures);
    if (!result.failures.length) passed++;
  }
  const report = {
    mode: stdin ? 'candidate' : 'reference',
    cases: cases.length,
    passed,
    noEvidence: cases.filter((item) => !item.checks.length).length,
    parts: cases.reduce((sum, item) => sum + item.checks.length, 0),
    covered,
    failures,
    // Hash the validated gold case and its joined coverage rules. The anonymous
    // report ID links failures to cases, and candidate responses stay independent.
    caseManifest: args.includes('--with-cases')
      ? cases.map(({ reportId, ...definition }) => ({
          id: reportId,
          fingerprint: createHash('sha256')
            .update(JSON.stringify(['oa-answers-v1', definition]))
            .digest('hex'),
        }))
      : undefined,
  };
  process.stdout.write(JSON.stringify(report) + '\n');
  if (check && failures.length) process.exitCode = 1;
}

try {
  run();
} catch (error) {
  console.error(
    error instanceof InvalidCandidate
      ? error.message
      : 'Invalid answer coverage arguments, fixtures, or JSON.',
  );
  process.exitCode = 2;
}
