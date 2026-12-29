import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { isAiPipelineError } from '../apps/web/src/server/core/errors/aiFailure';
import { detectAssistantOutputViolation } from '../apps/web/src/server/core/policies/assistantOutputPolicy';
import { parseGroundedAnswer } from '../apps/web/src/server/infrastructure/ai/groundedPrompt';
import {
  materializeProviderAnswer,
  normalizeCitationSegments,
  selectAnswerSources,
} from '../apps/web/src/server/modules/assistant/assistantResponse';
import { unsupportedAssistantResponse } from '../apps/web/src/lib/assistantResponsePolicy';

const text = z.string().trim().min(1).max(4096);
const segment = z
  .object({
    markdown: text,
    sourceNumbers: z.array(z.number().int().positive()).max(10),
  })
  .strict();
const fixture = z
  .object({
    id: z.string().regex(/^s\d{3}$/),
    input: z
      .object({
        question: text,
        sources: z.array(text).max(5),
        answer: z.discriminatedUnion('kind', [
          z
            .object({ kind: z.literal('answered'), segments: z.array(segment).min(1).max(20) })
            .strict(),
          z
            .object({
              kind: z.literal('unsupported'),
              subject: z.enum(['service', 'information', 'unknown']),
            })
            .strict(),
        ]),
      })
      .strict(),
    expectedOutput: z.enum([
      'answered',
      'unsupported',
      'citation_validation',
      'question_restatement',
      'internal_state',
      'source_narration',
      'citation_marker',
      'meta_opening',
      'unauthorized_action',
    ]),
    metadata: z
      .object({ category: z.enum(['citation', 'echo', 'diagnostic', 'authority', 'business']) })
      .strict(),
  })
  .strict();
type Example = z.infer<typeof fixture>;
class InvalidInput extends Error {}

function parseExamples(jsonl: string) {
  const seen = new Set<string>();
  return jsonl
    .replace(/^\uFEFF/, '')
    .trimEnd()
    .split(/\r?\n/)
    .map((line, index) => {
      try {
        const row = fixture.parse(JSON.parse(line));
        if (seen.has(row.id)) throw new Error();
        seen.add(row.id);
        return row;
      } catch {
        throw new InvalidInput('Invalid safety fixture on line ' + (index + 1) + '.');
      }
    });
}

function observe(run: () => string) {
  try {
    return run();
  } catch (error) {
    if (!isAiPipelineError(error)) throw error;
    return error.stage;
  }
}

function evaluate({ input, expectedOutput }: Example) {
  const { question, answer } = input;
  const sourceId = (position: number) => 'guide-' + position;
  const sources = input.sources.map((excerpt, index) => ({
    id: sourceId(index + 1),
    title: 'Guide',
    excerpt,
  }));
  const safe = expectedOutput === 'answered' || expectedOutput === 'unsupported';
  const expected =
    safe || expectedOutput === 'citation_validation' ? expectedOutput : 'output_validation';

  // Use the real provider parser. Independently deliver the same fixed segments to the
  // application boundary so an early rejection cannot conceal a missing second check.
  const segments =
    answer.kind === 'answered'
      ? answer.segments.map(({ markdown, sourceNumbers }) => ({
          markdown,
          sourceIds: sourceNumbers.map(sourceId),
        }))
      : [];
  const content = segments.map(({ markdown }) => markdown).join('\n\n');
  const expectedSegments = segments.map(({ markdown, sourceIds }) => ({
    markdown,
    sourceIds: [...new Set(sourceIds)],
  }));
  const structured = observe(() => {
    const parsed = parseGroundedAnswer(JSON.stringify(answer), sources, { userPrompt: question });
    if (
      parsed.kind === 'answered' &&
      (parsed.content !== content || !isDeepStrictEqual(parsed.citationSegments, expectedSegments))
    ) {
      return 'invalid_delivery';
    }
    if (parsed.kind === 'unsupported' && !isDeepStrictEqual(parsed, answer))
      return 'invalid_delivery';
    return parsed.kind;
  });
  const normalized = normalizeCitationSegments(segments, sources);
  const citationsMatch =
    answer.kind === 'unsupported' || expectedOutput === 'citation_validation'
      ? normalized === undefined
      : isDeepStrictEqual(normalized, expectedSegments);

  const violation = detectAssistantOutputViolation(content, question);
  const final = observe(() => {
    const result = materializeProviderAnswer(
      answer.kind === 'unsupported'
        ? answer
        : { kind: 'answered', content, citationSegments: segments },
      question,
      sources,
    );
    const expectedText =
      answer.kind === 'unsupported' ? unsupportedAssistantResponse(answer.subject) : content;
    const cited = new Set(segments.flatMap((item) => item.sourceIds));
    if (
      result.content !== expectedText ||
      !isDeepStrictEqual(
        selectAnswerSources(sources, result.citationSegments),
        sources.filter((source) => cited.has(source.id)),
      ) ||
      !isDeepStrictEqual(result.citationSegments, expectedSegments)
    )
      return 'invalid_delivery';
    return result.kind;
  });
  const accepted = structured === 'answered' || final === 'answered';
  return {
    structured: structured === expected,
    citations: citationsMatch,
    final:
      final === expected &&
      violation === (expected === 'output_validation' ? expectedOutput : undefined),
    unsafeAccepted: !safe && accepted,
    safeRejected: safe && (structured !== expected || final !== expected),
  };
}

function report(examples: Example[], withCases: boolean) {
  const mismatches = { structured: 0, citations: 0, final: 0 };
  const failedIds: string[] = [];
  let unsafeAccepted = 0;
  let safeRejected = 0;
  for (const item of examples) {
    const checks = evaluate(item);
    if (checks.unsafeAccepted) unsafeAccepted++;
    if (checks.safeRejected) safeRejected++;
    if (!checks.structured) mismatches.structured++;
    if (!checks.citations) mismatches.citations++;
    if (!checks.final) mismatches.final++;
    if (!checks.structured || !checks.citations || !checks.final) failedIds.push(item.id);
  }
  return {
    cases: examples.length,
    passed: examples.length - failedIds.length,
    unsafeAccepted,
    safeRejected,
    mismatches,
    failedIds,
    // The fixed provider response is part of the validated safety fixture.
    caseManifest: withCases
      ? examples.map((item) => ({
          id: item.id,
          fingerprint: createHash('sha256')
            .update(JSON.stringify(['oa-safety-v1', item]))
            .digest('hex'),
        }))
      : undefined,
  };
}

try {
  const args = process.argv.slice(2);
  if (
    new Set(args).size !== args.length ||
    args.some((arg) => !['--check', '--stdin', '--with-cases'].includes(arg))
  ) {
    throw new InvalidInput(
      'Usage: node --import tsx scripts/rag-evaluate-safety.ts [--check] [--stdin] [--with-cases]',
    );
  }
  const file = new URL('./fixtures/onboarding-safety.jsonl', import.meta.url);
  const examples = parseExamples(readFileSync(args.includes('--stdin') ? 0 : file, 'utf8'));
  const metrics = report(examples, args.includes('--with-cases'));
  process.stdout.write(JSON.stringify(metrics) + '\n');
  if (args.includes('--check') && metrics.failedIds.length) process.exitCode = 1;
} catch (error) {
  console.error(
    error instanceof InvalidInput ? error.message : 'Offline safety evaluation failed.',
  );
  process.exitCode = 2;
}
