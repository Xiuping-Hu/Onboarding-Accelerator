// Offline reference from ragWorkflow.refinement.ts before the OA 86 fixes.
// Working-tree blob 184e40a67114fd3d7d2c7647a6239531fb960b4a. Only the refinement path is retained.
import { createHash } from 'node:crypto';
import type {
  RefinedRequest,
  WorkflowStartInput,
} from '../apps/web/src/server/modules/rag-workflows/ragWorkflow.contracts';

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

  const missingFields: string[] = [];
  if (!entity && !clarification && canonicalRequest.match(ambiguousPronounPattern)) {
    missingFields.push('referenced_entity');
  }
  if (significantTerms(canonicalRequest).length < 2 && !isGreeting(canonicalRequest)) {
    missingFields.push('requested_outcome');
  }

  return {
    revision,
    originalInputHash: sha256(input.message),
    canonicalRequest: normalizeWhitespace(canonicalRequest),
    intent: classifyIntent(input.message),
    resolvedReferences,
    termMappings,
    knownContextRefs: entity ? [entity.evidenceRef] : [],
    missingFields: [...new Set(missingFields)],
    assumptions: [],
    status: missingFields.length ? 'needs_input' : 'ready',
  };
}

function classifyIntent(value: string): RefinedRequest['intent'] {
  // Use the user's leading request. Titles, glossary substitutions and clarification
  // text are evidence about the target, not instructions for another tool.
  const request = normalizeWhitespace(value)
    .toLowerCase()
    .replace(
      /^(?:(?:can|could|would|will) you |please |kindly |i (?:want|need)(?: you)? to |use (?:it|this|that) to )+/,
      '',
    );
  if (/^(?:(?:show|tell|teach) (?:me |us )?)?how\b/.test(request)) return 'answer';
  if (/^(?:find|show|where|navigate|open|locate|take me to)\b/.test(request)) return 'navigate';
  if (/^(?:draft|write|compose|outline|create (?:a |an )?draft)\b/.test(request)) return 'draft';
  if (/^(?:update|create|change|send|run|execute|publish|delete|ingest|reindex)\b/.test(request))
    return 'execute';
  return 'answer';
}

function significantTerms(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((term) => term.length > 2 && !['the', 'this', 'that', 'what', 'how'].includes(term));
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
