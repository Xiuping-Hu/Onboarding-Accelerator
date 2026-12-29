import type { AskResponse, ChatMessage } from '@onboarding/shared';
import { isAnswer, isSource } from './ask';

const tags = [
  'text',
  'sources',
  'citations',
  'roadmap-reference',
  'roadmap-focus',
  'suggestions',
  'unavailable',
] as const;

export type AssistantComponentTag = (typeof tags)[number];
export type AssistantComponentPattern = Readonly<{ tag: AssistantComponentTag; version: 1 }>;
export const assistantComponentPatterns: readonly AssistantComponentPattern[] = Object.freeze(
  tags.map((tag) => Object.freeze({ tag, version: 1 as const })),
);

/** The host selects the input kind. Suggested questions come from its own UI. */
export type AssistantComponentInput =
  | { kind: 'ask'; response: AskResponse }
  | { kind: 'chat'; message: ChatMessage }
  | { kind: 'suggestions'; questions: readonly string[] };

function hasText(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0;
}

function classify(input: AssistantComponentInput): AssistantComponentTag[] {
  if (input?.kind === 'suggestions') {
    const { questions } = input;
    return Array.isArray(questions) && questions.length && questions.every(hasText)
      ? ['suggestions']
      : [];
  }
  if (input?.kind === 'ask') {
    if (!isAnswer(input.response)) return ['unavailable'];
    return input.response.sources.length ? ['text', 'sources', 'citations'] : ['text'];
  }
  if (input?.kind !== 'chat') return ['unavailable'];
  const message = input.message;
  if (!hasText(message?.content) || message.sourceLinkStatus !== undefined) return ['unavailable'];
  if (message.role === 'user') {
    const refs = message.roadmapReferences;
    return Array.isArray(refs) &&
      refs.length &&
      refs.every((ref) => hasText(ref?.nodeId) && hasText(ref?.title))
      ? ['text', 'roadmap-reference']
      : ['text'];
  }
  if (message.role === 'system') return ['text'];
  if (message.role !== 'assistant') return ['unavailable'];

  const { content, sources = [], citationSegments, focusStepIds } = message;
  const result: AssistantComponentTag[] = ['text'];
  // Older saved messages can have an aggregate source list without paragraph bindings.
  if (citationSegments === undefined && Array.isArray(sources) && sources.length) {
    if (!sources.every(isSource) || new Set(sources.map(({ id }) => id)).size !== sources.length)
      return ['unavailable'];
    result.push('sources');
  } else if (!isAnswer({ answer: content, sources, citationSegments })) {
    return ['unavailable'];
  } else if (sources.length) {
    result.push('sources', 'citations');
  }
  if (Array.isArray(focusStepIds) && focusStepIds.length && focusStepIds.every(hasText))
    result.push('roadmap-focus');
  return result;
}

/** Return local display choices only. No input values are copied into the result. */
export function matchAssistantComponents(
  input: AssistantComponentInput,
): readonly AssistantComponentTag[] {
  return Object.freeze(classify(input));
}

/** Each host owns its registrations and aggregate counts. Matching alone records nothing. */
export function createAssistantComponentLedger(
  initial: readonly AssistantComponentPattern[] = assistantComponentPatterns,
) {
  const entries = new Map<AssistantComponentTag, { askUses: number; chatUses: number }>();
  function register(patterns: readonly AssistantComponentPattern[]) {
    const batch = new Set<AssistantComponentTag>();
    for (const pattern of patterns) {
      if (
        !tags.includes(pattern?.tag) ||
        Object.keys(pattern).some((key) => key !== 'tag' && key !== 'version')
      )
        throw new TypeError('Unsupported assistant component registration.');
      if (pattern.version !== 1) throw new TypeError('Unsupported assistant component version.');
      if (entries.has(pattern.tag) || batch.has(pattern.tag))
        throw new TypeError('Duplicate assistant component tag.');
      batch.add(pattern.tag);
    }
    for (const tag of batch) entries.set(tag, { askUses: 0, chatUses: 0 });
  }
  register(initial);

  function match(input: AssistantComponentInput) {
    return Object.freeze(
      classify(input).filter(
        (tag) =>
          tag === 'text' ||
          tag === 'unavailable' ||
          (entries.has(tag) && (tag !== 'citations' || entries.has('sources'))),
      ),
    );
  }

  function record(input: AssistantComponentInput) {
    const kind = input?.kind;
    if (kind !== 'ask' && kind !== 'chat' && kind !== 'suggestions') return;
    for (const tag of match(input)) {
      const entry = entries.get(tag);
      if (!entry) continue;
      if (kind === 'ask') entry.askUses++;
      else entry.chatUses++;
    }
  }

  function snapshot() {
    return Object.freeze(
      Array.from(entries, ([tag, counts]) =>
        Object.freeze({ tag, version: 1 as const, ...counts }),
      ),
    );
  }

  return Object.freeze({ register, match, record, snapshot, clear: () => entries.clear() });
}
