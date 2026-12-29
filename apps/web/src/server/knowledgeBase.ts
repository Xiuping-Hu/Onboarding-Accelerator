import type { SourceProvenance } from '@onboarding/shared';

export interface RetrievalResult extends SourceProvenance {
  score: number;
}

const seedKnowledge: SourceProvenance[] = [
  {
    id: 'welcome',
    title: 'Welcome',
    excerpt:
      'The onboarding assistant helps new teammates find people, process, and product context.',
    uri: 'kb://welcome',
    sourceType: 'knowledge_base',
  },
  {
    id: 'benefits',
    title: 'Benefits',
    excerpt: 'Benefits questions should link to the official HR knowledge base once connected.',
    uri: 'kb://benefits',
    sourceType: 'knowledge_base',
  },
  {
    id: 'first-week',
    title: 'First week checklist',
    excerpt:
      'In their first week, new hires should confirm account access, meet their manager, review team rituals, and complete required training.',
    uri: 'kb://first-week',
    sourceType: 'knowledge_base',
  },
  {
    id: 'product-context',
    title: 'Product context',
    excerpt:
      'Product onboarding should cover customer problems, core workflows, current roadmap themes, and the glossary used by the team.',
    uri: 'kb://product-context',
    sourceType: 'knowledge_base',
  },
  {
    id: 'engineering-setup',
    title: 'Engineering setup',
    excerpt:
      'Engineering onboarding includes local environment setup, repository access, deployment overview, and ownership boundaries.',
    uri: 'kb://engineering-setup',
    sourceType: 'knowledge_base',
  },
];

export function findSeedKnowledgeSource(sourceId: string): SourceProvenance | undefined {
  return seedKnowledge.find((source) => source.id === sourceId);
}

export function listSeedKnowledgeIds(): string[] {
  return seedKnowledge.map((source) => source.id);
}

const stopWords = new Set(
  'a an and are as at by can do find for from how i in is it my new of on once or questions should that the their this to what where which who with'.split(
    ' ',
  ),
);

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\bhuman resources\b/g, 'hr');
}

export async function retrieveKnowledge(question: string): Promise<RetrievalResult[]> {
  const normalizedQuestion = normalizeText(question);
  const terms = [...new Set(normalizedQuestion.split(' '))].filter(
    (term) => term && !stopWords.has(term),
  );
  if (!terms.length) return [];

  return seedKnowledge
    .flatMap((source) => {
      const words = new Set(normalizeText(`${source.title} ${source.excerpt}`).split(' '));
      const termMatches = terms.filter((term) => words.has(term)).length;
      if (!termMatches) return [];

      const titleMatch = ` ${normalizedQuestion} `.includes(` ${normalizeText(source.title)} `);
      const score = Math.min(0.95, (titleMatch ? 0.55 : 0.15) + termMatches * 0.12);

      return {
        ...source,
        score,
        confidence: score,
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}
