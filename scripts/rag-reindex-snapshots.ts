import { pathToFileURL } from 'node:url';
import { loadConfig } from '../apps/web/src/server/config';
import { prepareIngestionCommand } from './rag-registry-options';
import { reserveHobbyAction } from '../apps/web/src/server/hobbyBudget';
import { getPrismaClient } from '../apps/web/src/server/infrastructure/prisma/prismaClient';
import type { PrismaDatabase } from '../apps/web/src/server/infrastructure/prisma/prismaTypes';
import {
  LocalHashEmbeddingService,
  OpenAiEmbeddingService,
  type EmbeddingProvider,
} from '../apps/web/src/server/embeddingService';
import { closeProviderFetch } from '../apps/web/src/server/infrastructure/ai/providerFetch';
import { chunkDocument } from '../apps/web/src/server/ragIngestion/chunker';
import {
  createIngestionBudget,
  hobbyIngestionLimits,
  HobbyIngestionLimit,
  type IngestionBudget,
} from '../apps/web/src/server/ragIngestion/ingestionBudget';
import {
  embedKnowledgeChunks,
  hasRegisteredSnapshotSource,
  writeKnowledgeChunks,
} from '../apps/web/src/server/ragIngestion/knowledgeChunkWriter';
import type { IngestionDocument, IngestionSource } from '../apps/web/src/server/ragIngestion/types';

async function main() {
  const hobby = prepareIngestionCommand();

  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const sourceIndex = args.indexOf('--source');
  if (hobby && (sourceIndex < 0 || args.lastIndexOf('--source') !== sourceIndex)) {
    throw new Error('Hobby snapshot reindex requires exactly one --source <root-source-id>.');
  }
  const sourceFilter = sourceIndex < 0 ? undefined : args[sourceIndex + 1]?.trim();
  if (sourceIndex >= 0 && (!sourceFilter || sourceFilter.startsWith('--'))) {
    throw new Error('Expected a source ID after --source.');
  }
  const config = loadConfig();

  if (!config.databaseUrl) throw new Error('DATABASE_URL is required.');
  if (config.embeddingProvider === 'openai' && !config.openAiApiKey && !dryRun) {
    throw new Error('OPENAI_API_KEY is required for the OpenAI embedding profile.');
  }

  const db = getPrismaClient({
    connectionString: config.databaseUrl,
    max: config.postgresPoolMax,
    ssl: config.postgresSsl,
  });
  try {
    const embeddings: EmbeddingProvider =
      config.embeddingProvider === 'local'
        ? new LocalHashEmbeddingService()
        : new OpenAiEmbeddingService({
            apiKey: config.openAiApiKey,
            model: config.openAiEmbeddingModel,
            timeoutMs: config.openAiTimeoutMs,
            maxRetries: config.openAiMaxRetries,
          });
    for await (const report of reindexSnapshots(db, embeddings, config.embeddingProfile, {
      dryRun,
      sourceFilter,
    })) {
      console.info(JSON.stringify(report));
    }
  } finally {
    await Promise.all([closeProviderFetch(), db.$disconnect()]);
  }
}

export async function* reindexSnapshots(
  db: PrismaDatabase,
  embeddings: EmbeddingProvider,
  embeddingProfile: string,
  { dryRun, sourceFilter }: { dryRun: boolean; sourceFilter?: string },
) {
  const budget = createIngestionBudget();
  const records = budget
    ? await readHobbySnapshots(db, sourceFilter, budget, dryRun)
    : await db.ragSourceSnapshot.findMany({ orderBy: { capturedAt: 'asc' } });
  const snapshots = records
    .map<SnapshotRow>((row) => {
      const metadata = parseMetadata(row.metadata);
      return {
        source_id: row.sourceId,
        uri: row.uri,
        title: row.title,
        content: row.content,
        metadata,
        captured_at: row.capturedAt,
        root_source_id: stringMetadata(metadata.rootSourceId) ?? row.sourceId,
      };
    })
    .filter((row) => !sourceFilter || row.root_source_id === sourceFilter);

  if (!snapshots.length) throw new Error('No source snapshots matched the supplied filter.');

  const groups = new Map<string, SnapshotRow[]>();
  for (const row of snapshots) {
    const rows = groups.get(row.root_source_id) ?? [];
    rows.push(row);
    groups.set(row.root_source_id, rows);
  }

  for (const [rootSourceId, rows] of groups) {
    const summary = { rootSourceId, embeddingProfile, snapshotCount: rows.length };
    const registered = await hasRegisteredSnapshotSource(
      db,
      rootSourceId,
      rows.map((row) => row.source_id),
    );
    if (registered) {
      yield { ...summary, chunkCount: 0, status: 'skipped_registered' };
      continue;
    }
    const chunks = rows.flatMap((row) => chunkDocument(snapshotDocument(row, rootSourceId)));
    budget?.checkEmbeddings(chunks);
    if (!chunks.length) {
      yield { ...summary, chunkCount: 0, status: 'skipped_empty' };
      continue;
    }
    if (!dryRun) {
      const embeddedChunks = await embedKnowledgeChunks(embeddings, chunks, {
        concurrency: 2,
        budget,
      });
      await writeKnowledgeChunks(
        db,
        embeddingProfile,
        rootSourceId,
        embeddedChunks,
        undefined,
        budget,
      );
    }
    yield {
      ...summary,
      chunkCount: chunks.length,
      status: dryRun ? 'dry_run' : 'indexed',
    };
  }
}

async function readHobbySnapshots(
  db: PrismaDatabase,
  source: string | undefined,
  budget: IngestionBudget,
  dryRun: boolean,
) {
  if (!source?.trim())
    throw new Error('Hobby snapshot reindex requires --source <root-source-id>.');
  if (!dryRun) {
    const decision = await reserveHobbyAction(db, 'background');
    if (decision && !decision.allowed)
      throw new Error(`Hobby background budget is ${decision.state}.`);
  }
  // Check the whole root in one snapshot. The extra row is a rejection sentinel, never a page to publish.
  const rows = await db.$queryRaw<
    Array<{
      sourceId: string;
      uri: string;
      title: string;
      content: string | null;
      metadata: unknown;
      capturedAt: Date;
    }>
  >`
    with parsed as (
      select source_id, uri, title, content, captured_at,
             case when jsonb_typeof(metadata) = 'string' then (metadata #>> '{}')::jsonb
                  else metadata end as metadata
        from rag_source_snapshots
    ), selected as (
      select * from parsed
       where (case when jsonb_typeof(metadata->'rootSourceId') = 'string'
                    and btrim(metadata->>'rootSourceId') <> '' then metadata->>'rootSourceId'
                   else source_id end) = ${source}
       limit ${hobbyIngestionLimits.files + 1}
    )
    select source_id as "sourceId", uri, title, metadata, captured_at as "capturedAt",
           case when sum(octet_length(content)) over () <= ${hobbyIngestionLimits.textBytes}
                then content end as content
      from selected order by captured_at`;
  budget.checkTime();
  budget.checkFiles(rows.length);
  return rows.map((row) => {
    if (row.content === null)
      throw new HobbyIngestionLimit(`${hobbyIngestionLimits.textBytes} extracted text bytes`);
    return { ...row, content: row.content };
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();

function snapshotDocument(row: SnapshotRow, rootSourceId: string): IngestionDocument {
  const metadata = parseMetadata(row.metadata);
  const source: IngestionSource = {
    id: row.source_id,
    kind: 'sharepoint_page',
    uri: row.uri,
    title: row.title,
    owner: stringMetadata(metadata.owner) ?? 'Snapshot import',
    accessScope: stringMetadata(metadata.accessScope) ?? 'all_users',
    refreshCadence: 'manual',
    metadata: { ...primitiveMetadata(metadata), rootSourceId },
  };

  return {
    source,
    title: row.title,
    text: row.content,
    updatedAt: new Date(row.captured_at).toISOString(),
  };
}

function parseMetadata(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') return JSON.parse(value) as Record<string, unknown>;
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function primitiveMetadata(
  value: Record<string, unknown>,
): Record<string, string | number | boolean> {
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string | number | boolean] =>
      ['string', 'number', 'boolean'].includes(typeof entry[1]),
    ),
  );
}

function stringMetadata(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

interface SnapshotRow {
  source_id: string;
  uri: string;
  title: string;
  content: string;
  metadata: unknown;
  captured_at: string | Date;
  root_source_id: string;
}
