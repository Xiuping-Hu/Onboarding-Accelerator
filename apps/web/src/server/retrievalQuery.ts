// Use a complementary query instead of replacing the user's original wording.
const terminology = new Map([
  ['hr', 'human resources'],
  ['sso', 'single sign on'],
  ['mfa', 'multi factor authentication'],
  ['pto', 'paid time off'],
  ['vpn', 'virtual private network'],
  ['IT', 'information technology'],
]);

const filler = new Set(
  'about after and are can could did does for from get has how into new our please should that the their this what when where which who why with would'.split(
    ' ',
  ),
);

const requestWords = new Set(
  'activate connect contact enable find guidance help learn look request set use'.split(' '),
);
const lookupModifiers = new Set(
  'access assistance configure department desk details directory information office setup support team'.split(
    ' ',
  ),
);

function significant(term: string) {
  return (term.length > 2 || terminology.has(term)) && !filler.has(term);
}

// Collapse a phrase before removing short words such as "on" in "single sign on".
// Only uppercase IT names the department. "It" and "it" remain pronouns.
export function retrievalConcepts(text: string, expanded?: Set<string>): string[] {
  const words = (text.match(/[\p{L}\p{N}]+/gu) ?? []).map((word) =>
    word === 'IT' ? word : word.toLowerCase(),
  );
  let normalized = ' ' + words.join(' ') + ' ';
  for (const [abbreviation, phrase] of terminology) {
    const full = ' ' + phrase + ' ';
    // Adjacent occurrences share a space, so the first pass can skip every other one.
    while (normalized.includes(full)) {
      normalized = normalized.replaceAll(full, ' ' + abbreviation + ' ');
      expanded?.add(abbreviation);
    }
  }
  return [...new Set(normalized.split(' ').filter(significant))];
}

// The local index matches individual lowercase tokens. Include both spellings
// within a single lookup, including when both subquery slots are already in use.
export function retrievalTerms(text: string): string[] {
  const terms = retrievalConcepts(text).flatMap((term) => [
    term.toLowerCase(),
    ...(terminology.get(term)?.split(' ').filter(significant) ?? []),
  ]);
  return [...new Set(terms)];
}

// A generic setup guide cannot answer a named lookup such as "VPN setup".
// Keep the modifiers in the search input and use the subjects to check evidence.
export function requestTopics(text: string): string[] {
  const terms = retrievalConcepts(text);
  const named = terms.some((term) => terminology.has(term));
  const topics = terms.filter(
    (term) => !requestWords.has(term) && !(named && lookupModifiers.has(term)),
  );
  return topics.length ? topics : terms;
}

export function splitRequests(query: string): string[] {
  return query
    .split(
      /[?？;；\n]+|(?:,?\s+(?:and|also)\s+|,\s*)(?=(?:how|where|when|who|what|which|why|can|could|do|does|is|are|should)\b)/iu,
    )
    .map((part) => part.trim().replace(/^(?:and|also)\s+/i, ''))
    .filter(Boolean);
}

function complementaryQuery(question: string): string {
  const expanded = new Set<string>();
  return retrievalConcepts(question, expanded)
    .slice(0, 12)
    .map((term) => (expanded.has(term) ? term : (terminology.get(term) ?? term)))
    .join(' ');
}

export function buildRetrievalQueries(query: string): string[] {
  const original = query.trim();
  const parts = splitRequests(original);
  // One full query always reaches the retriever, even for longer compound requests.
  const alternatives = parts.length > 1 ? parts.slice(0, 2) : [complementaryQuery(original)];
  const seen = new Set([original.toLowerCase()]);
  const queries = [original];
  for (const alternative of alternatives) {
    const key = alternative.toLowerCase();
    if (key && !seen.has(key)) {
      seen.add(key);
      queries.push(alternative);
    }
  }
  return queries;
}
