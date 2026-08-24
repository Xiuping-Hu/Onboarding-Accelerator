import type { AiUsageStats, CitationSegment, SourceProvenance } from '@onboarding/shared';
import {
  ASSISTANT_FAILURE_RESPONSE,
  unsupportedAssistantResponse,
} from '../../../lib/assistantResponsePolicy';
import { AiPipelineError } from '../../core/errors/aiFailure';
import type { AnswerResult } from '../../core/ports/answerProvider';
import {
  canBeUncitedAssistantSegment,
  detectAssistantOutputViolation,
} from '../../core/policies/assistantOutputPolicy';

export interface MaterializedAssistantAnswer {
  kind: 'answered' | 'unsupported' | 'failed';
  content: string;
  citationSegments: CitationSegment[];
  usage?: AiUsageStats;
}

export function materializeProviderAnswer(
  answer: AnswerResult,
  prompt: string,
  sources: SourceProvenance[],
): MaterializedAssistantAnswer {
  if (answer.kind === 'unsupported') {
    return {
      kind: 'unsupported',
      content: unsupportedAssistantResponse(answer.subject),
      citationSegments: [],
      usage: answer.usage,
    };
  }

  const normalizedSegments = normalizeCitationSegments(answer.citationSegments, sources);
  if (answer.citationSegments && !normalizedSegments) {
    throw citationValidationError();
  }
  if (sources.length > 0 && !normalizedSegments) {
    throw citationValidationError();
  }

  const content =
    normalizedSegments?.map((segment) => segment.markdown).join('\n\n') ?? answer.content.trim();
  if (!content) {
    throw outputValidationError('Assistant output was empty.');
  }
  assertDirectAnswer(content, prompt);

  return {
    kind: 'answered',
    content,
    citationSegments: normalizedSegments ?? [{ markdown: content, sourceIds: [] }],
    usage: answer.usage,
  };
}

export function materializeFailedAnswer(): MaterializedAssistantAnswer {
  return {
    kind: 'failed',
    content: ASSISTANT_FAILURE_RESPONSE,
    citationSegments: [],
  };
}

export function normalizeCitationSegments(
  segments: CitationSegment[] | undefined,
  sources: SourceProvenance[],
): CitationSegment[] | undefined {
  if (!segments?.length) return undefined;

  const allowedSourceIds = new Set(sources.map((source) => source.id));
  const normalized = segments.map((segment) => ({
    markdown: segment.markdown.trim(),
    sourceIds: [...new Set(segment.sourceIds)],
  }));
  const invalid = normalized.some(
    (segment) =>
      !segment.markdown || segment.sourceIds.some((sourceId) => !allowedSourceIds.has(sourceId)),
  );
  if (invalid) return undefined;

  const hasUncitedClaim = normalized.some(
    (segment) => segment.sourceIds.length === 0 && !canBeUncitedAssistantSegment(segment.markdown),
  );
  if (sources.length > 0 && hasUncitedClaim) return undefined;

  return normalized;
}

export function selectAnswerSources(
  sources: SourceProvenance[],
  citationSegments: CitationSegment[],
): SourceProvenance[] {
  const citedSourceIds = new Set(citationSegments.flatMap((segment) => segment.sourceIds));
  return sources.filter((source) => citedSourceIds.has(source.id));
}

function assertDirectAnswer(content: string, prompt: string): void {
  const violation = detectAssistantOutputViolation(content, prompt);
  if (violation) {
    throw outputValidationError(`Assistant output violated the ${violation} policy.`);
  }
}

function outputValidationError(sanitizedMessage: string): AiPipelineError {
  return new AiPipelineError({
    errorName: 'AiOutputValidationError',
    stage: 'output_validation',
    retryable: false,
    sanitizedMessage,
  });
}

function citationValidationError(): AiPipelineError {
  return new AiPipelineError({
    errorName: 'AiCitationValidationError',
    stage: 'citation_validation',
    retryable: false,
    sanitizedMessage: 'Assistant citations did not match the authorized retrieval result.',
  });
}
