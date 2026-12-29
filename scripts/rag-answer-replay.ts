import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AskResponse } from '@onboarding/shared';
import { z } from 'zod';
import { UNSUPPORTED_INFORMATION_RESPONSE } from '@/lib/assistantResponsePolicy';
import type { AnswerProvider, AnswerResult } from '@/server/core/ports/answerProvider';
import { localHashEmbeddingProfile } from '@/server/embeddingProfile';
import { LocalHashEmbeddingService } from '@/server/embeddingService';
import { NoopLogService } from '@/server/logService';
import { AskService } from '@/server/modules/ask/ask.service';
import { RagService } from '@/server/modules/rag/rag.service';
import { PgvectorKnowledgeBase } from '@/server/pgvectorKnowledgeBase';
import { splitRequests } from '@/server/retrievalQuery';
import { SourceLinkService } from '@/server/sourceLinkService';
import { DisabledWebSearchProvider } from '@/server/webSearchProvider';
import { publish, withVectorFixture } from './rag-evaluate-vector';

type Dataset = 'retrieval' | 'vector';
const questionRow = z.object({
  id: z.string().min(1),
  input: z.object({ question: z.string().min(1) }),
});
type Candidate = { dataset: Dataset; id: string; question: string; answer: AnswerResult };

// The fixture chunker prepends its heading as a separate paragraph. Extract only
// the final body paragraph, never text from titles, metadata or the question.
function body(excerpt: string) {
  return excerpt
    .split(/\r?\n\r?\n/)
    .at(-1)!
    .trim();
}

export function offlineAnswers(limit: 1 | 2): AnswerProvider {
  return {
    async answer({ sources }) {
      const citationSegments = sources.slice(0, limit).flatMap(({ excerpt, id }) => {
        const markdown = body(excerpt);
        return markdown ? [{ markdown, sourceIds: [id] }] : [];
      });
      if (!citationSegments.length) return { kind: 'unsupported', subject: 'information' };
      return {
        kind: 'answered',
        content: citationSegments.map(({ markdown }) => markdown).join('\n\n'),
        citationSegments,
      };
    },
  };
}

// Resolve physical IDs only after AskService has validated and delivered the answer.
export function toCandidate(reply: AskResponse, dataset: Dataset): AnswerResult {
  const segments = reply.citationSegments ?? [];
  if (!segments.length) {
    if (reply.answer !== UNSUPPORTED_INFORMATION_RESPONSE || reply.sources.length)
      throw new Error();
    return { kind: 'unsupported', subject: 'information' };
  }
  const cited = new Map(reply.sources.map((source) => [source.id, source]));
  if (segments.length !== reply.sources.length) throw new Error();
  const citationSegments = segments.map(({ markdown, sourceIds }) => {
    const source = sourceIds.length === 1 && cited.get(sourceIds[0]!);
    if (!source || !markdown || body(source.excerpt) !== markdown) throw new Error();
    cited.delete(source.id);
    const key = dataset === 'vector' ? source.metadata?.documentKey : source.id;
    if (typeof key !== 'string' || !key) throw new Error();
    return { markdown, sourceIds: [key] };
  });
  return { kind: 'answered', content: reply.answer, citationSegments };
}

async function ask(rag: RagService, question: string, scopes: string[], dataset: Dataset) {
  const resolve = async () => scopes;
  let failed = false;
  const logs = new (class extends NoopLogService {
    override async recordAiFailure() {
      failed = true;
    }
  })();
  const service = new AskService(
    rag,
    offlineAnswers(splitRequests(question).length > 1 ? 2 : 1),
    logs,
    resolve,
    new SourceLinkService(rag, resolve),
  );
  const reply = await service.ask({ question, webSearchEnabled: false }, 'offline-reader');
  if (failed) throw new Error();
  return toCandidate(reply, dataset);
}

async function replay() {
  const rows: Candidate[] = [];
  const seed = new RagService(new DisabledWebSearchProvider());
  const file = new URL('./fixtures/onboarding-retrieval.jsonl', import.meta.url);
  for (const line of readFileSync(file, 'utf8').trim().split(/\r?\n/)) {
    const {
      id,
      input: { question },
    } = questionRow.parse(JSON.parse(line));
    const answer = await ask(seed, question, ['all_users'], 'retrieval');
    rows.push({ dataset: 'retrieval', id, question, answer });
  }

  await withVectorFixture(async (db, documents, examples) => {
    const embeddings = new LocalHashEmbeddingService();
    const vectors = new PgvectorKnowledgeBase(
      db,
      embeddings,
      5,
      ['all_users'],
      localHashEmbeddingProfile,
    );
    const rag = new RagService(new DisabledWebSearchProvider(), [], vectors, false);
    await publish(db, embeddings, documents, 'managers', 'initial');
    let edition: string | undefined;
    for (const {
      id,
      input: { question },
      metadata: { audience, edition: next },
    } of examples) {
      if (next !== edition) {
        await publish(db, embeddings, documents, 'all_users', next);
        edition = next;
      }
      const scopes = audience === 'managers' ? ['all_users', 'managers'] : ['all_users'];
      const answer = await ask(rag, question, scopes, 'vector');
      rows.push({ dataset: 'vector', id, question, answer });
    }
  }, false);
  return rows;
}

const count = z.number().int().nonnegative();
const coverage = z.object({
  mode: z.literal('candidate'),
  cases: count,
  passed: count,
  noEvidence: count,
  parts: count,
  covered: count,
  failures: z.array(
    z.object({
      id: z.string().regex(/^[rv]\d{3}$/),
      reason: z.enum([
        'off_topic',
        'missing_part',
        'missing_citation',
        'wrong_citation',
        'unmatched_claim',
        'unsupported_claim',
        'wrong_refusal',
      ]),
    }),
  ),
});

function measure(rows: Candidate[]) {
  const evaluator = fileURLToPath(new URL('./rag-evaluate-answers.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', 'tsx', evaluator, '--stdin', '--check'], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    input: JSON.stringify(rows),
    timeout: 15000,
  });
  if (result.status !== 0 && result.status !== 1) throw new Error();
  const report = coverage.parse(JSON.parse(result.stdout));
  const failed = new Set(report.failures.map((issue) => issue.id));
  if (
    report.cases !== rows.length ||
    report.passed + failed.size !== report.cases ||
    result.status !== Number(failed.size > 0)
  )
    throw new Error();
  const failures: Record<string, number> = {};
  for (const { reason } of report.failures) failures[reason] = (failures[reason] ?? 0) + 1;
  const referrals = rows.filter(({ answer }) => answer.kind === 'unsupported').length;
  const passed = (dataset: Dataset) =>
    rows.filter((row) => row.dataset === dataset).length -
    [...failed].filter((id) => id.startsWith(dataset.charAt(0))).length;
  return {
    cases: report.cases,
    seedPassed: passed('retrieval'),
    vectorPassed: passed('vector'),
    passed: report.passed,
    answered: rows.length - referrals,
    referrals,
    noEvidence: report.noEvidence,
    noEvidencePassed:
      report.noEvidence - (failures.unsupported_claim ?? 0) - (failures.wrong_refusal ?? 0),
    parts: report.parts,
    covered: report.covered,
    failures,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== '--check')) throw new Error();
    const summary = measure(await replay());
    process.stdout.write(JSON.stringify(summary) + '\n');
    if (args.includes('--check') && summary.passed !== summary.cases) process.exitCode = 1;
  } catch {
    console.error('Offline answer replay failed. Only --check is supported.');
    process.exitCode = 2;
  }
}
