import { createHash } from 'node:crypto';
import type { OnboardingSession } from '@onboarding/shared';
import type { RefinedRequest, WorkflowStartInput } from './ragWorkflow.contracts';

export interface RefinementContext {
  referencedEntity?: {
    title: string;
    evidenceRef: string;
  };
  recentEntity?: {
    title: string;
    evidenceRef: string;
  };
}

const terminology: Array<{ aliases: string[]; canonical: string; glossaryRef: string }> = [
  {
    aliases: ['onboarding plan', 'learning plan', 'training plan'],
    canonical: 'onboarding plan',
    glossaryRef: 'glossary:onboarding-plan',
  },
  {
    aliases: ['guide map', 'roadmap', 'knowledge graph'],
    canonical: 'knowledge map',
    glossaryRef: 'glossary:knowledge-map',
  },
  {
    aliases: ['way finder', 'way-finder'],
    canonical: 'Wayfinder',
    glossaryRef: 'glossary:wayfinder',
  },
];

// Uppercase IT is the department, not an unresolved reference.
const ambiguousPronounPattern = /\b(?:it|It|[Tt](?:his|hat|hey|hem|hose|hese))\b/g;

export function buildRefinementContext(
  session: OnboardingSession,
  input: WorkflowStartInput,
): RefinementContext {
  const referencedNode = input.referencedNodeId
    ? session.guide.nodes[input.referencedNodeId]
    : undefined;
  const recentGuideReference = [...session.chatHistory]
    .reverse()
    .flatMap((message) => message.roadmapReferences ?? [])
    .find((reference) => reference.title.trim());

  return {
    ...(referencedNode
      ? {
          referencedEntity: {
            title: referencedNode.title,
            evidenceRef: `guide-node:${referencedNode.id}`,
          },
        }
      : {}),
    ...(recentGuideReference
      ? {
          recentEntity: {
            title: recentGuideReference.title,
            evidenceRef: `knowledge-map-node:${recentGuideReference.nodeId}`,
          },
        }
      : {}),
  };
}

export function refineInput(
  input: WorkflowStartInput,
  context: RefinementContext,
  revision = 0,
  clarification?: string,
): RefinedRequest {
  const combinedInput = clarification
    ? `${input.message.trim()} Clarification: ${clarification.trim()}`
    : input.message.trim();
  const entity = context.referencedEntity ?? context.recentEntity;
  const resolvedReferences: RefinedRequest['resolvedReferences'] = [];
  let canonicalRequest = combinedInput;

  if (entity) {
    canonicalRequest = canonicalRequest.replace(ambiguousPronounPattern, (original) => {
      resolvedReferences.push({
        original,
        replacement: entity.title,
        evidenceRef: entity.evidenceRef,
        confidence: context.referencedEntity ? 0.98 : 0.85,
      });
      return entity.title;
    });
  }

  const termMappings: RefinedRequest['termMappings'] = [];
  for (const entry of terminology) {
    for (const alias of entry.aliases) {
      const pattern = new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'gi');
      if (!pattern.test(canonicalRequest)) continue;
      canonicalRequest = canonicalRequest.replace(pattern, (original) => {
        if (original.toLowerCase() !== entry.canonical.toLowerCase()) {
          termMappings.push({
            original,
            canonical: entry.canonical,
            glossaryRef: entry.glossaryRef,
          });
        }
        return entry.canonical;
      });
    }
  }

  const { intent, target } = classifyIntent(input.message);
  const missingTarget =
    target !== undefined &&
    !hasTarget(target, !!entity) &&
    !hasTarget(clarification ?? '', !!entity);
  const missingFields: string[] = [];
  if (
    missingTarget ||
    (!entity && !clarification && canonicalRequest.match(ambiguousPronounPattern))
  ) {
    missingFields.push('referenced_entity');
  }
  if (countSignificantTerms(canonicalRequest, intent) < 2 && !isGreeting(canonicalRequest)) {
    missingFields.push('requested_outcome');
  }

  return {
    revision,
    originalInputHash: sha256(input.message),
    canonicalRequest: normalizeWhitespace(canonicalRequest),
    intent,
    resolvedReferences,
    termMappings,
    knownContextRefs: entity ? [entity.evidenceRef] : [],
    missingFields: [...new Set(missingFields)],
    assumptions: [],
    status: missingFields.length ? 'needs_input' : 'ready',
  };
}

export function clarificationQuestions(refined: RefinedRequest): string[] {
  const questions: string[] = [];
  if (refined.missingFields.includes('referenced_entity')) {
    questions.push('Which specific document, map node, plan, team, or system do you mean?');
  }
  if (refined.missingFields.includes('requested_outcome')) {
    questions.push('What result would you like the workflow to produce?');
  }
  return questions.length ? questions : ['What additional context should the workflow use?'];
}

function classifyIntent(value: string): { intent: RefinedRequest['intent']; target?: string } {
  // Use the user's leading request. Titles, glossary substitutions and clarification
  // text are evidence about the target, not instructions for another tool.
  const leading = normalizeWhitespace(value);
  const indirect = leading.match(
    /^(?:would|do) you mind (?:finding(?! out\b)|locating|opening|showing(?! (?:me |us )?how\b))\b/i,
  );
  if (indirect) return { intent: 'navigate', target: leading.slice(indirect[0].length) };

  const request = leading.replace(
    /^(?:(?:can|could|would|will) you |please |kindly |i (?:want|need)(?: you)? to |use (?:it|this|that) to )+/i,
    '',
  );
  if (/^(?:(?:show|tell|teach) (?:me |us )?)?how\b/i.test(request)) return { intent: 'answer' };
  if (/^(?:find|show|where|navigate|open|locate|take me to)\b/i.test(request))
    return { intent: 'navigate' };
  if (/^(?:draft|write|compose|outline|create (?:a |an )?draft)\b/i.test(request))
    return { intent: 'draft' };
  const action = request.match(
    /^(?:update|create|change|send|run|execute|publish|delete|ingest|reindex)\b/i,
  );
  if (action) return { intent: 'execute', target: request.slice(action[0].length) };
  return { intent: 'answer' };
}

// Politeness and timing alone cannot identify an object, even above the word minimum.
function hasTarget(value: string, hasEntity: boolean): boolean {
  const words = value.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.some((word) => {
    if (word.match(ambiguousPronounPattern)) return hasEntity;
    return !/^(?:a|an|the|my|our|for|me|us|please|kindly|now|today|again|immediately)$/i.test(word);
  });
}

export function countSignificantTerms(value: string, intent: RefinedRequest['intent']): number {
  return value.split(/[^\p{L}\p{N}]+/u).filter((term) => {
    if (intent === 'navigate' && (term === 'IT' || term === 'HR')) return true;
    const word = term.toLowerCase();
    return word.length > 2 && !['the', 'this', 'that', 'what', 'how'].includes(word);
  }).length;
}

export function isGreeting(value: string): boolean {
  return /^(?:hello|hi|hey|good (?:morning|afternoon|evening))[!.]?$/i.test(value.trim());
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
