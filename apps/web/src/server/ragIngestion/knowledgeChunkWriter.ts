import { Prisma } from '@/generated/prisma/client';
import type { EmbeddingProvider } from '../embeddingService';
import type { PrismaDatabase, PrismaTransaction } from '../infrastructure/prisma/prismaTypes';
import { formatVector } from '../pgvectorKnowledgeBase';
import { createIngestionBudget, type IngestionBudget } from './ingestionBudget';
import type { IngestionChunk } from './types';

export async function writeKnowledgeChunks(
  db: PrismaDatabase,
  embeddingProfile: string,
  rootSourceId: string,
  chunks: EmbeddedKnowledgeChunk[],
  sourceVersionId?: string,
  budget = createIngestionBudget(),
): Promise<void> {
  budget?.checkChunks(chunks.length);
  if (sourceVersionId === undefined) {
    const replace = (transaction: PrismaTransaction) =>
      replaceLegacySnapshot(transaction, embeddingProfile, rootSourceId, chunks, budget);
    if ('$transaction' in db) return db.$transaction(replace, { timeout: 60_000 });
    return replace(db);
  }
  if (!sourceVersionId.trim()) throw new Error('A source version ID cannot be empty.');
  const ambiguous = ambiguousSectionKeys(chunks);
  for (const { chunk, embedding } of chunks) {
    budget?.checkTime();
    const metadata = JSON.stringify({
      ...chunk.metadata,
      embeddingProfile,
      sourceVersionId,
      logicalChunkId: chunk.id,
    });
    const vector = formatVector(embedding);
    const physicalChunkId = `${sourceVersionId}:${chunk.id}`;
    const sectionKey =
      [sectionLabel(chunk), chunk.metadata.sectionKey].find(
        (key) => typeof key === 'string' && key.trim() && !ambiguous.has(key),
      ) ?? chunk.id;
    await db.$executeRaw(Prisma.sql`insert into knowledge_chunks (
         id, embedding_profile, title, excerpt, uri, source_type, metadata, embedding,
         source_id, source_version_id, section_key, updated_at
       ) values (${physicalChunkId}, ${embeddingProfile}, ${chunk.title}, ${chunk.text}, ${chunk.uri},
         'knowledge_base', ${metadata}::jsonb, ${vector}::vector, ${rootSourceId},
         ${sourceVersionId}, ${sectionKey}, now())
       on conflict (id, embedding_profile) do nothing`);
  }
}

function sectionLabel(chunk: IngestionChunk) {
  return String(chunk.metadata.section ?? chunk.metadata.chunkIndex ?? '');
}

// A binding matches either the SQL label or the structural key in metadata.
// Reserve chunk IDs as exact fallbacks when even the structural key is shared.
function ambiguousSectionKeys(chunks: EmbeddedKnowledgeChunk[]) {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { chunk } of chunks) {
    for (const key of new Set([sectionLabel(chunk), chunk.metadata.sectionKey, chunk.id])) {
      if (typeof key !== 'string') continue;
      if (seen.has(key)) ambiguous.add(key);
      seen.add(key);
    }
  }
  return ambiguous;
}

export async function hasRegisteredSnapshotSource(
  db: PrismaDatabase,
  rootSourceId: string,
  childIds: string[],
) {
  const ids = [...new Set([rootSourceId, ...childIds])];
  const registered = await db.knowledgeSource.findFirst({
    where: { id: { in: ids } },
    select: { id: true },
  });
  return registered !== null;
}

async function replaceLegacySnapshot(
  db: PrismaTransaction,
  embeddingProfile: string,
  rootSourceId: string,
  chunks: EmbeddedKnowledgeChunk[],
  budget?: IngestionBudget,
) {
  if (!chunks.length) throw new Error('Cannot replace a snapshot with an empty batch.');
  if (
    !rootSourceId.trim() ||
    chunks.some(
      ({ chunk }) =>
        chunk.metadata.rootSourceId !== undefined && chunk.metadata.rootSourceId !== rootSourceId,
    )
  )
    throw new Error('Snapshot root does not match the supplied chunks.');

  // Recheck after embedding. A source may have been registered since the CLI preflight.
  const childIds = chunks.flatMap(({ chunk }) =>
    typeof chunk.metadata.sourceId === 'string' ? [chunk.metadata.sourceId] : [],
  );
  if (await hasRegisteredSnapshotSource(db, rootSourceId, childIds)) {
    throw new Error('Use versioned ingestion for a registered source.');
  }

  // Both statements enforce ownership. A conflicting ID must abort the entire batch,
  // including any successful inserts or updates that preceded the collision.
  const owned = Prisma.sql`knowledge_chunks.source_id is null
       and knowledge_chunks.source_version_id is null
       and coalesce(knowledge_chunks.metadata->>'rootSourceId', knowledge_chunks.metadata->>'sourceId') = ${rootSourceId}
       and not exists (
         select 1 from knowledge_sources managed
          where managed.id = knowledge_chunks.metadata->>'sourceId'
       )`;
  for (const { chunk, embedding } of chunks) {
    budget?.checkTime();
    const metadata = JSON.stringify({
      ...chunk.metadata,
      rootSourceId,
      embeddingProfile,
      sourceVersionId: undefined,
      logicalChunkId: chunk.id,
    });
    const vector = formatVector(embedding);
    const written = await db.$executeRaw(Prisma.sql`insert into knowledge_chunks (
           id, embedding_profile, title, excerpt, uri, source_type, metadata, embedding, updated_at
         ) values (${chunk.id}, ${embeddingProfile}, ${chunk.title}, ${chunk.text}, ${chunk.uri},
           'knowledge_base', ${metadata}::jsonb, ${vector}::vector, now())
         on conflict (id, embedding_profile) do update set
           title = excluded.title,
           excerpt = excluded.excerpt,
           uri = excluded.uri,
           source_type = excluded.source_type,
           metadata = excluded.metadata,
           embedding = excluded.embedding,
           updated_at = excluded.updated_at
         where ${owned}`);
    if (written !== 1) throw new Error('Snapshot chunk ID conflicts with a protected row.');
  }

  budget?.checkTime();
  await db.$executeRaw(Prisma.sql`delete from knowledge_chunks
       where ${owned}
         and embedding_profile = ${embeddingProfile}
         and id not in (${Prisma.join(chunks.map(({ chunk }) => chunk.id))})`);
}

export interface EmbeddedKnowledgeChunk {
  chunk: IngestionChunk;
  embedding: number[];
}

export async function embedKnowledgeChunks(
  embeddings: EmbeddingProvider,
  chunks: IngestionChunk[],
  options: {
    reusableEmbeddings?: Map<string, number[]>;
    concurrency?: number;
    budget?: IngestionBudget;
  } = {},
): Promise<EmbeddedKnowledgeChunk[]> {
  const budget = options.budget ?? createIngestionBudget();
  budget?.checkEmbeddings(chunks, options.reusableEmbeddings);
  return mapWithConcurrency(chunks, budget ? 1 : (options.concurrency ?? 4), async (chunk) => {
    budget?.checkTime();
    const contentHash = String(chunk.metadata.contentHash ?? '');
    const reused = contentHash ? options.reusableEmbeddings?.get(contentHash) : undefined;
    const embedding = reused ?? (await embeddings.embed(chunk.text));
    if (!embedding?.length) {
      throw new Error('Embedding generation returned no vector; check the embedding provider.');
    }
    return { chunk, embedding };
  });
}

export async function loadReusableEmbeddings(
  db: PrismaDatabase,
  embeddingProfile: string,
  chunks: IngestionChunk[],
): Promise<Map<string, number[]>> {
  const contentHashes = [
    ...new Set(chunks.map((chunk) => String(chunk.metadata.contentHash ?? '')).filter(Boolean)),
  ];
  if (!contentHashes.length) return new Map();

  const rows = await db.$queryRaw<Array<{ content_hash: string; embedding: string }>>(Prisma.sql`
    select distinct on (metadata->>'contentHash')
           metadata->>'contentHash' as content_hash,
           embedding::text as embedding
      from knowledge_chunks
     where embedding_profile = ${embeddingProfile}
       and metadata->>'contentHash' in (${Prisma.join(contentHashes)})
     order by metadata->>'contentHash', updated_at desc`);
  return new Map(
    rows
      .map((row) => [row.content_hash, parseVector(row.embedding)] as const)
      .filter((entry) => entry[1].length > 0),
  );
}

function parseVector(value: string): number[] {
  return value
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((entry) => Number(entry))
    .filter(Number.isFinite);
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  operation: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), Math.max(1, values.length)) },
    async () => {
      while (nextIndex < values.length) {
        const index = nextIndex;
        nextIndex += 1;
        const value = values[index];
        if (value !== undefined) results[index] = await operation(value);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
