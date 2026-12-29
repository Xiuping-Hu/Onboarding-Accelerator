import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { Prisma } from '@/generated/prisma/client';
import { localHashEmbeddingProfile } from '@/server/embeddingProfile';
import { LocalHashEmbeddingService } from '@/server/embeddingService';
import { createPrismaClient } from '@/server/infrastructure/prisma/prismaClient';
import { RagService } from '@/server/modules/rag/rag.service';
import { PgvectorKnowledgeBase } from '@/server/pgvectorKnowledgeBase';
import { buildCanonicalManifest } from '@/server/ragIngestion/canonicalManifest';
import { chunkDocument } from '@/server/ragIngestion/chunker';
import {
  embedKnowledgeChunks,
  writeKnowledgeChunks,
} from '@/server/ragIngestion/knowledgeChunkWriter';
import {
  publishSourceVersion,
  stageSourceVersion,
} from '@/server/ragIngestion/sourceVersionWriter';
import { withMigratedDatabase } from '@/server/testing/migratedDatabase';
import { DisabledWebSearchProvider } from '@/server/webSearchProvider';

const id = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9_-]{0,79}$/i);
const required = z.string().trim().min(1);
const audience = z.enum(['all_users', 'managers']).default('all_users');
const edition = z.enum(['initial', 'updated']);
const material = z.object({
  id,
  title: required,
  text: required,
  audience,
  edition: edition.optional(),
});
const example = z.object({
  id,
  input: z.object({ question: required }),
  expectedOutput: required,
  metadata: z.object({
    expectedIds: z
      .string()
      .transform((text) => (text ? text.split(',') : []))
      .pipe(z.array(id)),
    audience,
    edition: edition.default('initial'),
  }),
});
export type Database = ReturnType<typeof createPrismaClient>;
export type Material = z.infer<typeof material>;
export type Example = z.infer<typeof example>;
export class InvalidInput extends Error {}

function parseLines<T extends { id: string }>(
  jsonl: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
): T[] {
  const seen = new Set<string>();
  return jsonl
    .replace(/^\uFEFF/, '')
    .trimEnd()
    .split(/\r?\n/)
    .map((line, index) => {
      try {
        const row = schema.parse(JSON.parse(line));
        if (seen.has(row.id)) throw new Error();
        seen.add(row.id);
        return row;
      } catch {
        throw new InvalidInput(`Invalid or repeated vector fixture on line ${index + 1}.`);
      }
    });
}

export async function publish(
  db: Database,
  embeddings: LocalHashEmbeddingService,
  documents: Material[],
  accessScope: Material['audience'],
  snapshot: Example['metadata']['edition'],
) {
  const source = {
    id: `offline-${accessScope}`,
    uri: `kb://offline/${accessScope}`,
    kind: 'document' as const,
    owner: 'Synthetic training set',
    accessScope,
  };
  const manifest = buildCanonicalManifest(
    documents
      .filter((doc) => doc.audience === accessScope && (!doc.edition || doc.edition === snapshot))
      .map((doc) => ({
        source,
        title: doc.title,
        text: doc.text,
        documentKey: doc.id,
        canonicalUri: `${source.uri}/${doc.id}`,
        updatedAt: snapshot === 'initial' ? '2026-12-18T00:00:00Z' : '2026-12-24T00:00:00Z',
      })),
  );
  const version = await stageSourceVersion(db, source, manifest);
  const chunks = manifest.documents.flatMap((doc) => chunkDocument(doc));
  await writeKnowledgeChunks(
    db,
    localHashEmbeddingProfile,
    source.id,
    await embedKnowledgeChunks(embeddings, chunks, { concurrency: 2 }),
    version,
  );
  await publishSourceVersion(db, source.id, version, { fixture: true });
}

// Ground truth labels must never determine which documents the index contains.
export async function visibleIndex(db: Database, scopes: string[]) {
  const rows = await db.$queryRaw<Array<{ id: string; document: string }>>(Prisma.sql`
    select c.id, c.metadata->>'documentKey' as document
      from knowledge_chunks c
      join knowledge_sources s on s.id = c.source_id and s.current_version_id = c.source_version_id
      join knowledge_source_versions v on v.id = s.current_version_id and v.source_id = s.id
     where s.enabled and v.status = 'published'
       and c.embedding_profile = ${localHashEmbeddingProfile}
       and s.access_scope in (${Prisma.join(scopes)})
       and coalesce(c.metadata->>'accessScope', s.access_scope) in (${Prisma.join(scopes)})
     order by document, c.id`);
  return new Map(rows.map((row) => [row.id, row.document]));
}

async function replay(db: Database, documents: Material[], examples: Example[]) {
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
  let snapshot: Example['metadata']['edition'] | undefined;
  const rows = [];
  for (const { id, input, metadata } of examples) {
    if (snapshot !== metadata.edition) {
      snapshot = metadata.edition;
      await publish(db, embeddings, documents, 'all_users', snapshot);
    }
    const scopes = metadata.audience === 'managers' ? ['all_users', 'managers'] : ['all_users'];
    const index = await visibleIndex(db, scopes);
    const lookup = async (repeat = false) => {
      const result = await rag.retrieve(input.question, {
        webSearchEnabled: false,
        allowedAccessScopes: scopes,
      });
      if (result.agent?.steps.some((step) => step.status === 'failed'))
        throw new Error('Retrieval failed');
      if (repeat && result.sources.length && !result.agent?.steps.some((step) => step.cacheHit)) {
        throw new Error('Expected a validated warm lookup');
      }
      return result.sources.map((source) => {
        const key = index.get(source.id);
        if (!key || key !== source.metadata?.documentKey) throw new Error('Unexpected source');
        return key;
      });
    };
    const rankedIds = [...new Set(await lookup())];
    const repeatedIds = [...new Set(await lookup(true))];
    if (JSON.stringify(rankedIds) !== JSON.stringify(repeatedIds))
      throw new Error('Unstable ranking');
    rows.push({
      id,
      expectedIds: metadata.expectedIds,
      rankedIds,
      indexedIds: [...new Set(index.values())],
    });
  }
  return rows;
}

export async function withVectorFixture<T>(
  run: (db: Database, documents: Material[], examples: Example[]) => Promise<T>,
  fromStdin: boolean,
) {
  const documents = parseLines(
    readFileSync(new URL('./fixtures/onboarding-vector-documents.jsonl', import.meta.url), 'utf8'),
    material,
  );
  const examples = parseLines(
    readFileSync(
      fromStdin ? 0 : new URL('./fixtures/onboarding-vector.jsonl', import.meta.url),
      'utf8',
    ),
    example,
  );
  return withMigratedDatabase(async (connectionString) => {
    const endpoint = new URL(connectionString);
    if (endpoint.hostname !== '127.0.0.1' || !endpoint.port)
      throw new Error('Expected a temporary loopback database');
    const db = createPrismaClient({ connectionString, max: 2 });
    try {
      return await run(db, documents, examples);
    } finally {
      await db.$disconnect();
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== '--stdin')) {
      throw new InvalidInput('Usage: npm run rag:evaluate:vector -- [--stdin]');
    }
    const rows = await withVectorFixture(replay, args.length > 0);
    process.stdout.write(JSON.stringify(rows) + '\n');
  } catch (error) {
    console.error(error instanceof InvalidInput ? error.message : 'Offline vector replay failed.');
    process.exitCode = 1;
  }
}
