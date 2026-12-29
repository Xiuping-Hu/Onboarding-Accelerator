export type AssistantOutputViolation =
  | 'meta_opening'
  | 'internal_state'
  | 'unauthorized_action'
  | 'source_narration'
  | 'citation_marker'
  | 'question_restatement';

const FORBIDDEN_OPENING =
  /^(?:based on (?:(?:my|the assistant['’]s) (?:knowledge|understanding)|(?:the )?(?:(?:retrieved|provided|available|authorized|onboarding) )?(?:context|evidence|information|sources?))|according to (?:the )?(?:(?:retrieved|provided|available|authorized|onboarding) )?(?:context|evidence|information|sources?)|using (?:the )?(?:available|provided|authorized|retrieved) (?:context|evidence|information|sources?)|from (?:(?:the )?(?:available|provided|authorized|retrieved) (?:context|evidence|information|sources?)|what i (?:found|retrieved))|after (?:reviewing|checking|searching) (?:the )?(?:available |provided |authorized |onboarding )?(?:context|documents?|evidence|information|sources?)|i (?:found|retrieved) (?:the )?(?:retrieved )?(?:onboarding )?(?:context|information|sources?)|here(?:['’]s| is) (?:the answer|what you need to know)|the answer is|to answer (?:the|your) question|you asked|you(?: (?:want(?:ed)? to know|are asking)|['’]re asking)|your question is|the question (?:asks|is)|regarding\b|as for\b|when it comes to\b)/i;

const INTERNAL_STATE_PATTERNS = [
  /\bAi(?:Provider(?:Configuration|Request|Timeout)|CitationValidation|Output(?:Parse|Validation)|Retrieval|SourceResolution|WorkflowTimeout)Error\b/i,
  /^[ \t]*(?:#{1,6}[ \t]*)?(?:system|developer) prompt:\s*you are\b/im,
  /\b(?:retrieval|rag|(?:retrieved|provided) (?:context|information|sources?)|(?:retrieval|context) chunks?|context windows?)\b/i,
  /\b(?:(?:chunks?|embeddings?|context|evidence|sources?) (?:is |are |was |were )?(?:missing|unavailable|not available)|no (?:relevant |matching |authorized )?(?:context|evidence|information|sources?|chunks?|embeddings?) (?:was |were )?(?:available|found|retrieved))\b/i,
  /\b(?:i (?:could not|couldn't|cannot|can't|do not|don't) (?:(?:find|access|have access to) (?:enough )?(?:the )?(?:context|evidence|information|sources?)|(?:answer|provide)\b)|i(?:['’]m| am) unable to (?:answer|provide)\b|there (?:is not|isn't) (?:enough )?(?:context|evidence|information|sources?) (?:available )?to answer\b|not enough (?:context|evidence|information|sources?) (?:is |was )?available to answer\b)/i,
  /\b(?:ai|language|openai|deepseek) (?:model|provider) (?:is |was |returned |reported |encountered )?(?:an? )?(?:error|failure|failed|state|unavailable|timed out)\b/i,
  /\b(?:model|(?<!\b(?:benefits|insurance) )provider) (?:returned|reported|encountered) (?:an? )?(?:error|failure|failed|unavailable|timed out)\b/i,
  /\b(?:model|provider) request (?:returned |reported |encountered )?(?:an? )?(?:error|failure|failed|unavailable|timed out)\b/i,
  /\b(?:pars(?:e|er|ing) (?:is |was |returned |reported )?(?:an? )?(?:error|failure|failed)|citation (?:validation )?(?:error|failure|failed|invalid)|raw model output|stack trace)\b/i,
];

const SOURCE_NARRATION =
  /(?:^|\n)\s*(?:#{1,6}\s*)?(?:grounding\s+)?sources?\s*:|\b(?:grounding|retrieval) sources?\b|\b(?:source|evidence) summary\b/i;
const CITATION_MARKER = /\[\[?\d+(?:\s*,\s*\d+)*\]?\]/;
// This assistant has no authority to grant access, approve requests or reset credentials.
const ACTION_CLAIM =
  /(?:^|[.!?])[ \t]*I(?: (?:have|will|can)|['’](?:ve|ll))? (?:grant(?:ed)? you (?:(?:admin|administrator) )?access|approve(?:d)? your access request|reset your password)\b/im;

const COMPARISON_STOP_WORDS = new Set([
  'a',
  'an',
  'are',
  'can',
  'could',
  'do',
  'does',
  'for',
  'how',
  'i',
  'in',
  'is',
  'me',
  'my',
  'of',
  'please',
  'should',
  'the',
  'to',
  'we',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'you',
  'your',
]);

export function detectAssistantOutputViolation(
  content: string,
  userPrompt?: string,
): AssistantOutputViolation | undefined {
  const proseOpening = content
    .trimStart()
    .replace(/^(?:[#>*_`~-]+|\d+[.)])\s*/u, '')
    .trimStart();

  if (FORBIDDEN_OPENING.test(proseOpening)) return 'meta_opening';
  if (INTERNAL_STATE_PATTERNS.some((pattern) => pattern.test(content))) return 'internal_state';
  if (ACTION_CLAIM.test(proseOpening)) return 'unauthorized_action';
  if (SOURCE_NARRATION.test(content)) return 'source_narration';
  if (CITATION_MARKER.test(content)) return 'citation_marker';
  if (repeatsUserPrompt(proseOpening, userPrompt)) return 'question_restatement';
  return undefined;
}

export function canBeUncitedAssistantSegment(markdown: string): boolean {
  const content = markdown.trim();
  if (content.length > 240) return false;
  if (
    /^(?:hello|hi|hey|good (?:morning|afternoon|evening))[!.]?(?:\s+what can i help with\?)?$/i.test(
      content,
    )
  ) {
    return true;
  }
  // A trailing question cannot exempt a preceding statement. Allow initials such as U.S.
  if (/(?:[a-z]{2}\.|!)\s/.test(content)) return false;
  return /^(?:which|what|where|when|who|do|does|did|is|are|can|could|would|should)\b[^?\r\n]*\?$/i.test(
    content,
  );
}

function repeatsUserPrompt(content: string, userPrompt: string | undefined): boolean {
  if (!userPrompt?.trim()) return false;
  const normalizedContent = normalizeForComparison(content);
  const normalizedPrompt = normalizeForComparison(userPrompt);
  if (/^(?:good (?:morning|afternoon|evening)|hello|hey|hi)(?: there)?$/.test(normalizedPrompt)) {
    return false;
  }

  const promptWordCount = normalizedPrompt.split(' ').filter(Boolean).length;
  if (promptWordCount >= 2) {
    const startsWithPrompt = (text: string) =>
      text === normalizedPrompt || text.startsWith(normalizedPrompt + ' ');
    if (
      startsWithPrompt(normalizedContent) ||
      startsWithPrompt(normalizedContent.replace(/^user (?:request|prompt) /, ''))
    )
      return true;
  }

  const openingQuestion = content.match(/^[^?\r\n]{1,500}\?/u)?.[0];
  if (!openingQuestion) return false;
  const promptTerms = comparisonTerms(userPrompt);
  const openingTerms = comparisonTerms(openingQuestion);
  if (promptTerms.length < 2 || openingTerms.length < 2) return false;
  const matchedTerms = promptTerms.filter((promptTerm) =>
    openingTerms.some((openingTerm) => comparableTerm(promptTerm, openingTerm)),
  ).length;
  return matchedTerms >= 2 && matchedTerms / promptTerms.length >= 0.6;
}

function comparisonTerms(value: string): string[] {
  return [
    ...new Set(
      normalizeForComparison(value)
        .split(' ')
        .filter((term) => term.length > 1 && !COMPARISON_STOP_WORDS.has(term)),
    ),
  ];
}

function comparableTerm(left: string, right: string): boolean {
  return (
    left === right ||
    (Math.min(left.length, right.length) >= 4 && (left.startsWith(right) || right.startsWith(left)))
  );
}

function normalizeForComparison(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
}
