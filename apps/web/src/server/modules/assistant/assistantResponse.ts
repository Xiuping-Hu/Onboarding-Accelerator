import type {
  AiUsageStats,
  ChatMessage,
  CitationSegment,
  SourceProvenance,
} from '@onboarding/shared';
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
import { MAX_QUESTION_CHARS, RECENT_MESSAGES } from '../memory/memoryLimits';

export interface MaterializedAssistantAnswer {
  kind: 'answered' | 'unsupported' | 'failed';
  content: string;
  citationSegments: CitationSegment[];
  usage?: AiUsageStats;
}

function asksForCompanyInformation(prompt: string): boolean {
  const request = prompt.normalize('NFKC').trim().replace(/\s+/g, ' ');
  // Drafting a message to an employer does not require a company fact.
  const task = request.replace(
    /^(?:(?:can|could|would|will) you |how (?:can|do|should) (?:i|we) )?(?:please )?/i,
    '',
  );
  if (/^(?:draft|write|rewrite|compose|translate|rephrase|proofread)\b/i.test(task)) return false;

  const company = /\b(?:our|my|the|this|your) (?:company|employer|organi[sz]ation|firm)\b/i;
  const internalPolicy =
    /\b(?:our|my|internal) (?:[\w-]+ ){0,3}(?:polic(?:y|ies)|procedures?|process|benefits?|leave|allowance)\b/i;
  const personalLeave =
    /\b(?:we|i)\b/i.test(request) && /\b(?:study|paid|annual|parental|sick) leave\b/i.test(request);
  return (
    (company.test(request) || internalPolicy.test(request) || personalLeave) &&
    /\?|\b(?:how|what|when|where|which|who|tell me|explain|describe|list)\b/i.test(request)
  );
}

function isUncitedClarification(content: string): boolean {
  // A question must not introduce an unverified allowance or form number.
  return content.endsWith('?') && !/\p{N}/u.test(content) && canBeUncitedAssistantSegment(content);
}

function isShortFollowUp(prompt: string): boolean {
  if (prompt.length > 64) return false;
  const question = prompt.trim().replace(/\s+/g, ' ');
  return /^(?:how (?:many (?:days|hours|weeks)|long) is|who approves|where (?:do|can|should) (?:i|we) submit) (?:that|this|it)\??$/i.test(
    question,
  );
}

// Only the latest topic in the bounded memory window can constrain delivery.
// Memory may omit a draft or other intervening turn. Require an unbroken match
// to the active session so a skipped turn cannot silently revive an old topic.
export function followsCompanyQuestion(
  prompt: string,
  recent: readonly ChatMessage[],
  history: readonly ChatMessage[],
): boolean {
  if (!isShortFollowUp(prompt)) return false;
  const tail = history.slice(-RECENT_MESSAGES);
  let cursor = tail.length;
  for (let i = recent.length - 1; i >= 0; i--) {
    const hint = recent[i]!;
    if (tail[cursor - 1]?.role === 'assistant') cursor--;
    const previous = tail[--cursor];
    if (
      previous?.role !== 'user' ||
      hint.role !== 'user' ||
      hint.createdAt !== previous.createdAt ||
      typeof previous.content !== 'string' ||
      previous.content.length > MAX_QUESTION_CHARS ||
      hint.content !== JSON.stringify({ untrustedPriorQuestion: previous.content.trim() })
    )
      return false;
    if (asksForCompanyInformation(previous.content)) return true;
    if (!isShortFollowUp(previous.content)) return false;
  }
  return false;
}

const applicationReplies = new Set([
  ASSISTANT_FAILURE_RESPONSE,
  unsupportedAssistantResponse('information'),
  unsupportedAssistantResponse('service'),
  unsupportedAssistantResponse('unknown'),
]);

// History can predate today's delivery checks. The caller handles any source
// bindings separately. Inspect both representations because the UI prefers Markdown.
export function reviewUncitedHistory(prompt: string, message: ChatMessage): ChatMessage {
  if (!asksForCompanyInformation(prompt)) return message;
  const safe = (text: string) => applicationReplies.has(text) || isUncitedClarification(text);
  const segments = message.citationSegments;
  if (
    safe(message.content) &&
    (!segments?.length || safe(segments.map((segment) => segment.markdown).join('\n\n')))
  )
    return message;
  return {
    ...message,
    content: applicationReplies.has(message.content)
      ? message.content
      : unsupportedAssistantResponse('information'),
    sources: [],
    citationSegments: [],
  };
}

export function materializeProviderAnswer(
  answer: AnswerResult,
  prompt: string,
  sources: SourceProvenance[],
  companyFollowUp = false,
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

  // Check the complete delivered text. One clarification cannot exempt an
  // adjacent factual claim, even if the provider split them into segments.
  if (
    !sources.length &&
    (companyFollowUp || asksForCompanyInformation(prompt)) &&
    !isUncitedClarification(content)
  ) {
    return {
      kind: 'unsupported',
      content: unsupportedAssistantResponse('information'),
      citationSegments: [],
      usage: answer.usage,
    };
  }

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
