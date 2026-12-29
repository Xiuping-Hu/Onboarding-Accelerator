import type { SourceProvenance } from '@onboarding/shared';
import { requestTopics, retrievalConcepts, splitRequests } from './retrievalQuery';

const generalWords = new Set(['people', 'staff', 'team', 'office', 'department', 'company']);

function lexicalOnly(source: SourceProvenance) {
  const profile = source.metadata?.embeddingProfile;
  return (
    source.metadata?.retrievalTool === 'seed_knowledge' ||
    (typeof profile === 'string' && profile.startsWith('local:'))
  );
}

export function mergeAndRerankSources(
  knowledgeBaseSources: SourceProvenance[],
  webSources: SourceProvenance[],
  limit = 6,
  query = '',
): SourceProvenance[] {
  const requests = splitRequests(query).map(requestTopics);
  const evidence = new Map<SourceProvenance, Set<string>>();
  function coverage(source: SourceProvenance, topics: string[]) {
    let words = evidence.get(source);
    if (!words) {
      words = new Set(retrievalConcepts(headings(source) + ' ' + source.excerpt));
      evidence.set(source, words);
    }
    const hits = topics.filter((term) => words.has(term));
    // A name or department alone cannot establish a separate subject in the
    // question. A direct lookup of the department itself remains valid.
    if (hits.length === 1 && topics.length > 1) {
      const word = hits[0]!;
      if (word.length <= 3 || generalWords.has(word)) return 0;
      // Casing in the question must not change the outcome. A capitalized name
      // mentioned only in the body is weak evidence for a different subject.
      const mentioned = source.excerpt.match(/\p{Lu}\p{Ll}+/gu) ?? [];
      if (
        mentioned.some((name) => name.toLowerCase() === word) &&
        !retrievalConcepts(headings(source)).includes(word)
      )
        return 0;
    }
    return hits.length;
  }
  const byId = new Map<string, SourceProvenance>();

  for (const source of [...knowledgeBaseSources, ...webSources]) {
    if (!Number.isFinite(sourceWeight(source))) continue;
    if (requests.length && lexicalOnly(source) && !requests.some((part) => coverage(source, part)))
      continue;
    const existing = byId.get(source.id);
    if (!existing || sourceWeight(source) > sourceWeight(existing)) {
      byId.set(source.id, source);
    }
  }

  const terms = retrievalConcepts(query);
  const topics = new Set(requests.flat());
  const supported = new Map<string, number>();
  const candidates = [...byId.values()].map((source) => {
    const weight = sourceWeight(source);
    const body = new Set<string>();
    if (topics.size && source.sourceType === 'knowledge_base') {
      for (const term of retrievalConcepts(passageBody(source))) {
        if (!topics.has(term)) continue;
        body.add(term);
        supported.set(term, Math.max(weight, supported.get(term) ?? -Infinity));
      }
    }
    return { source, weight, body };
  });
  const sorted = candidates
    .map(({ source, weight, body }) => ({
      source,
      weight: weight + headingBonus(source, terms, body, supported),
    }))
    .sort((a, b) => b.weight - a.weight);
  const seen = new Set<string>();
  const ranked: SourceProvenance[] = [];
  for (const { source } of sorted) {
    const key = passageKey(source);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    ranked.push(source);
  }

  // Keep a slot for each explicit request inside the model's five-source window.
  const budget = Math.min(5, limit);
  if (requests.length > 1 && budget >= 2 && ranked.length > budget) {
    const required = new Set<SourceProvenance>();
    for (const [index, request] of requests.slice(0, 2).entries()) {
      const specific = request.filter((term) => !requests[1 - index]!.includes(term));
      if (!specific.length) continue;
      let match: SourceProvenance | undefined;
      let best = 0;
      for (const source of ranked) {
        if ((source.score ?? source.confidence ?? 0) <= 0) continue;
        const count = coverage(source, specific);
        if (count > best) {
          best = count;
          match = source;
        }
      }
      if (match) required.add(match);
    }
    // Select all protected matches at once, preserving score order inside both groups.
    const window = new Set(required);
    for (const source of ranked) {
      if (window.size >= budget) break;
      window.add(source);
    }
    return [
      ...ranked.filter((source) => window.has(source)),
      ...ranked.filter((source) => !window.has(source)),
    ].slice(0, limit);
  }
  return ranked.slice(0, limit);
}

function headings(source: SourceProvenance): string {
  return [source.title, source.metadata?.sourceTitle, source.metadata?.section].join(' ');
}

// Ingested chunks can repeat their breadcrumb in the first paragraph.
// Counting that prefix as a second match would let a heading confirm itself.
function passageBody(source: SourceProvenance) {
  const boundary = /\r?\n\r?\n/.exec(source.excerpt);
  if (!boundary) return source.excerpt;
  const prefix = source.excerpt.slice(0, boundary.index).trim();
  const section = source.metadata?.section;
  for (const title of [source.title, source.metadata?.sourceTitle]) {
    const label = [title, section].filter(Boolean).join(' > ');
    if (prefix === title || prefix === label || label.endsWith(' > ' + prefix)) {
      return source.excerpt.slice(boundary.index + boundary[0].length);
    }
  }
  return source.excerpt;
}

function headingBonus(
  source: SourceProvenance,
  terms: string[],
  body: Set<string>,
  supported: Map<string, number>,
): number {
  if (!terms.length || source.sourceType !== 'knowledge_base') return 0;
  const words = new Set(retrievalConcepts(headings(source)));
  // Keep a title-only signal when the alternatives are equally indirect.
  // Do not let it displace a stronger direct match for that same subject.
  if (
    !body.size &&
    terms.some(
      (term) => words.has(term) && (supported.get(term) ?? -Infinity) >= sourceWeight(source),
    )
  )
    return 0;
  // Preserve the original similarity score for diagnostics and limit the effect to close matches.
  return 0.04 * (terms.filter((term) => words.has(term)).length / terms.length);
}

function passageKey(source: SourceProvenance): string | undefined {
  const meta = source.metadata;
  if (!meta?.documentKey || !meta.sectionKey) return undefined;
  return JSON.stringify([
    source.sourceType,
    meta.accessScope,
    meta.rootSourceId ?? meta.sourceId,
    meta.documentKey,
    meta.sourceVersionId ?? meta.version,
    meta.sectionKey,
    meta.contentHash ?? source.excerpt.trim().replace(/\s+/g, ' '),
  ]);
}

function sourceWeight(source: SourceProvenance): number {
  const retrievalScore = source.score ?? source.confidence ?? 0;
  const knowledgeBaseBoost = source.sourceType === 'knowledge_base' ? 0.2 : 0;

  return retrievalScore + knowledgeBaseBoost;
}
