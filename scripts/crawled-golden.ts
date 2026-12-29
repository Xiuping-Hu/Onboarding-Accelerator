import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { PrismaClient } from '@/generated/prisma/client';
import { localHashEmbeddingProfile as profile } from '@/server/embeddingProfile';
import { LocalHashEmbeddingService } from '@/server/embeddingService';
import { RagService } from '@/server/modules/rag/rag.service';
import { withTestDatabase } from '@/server/modules/rag-ingestion/fixtures/ingestion';
import { PgvectorKnowledgeBase } from '@/server/pgvectorKnowledgeBase';
import { RagIngestionService } from '@/server/ragIngestion/ingestionService';
import { SourceLinkService } from '@/server/sourceLinkService';
import { DisabledWebSearchProvider } from '@/server/webSearchProvider';

const fixtures = new URL('./fixtures/crawled-golden/', import.meta.url);
const origin = 'https://guide.fixture.test';
// Only these literal filenames can reach readFile. Each pin covers the extracted
// document and its source identity rather than a random publication UUID.
const pins = {
  arrival: '1860c93fee66646d63834ab81066fadacbb5c4f1a2a7587b3e1fb9f970d5699b',
  accounts: 'e50ced50d1dd3682ee85a349480456c1746a86c7d62d0b1ebb86cdcd72c97af0',
  travel: '7eef27fd37a425e7e396db41459cfe0cab599fb39a7f3a2a459688ff9a52d465',
  equipment: '413602d7aae4038caeef7a4ec9b3620567eb75403103640e49c602e8ab42b03e',
  'equipment-revised': 'ce1c50b585651dff961a99d36f7ca591872c7e8011a99e8cf75514732aae8fd0',
  leads: '36886a2d94cb112f5e0af225a78742f64ccd6c3e136ff298b0940898631103d4',
};
type Edition = keyof typeof pins;
const initial = ['arrival', 'accounts', 'travel', 'equipment', 'leads'] as const;
const phases = ['initial', 'revised', 'withdrawn'] as const;
const key = z.string().regex(/^[a-z][a-z0-9-]*$/);
const text = z.string().trim().min(1);
const base = z.object({ id: key, phase: z.enum(phases).default('initial') }).strict();
const label = z.discriminatedUnion('expect', [
  base.extend({
    expect: z.literal('hit'),
    question: text,
    edition: z.enum([...initial, 'equipment-revised']),
    reader: z.enum(['staff', 'lead']).default('staff'),
    sectionKey: key,
    answer: text,
  }),
  base.extend({ expect: z.literal('empty'), question: text }),
  base.extend({ expect: z.enum(['restricted', 'withdrawn', 'superseded']), ref: key }),
  base.extend({ expect: z.literal('wrong-version'), ref: key, versionFrom: key }),
]);
type Label = z.infer<typeof label>;
type Passage = {
  sourceId: string;
  manifestHash: string;
  sectionKey: string;
  logicalChunkId: string;
  sourceVersionId: string;
  id: string;
  excerpt: string;
  scope: string;
};

class CheckFailed extends Error {}
function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new CheckFailed(reason);
}

export function parseTruth(input: string) {
  const rows = input
    .trim()
    .split('\n')
    .map((line) => label.parse(JSON.parse(line)));
  check(new Set(rows.map((row) => row.id)).size === rows.length, 'Duplicate case ID');
  return rows;
}

function pageFor(edition: Edition) {
  return edition === 'equipment-revised' ? 'equipment' : edition;
}

async function collect(db: PrismaClient, service: RagIngestionService, edition: Edition) {
  const page = pageFor(edition);
  const sourceId = 'guide-' + page;
  const scope = page === 'leads' ? 'leads' : 'staff';
  const uri = origin + '/' + page;
  const html = await readFile(new URL(edition + '.html', fixtures), 'utf8');
  const report = await service.ingest(
    {
      id: sourceId,
      title: 'Guide to ' + page,
      uri,
      owner: 'Fixture',
      kind: 'website',
      enabled: true,
      accessScope: scope,
      website: {
        allowedOrigins: [origin],
        allowedPaths: ['/' + page],
        maxRedirects: 0,
        maxPageBytes: 8192,
      },
    },
    false,
    {
      connectorOptions: {
        resolveHostname: async (hostname) => {
          check(hostname === new URL(uri).hostname, 'Unexpected hostname');
          return ['203.0.113.10'];
        },
        fetch: async (url, init) => {
          check(
            String(url) === uri && (init?.method ?? 'GET') === 'GET' && init?.redirect === 'manual',
            'Unexpected request',
          );
          return new Response(html, { headers: { 'content-type': 'text/html' } });
        },
      },
    },
  );
  const { sourceVersionId, manifestHash } = report;
  check(
    report.status === 'indexed' && sourceVersionId && report.documentCount === 1,
    edition + ' ingestion failed',
  );
  check(manifestHash === pins[edition], edition + ' manifest drift');
  const rows = await db.knowledgeChunk.findMany({
    where: { sourceId, sourceVersionId, embeddingProfile: profile },
    select: { id: true, metadata: true, excerpt: true },
  });
  check(rows.length > 0 && rows.length === report.chunkCount, edition + ' chunk count');
  return rows.map(({ id, metadata, excerpt }): Passage => {
    const meta = z
      .object({
        sectionKey: key,
        logicalChunkId: text,
        version: z.literal(manifestHash),
        sourceId: z.literal(sourceId),
        accessScope: z.literal(scope),
      })
      .parse(metadata);
    check(id === sourceVersionId + ':' + meta.logicalChunkId, edition + ' chunk identity');
    return {
      sourceId,
      manifestHash,
      sourceVersionId,
      scope,
      id,
      excerpt,
      sectionKey: meta.sectionKey,
      logicalChunkId: meta.logicalChunkId,
    };
  });
}

function scopes(reader: string) {
  return reader === 'lead' ? ['staff', 'leads'] : ['staff'];
}

export function pinHit(row: Extract<Label, { expect: 'hit' }>, current: Passage[]) {
  const matches = current.filter(
    (passage) =>
      passage.sourceId === 'guide-' + pageFor(row.edition) && passage.sectionKey === row.sectionKey,
  );
  const [target] = matches;
  check(
    matches.length === 1 &&
      target &&
      target.manifestHash === pins[row.edition] &&
      scopes(row.reader).includes(target.scope),
    row.id + ' unavailable or ambiguous section',
  );
  check(target.excerpt.includes(row.answer), row.id + ' answer missing from section');
  return target;
}

async function verify(
  rag: RagService,
  links: SourceLinkService,
  current: Passage[],
  row: Label,
  question: string,
  target?: Passage,
  versionFrom?: Passage,
) {
  const reader = row.expect === 'hit' ? row.reader : 'staff';
  const allowed = scopes(reader);
  if (row.expect !== 'superseded' && row.expect !== 'wrong-version') {
    const result = await rag.retrieve(question, {
      allowedAccessScopes: allowed,
      webSearchEnabled: false,
    });
    const vector = result.agent?.steps.filter((step) => step.tool === 'vector_knowledge');
    check(
      vector?.length && vector.every((step) => step.status === 'completed'),
      row.id + ' vector lookup failed',
    );
    check(!result.webSources.length, row.id + ' unexpected web result');
    for (const source of [...result.knowledgeBaseSources, ...result.sources]) {
      const passage = current.find((item) => item.id === source.id);
      check(
        passage &&
          allowed.includes(passage.scope) &&
          passage.excerpt === source.excerpt &&
          source.metadata?.sourceVersionId === passage.sourceVersionId &&
          source.metadata?.sourceId === passage.sourceId &&
          source.metadata?.sectionKey === passage.sectionKey,
        row.id + ' stale or unauthorized result',
      );
    }
    if (row.expect === 'hit') {
      check(target && result.sources[0]?.id === target.id, row.id + ' unexpected first result');
    } else {
      check(
        !result.sources.length && !result.knowledgeBaseSources.length,
        row.id + ' expected no evidence',
      );
    }
  }
  if (!target) return;
  const expected = {
    sourceVersionId: (versionFrom ?? target).sourceVersionId,
    sectionKey: target.sectionKey,
  };
  // Check both the exact citation and a root link that could rebind on refresh.
  for (const id of [target.id, target.sourceId]) {
    const opened = await links.resolveSource(id, reader, expected);
    check(
      row.expect === 'hit'
        ? opened?.id === target.id && opened.excerpt === target.excerpt
        : opened === null,
      row.id + ' incorrect link resolution',
    );
  }
}

async function replay(db: PrismaClient, truth: Label[], evaluate: boolean) {
  const embeddings = new LocalHashEmbeddingService();
  const service = new RagIngestionService(db, embeddings, {}, scopes('lead'), profile);
  const index = new PgvectorKnowledgeBase(db, embeddings, 5, scopes('staff'), profile);
  const rag = new RagService(new DisabledWebSearchProvider(), [], index, false);
  const links = new SourceLinkService(rag, async (reader) => scopes(reader));
  const controls = new Map<string, { question: string; passage: Passage }>();
  const pages = new Map<string, Passage[]>();
  const rows = [];
  const outcomes: Record<string, number> = {};
  let chunks = 0;
  let editions = 0;
  for (const phase of phases) {
    const files: Edition[] =
      phase === 'initial' ? [...initial] : phase === 'revised' ? ['equipment-revised'] : [];
    for (const file of files) {
      const passages = await collect(db, service, file);
      pages.set(passages[0]!.sourceId, passages);
      editions++;
      chunks += passages.length;
    }
    if (phase === 'withdrawn') {
      await db.knowledgeSource.update({ where: { id: 'guide-travel' }, data: { enabled: false } });
      pages.delete('guide-travel');
    }
    const current = [...pages.values()].flat();
    for (const row of truth.filter((item) => item.phase === phase)) {
      let target: Passage | undefined;
      let versionFrom: Passage | undefined;
      let question: string;
      if (row.expect === 'hit') {
        // Construct gold from fixed labels and the indexed passages, never from the ranking.
        target = pinHit(row, current);
        controls.set(row.id, { question: row.question, passage: target });
        question = row.question;
        const { sourceId, manifestHash, sectionKey, logicalChunkId } = target;
        rows.push({ ...row, sourceId, manifestHash, sectionKey, logicalChunkId });
      } else if (row.expect === 'empty') {
        question = row.question;
        rows.push({ ...row, reader: 'staff' });
      } else {
        const control = controls.get(row.ref);
        check(control, row.id + ' missing positive control');
        question = control.question;
        target = control.passage;
        if (row.expect === 'wrong-version') {
          versionFrom = controls.get(row.versionFrom)?.passage;
          check(
            current.includes(target) &&
              versionFrom &&
              versionFrom.sourceVersionId !== target.sourceVersionId,
            row.id + ' invalid version control',
          );
        } else if (row.expect === 'superseded') {
          check(
            !current.includes(target) && pages.has(target.sourceId),
            row.id + ' missing replacement',
          );
        } else if (row.expect === 'withdrawn') {
          check(!pages.has(target.sourceId), row.id + ' source still enabled');
        } else {
          check(
            current.includes(target) && target.scope === 'leads',
            row.id + ' invalid restriction',
          );
        }
        rows.push({ ...row, reader: 'staff', question });
      }
      if (evaluate) await verify(rag, links, current, row, question, target, versionFrom);
      outcomes[row.expect] = (outcomes[row.expect] ?? 0) + 1;
    }
  }
  check(
    new Set([...controls.values()].map(({ passage }) => passage.id)).size === chunks,
    'Missing passage control',
  );
  const jsonl = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  const sha256 = createHash('sha256').update(jsonl).digest('hex');
  return evaluate
    ? JSON.stringify({
        sources: initial.length,
        editions,
        chunks,
        cases: rows.length,
        outcomes,
        sha256,
      }) + '\n'
    : jsonl;
}

async function main(args: string[]) {
  check(
    args.length === 1 && (args[0] === '--check' || args[0] === '--jsonl'),
    'Usage: crawled-golden --check | --jsonl',
  );
  const truth = parseTruth(await readFile(new URL('truth.jsonl', fixtures), 'utf8'));
  let output = '';
  await withTestDatabase(async (db) => {
    output = await replay(db, truth, args[0] === '--check');
  });
  process.stdout.write(output);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(
      error instanceof CheckFailed
        ? error.message
        : 'Offline fixture validation or ingestion failed.',
    );
    process.exitCode = 1;
  });
}
