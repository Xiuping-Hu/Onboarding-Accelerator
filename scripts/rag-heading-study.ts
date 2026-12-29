import { isDeepStrictEqual } from 'node:util';
import type { SourceProvenance } from '@onboarding/shared';
import { mergeAndRerankSources } from '../apps/web/src/server/sourceMerger';

const modes = ['full', 'titleOnly', 'sectionOnly', 'neither'] as const;
type Mode = (typeof modes)[number];
type Headings = { title?: string; sourceTitle?: string; section?: string };
type Candidate = SourceProvenance & { score: number };
type Study = {
  questions: readonly [string, string];
  candidates: Candidate[];
  required: Partial<Record<Mode, number>>;
};

type Topic = { questions: Study['questions']; excerpt: string };
const vpn: Topic = {
  questions: ['How do I get VPN access?', 'Where can I get virtual private network access?'],
  excerpt: 'Connect using the VPN client for offsite access.',
};
const sso: Topic = {
  questions: ['How do I get SSO access?', 'Where can I get single sign on access?'],
  excerpt: 'Use your company email address for SSO access.',
};
const parking = 'Collect a parking pass at reception.';

function passage(id: string, score: number, excerpt: string, headings: Headings): Candidate {
  return {
    id,
    score,
    excerpt,
    sourceType: 'knowledge_base',
    title: headings.title ?? '',
    metadata: {
      sourceTitle: headings.sourceTitle ?? '',
      section: headings.section ?? '',
      documentKey: id === 'other' ? 'other' : 'guide',
      sectionKey: 'instructions',
      sourceVersionId: 'edition',
    },
  };
}

function pair(
  score: number,
  relevant: Headings,
  misleading: Headings,
  required: Study['required'],
  topic = vpn,
): Study {
  return {
    questions: topic.questions,
    required,
    candidates: [
      passage('other', 0.8, parking, misleading),
      passage('target', score, topic.excerpt, relevant),
    ],
  };
}

const first = { full: 1, titleOnly: 1, sectionOnly: 1, neither: 1 };
const second = { full: 2, titleOnly: 2, sectionOnly: 2, neither: 2 };
const titleBreaksTie = { full: 1, titleOnly: 1, sectionOnly: 2, neither: 2 };
const matching = { title: 'VPN access' };
const same = { title: 'VPN access', section: 'Account setup' };
const studies: Record<string, Study> = {
  title: pair(0.79, matching, {}, titleBreaksTie),
  sourceTitle: pair(0.79, { sourceTitle: 'Single sign on access' }, {}, titleBreaksTie, sso),
  section: pair(0.79, { section: 'VPN access' }, {}, { ...second, full: 1, sectionOnly: 1 }),
  combined: pair(0.77, { title: 'VPN', section: 'Access' }, {}, { ...second, full: 1 }),
  misleading: pair(0.81, {}, matching, first),
  wideMisleading: pair(0.85, {}, matching, first),
  wideRelevant: pair(0.75, matching, {}, second),
  duplicate: {
    questions: vpn.questions,
    required: first,
    candidates: [
      passage('copy', 0.78, '  ' + vpn.excerpt.replace(' ', '   '), same),
      passage('next', 0.8, 'Disconnect from the VPN when the session ends.', same),
      passage('target', 0.81, vpn.excerpt, same),
    ],
  },
};

function mask(candidate: Candidate, mode: Mode): Candidate {
  const keepTitle = mode === 'full' || mode === 'titleOnly';
  const keepSection = mode === 'full' || mode === 'sectionOnly';
  return {
    ...candidate,
    title: keepTitle ? candidate.title : '',
    metadata: {
      ...candidate.metadata,
      sourceTitle: keepTitle ? candidate.metadata?.sourceTitle : '',
      section: keepSection ? candidate.metadata?.section : '',
    },
  };
}

function study() {
  const summary = {
    candidateSets: Object.keys(studies).length,
    questions: 0,
    rankings: 0,
    top1: { full: 0, titleOnly: 0, sectionOnly: 0, neither: 0 },
    changes: { gains: 0, losses: 0, unchanged: 0 },
    paraphraseComparisons: 0,
    paraphraseDisagreements: 0,
    failedChecks: 0,
  };
  const rows = Object.fromEntries(
    Object.entries(studies).map(([id, item]) => {
      const { candidates, questions, required } = item;
      const rival = id === 'duplicate' ? 'next' : 'other';
      const expectedIds = [rival, 'target'];
      const scores = new Map(candidates.map((source) => [source.id, source.score]));
      const gap = Math.abs(scores.get('target')! - scores.get(rival)!);
      const orders = new Map<Mode, string[]>();
      let scoresPreserved = true;
      let membershipPreserved = true;
      let disagreements = 0;
      let losses = 0;
      let failedChecks = 0;

      function measure(query: string) {
        summary.questions++;
        const ranks = {} as Record<Mode, number | null>;
        for (const mode of modes) {
          const input = candidates.map((candidate) => mask(candidate, mode));
          const ranked = mergeAndRerankSources(input, [], input.length, query);
          const ids = ranked.map((source) => source.id);
          const position = ids.indexOf('target');
          ranks[mode] = position === -1 ? null : position + 1;
          summary.rankings++;
          if (position === 0) summary.top1[mode]++;
          if (required[mode] !== undefined && ranks[mode] !== required[mode]) failedChecks++;
          scoresPreserved &&= ranked.every((source) => scores.get(source.id) === source.score);
          membershipPreserved &&= isDeepStrictEqual([...ids].sort(), expectedIds);
          const original = orders.get(mode);
          if (original) {
            summary.paraphraseComparisons++;
            if (!isDeepStrictEqual(original, ids)) disagreements++;
          } else orders.set(mode, ids);
        }
        if (ranks.full === 1 && ranks.neither !== 1) summary.changes.gains++;
        else if (ranks.full !== 1 && ranks.neither === 1) {
          losses++;
          summary.changes.losses++;
        } else summary.changes.unchanged++;
        return ranks;
      }

      const ranks = measure(questions[0]);
      const paraphraseRanks = measure(questions[1]);
      failedChecks += disagreements + Number(!scoresPreserved) + Number(!membershipPreserved);
      summary.failedChecks += failedChecks;
      summary.paraphraseDisagreements += disagreements;
      return [
        id,
        {
          gap: Number(gap.toFixed(3)),
          candidates: candidates.length,
          retained: orders.get('full')!.length,
          ranks,
          paraphraseRanks,
          scoresPreserved,
          membershipPreserved,
          losses,
          failedChecks,
        },
      ];
    }),
  );
  return { summary, rows };
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--check')) {
  console.error('Usage: rag-heading-study.ts [--check]');
  process.exitCode = 2;
} else {
  try {
    const report = study();
    process.stdout.write(JSON.stringify(report) + '\n');
    if (args.includes('--check') && report.summary.failedChecks) process.exitCode = 1;
  } catch {
    console.error('Offline heading study failed.');
    process.exitCode = 2;
  }
}
