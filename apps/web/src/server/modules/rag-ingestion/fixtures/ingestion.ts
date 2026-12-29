import assert from 'node:assert/strict';
import { localHashEmbeddingProfile } from '../../../embeddingProfile';
import { LocalHashEmbeddingService } from '../../../embeddingService';
import { createPrismaClient } from '../../../infrastructure/prisma/prismaClient';
import {
  manualIdempotencyKey,
  requestIngestionRun,
} from '../../../ragIngestion/ingestionScheduler';
import { RagIngestionService } from '../../../ragIngestion/ingestionService';
import { ensureKnowledgeSource } from '../../../ragIngestion/sourceVersionWriter';
import type { IngestionSource } from '../../../ragIngestion/types';
import { runVercelCronHeartbeat } from '../../../ragIngestion/vercelCron';
import { withMigratedDatabase } from '../../../testing/migratedDatabase';

type Database = ReturnType<typeof createPrismaClient>;

export async function withTestDatabase(run: (db: Database) => Promise<void>) {
  await withMigratedDatabase(async (connectionString) => {
    assert.equal(new URL(connectionString).hostname, '127.0.0.1');
    const db = createPrismaClient({ connectionString, max: 2 });
    try {
      await run(db);
    } finally {
      await db.$disconnect();
    }
  });
}

export async function registerHandbook(db: Database, overrides: Partial<IngestionSource> = {}) {
  const source: IngestionSource = {
    id: 'synthetic-handbook',
    title: 'Handbook',
    kind: 'website',
    uri: 'https://fixture.test/handbook',
    owner: 'Fixture',
    accessScope: 'staff',
    enabled: true,
    publicationPolicy: 'manual_review',
    ...overrides,
  };
  await ensureKnowledgeSource(db, source);
  const validators: (string | null)[] = [];

  async function ingest(edition: 'A' | 'B' = 'A') {
    const service = new RagIngestionService(
      db,
      new LocalHashEmbeddingService(),
      {},
      ['staff'],
      localHashEmbeddingProfile,
      false,
      {
        resolveHostname: async () => ['203.0.113.10'],
        fetch: async (_url, init) => {
          const previous = new Headers(init?.headers).get('if-none-match');
          validators.push(previous);
          const etag = '"' + edition + '"';
          if (previous === etag) return new Response(null, { status: 304 });
          const html =
            edition === 'A'
              ? '<h1>Desk</h1><p>Old hours.</p><h1>Returns</h1><p>Old box.</p>'
              : '<h1>Desk</h1><p>New hours and a new return address.</p>';
          return new Response(html, { headers: { 'content-type': 'text/html', etag } });
        },
      },
    );
    const { id } = await requestIngestionRun(db, {
      sourceId: source.id,
      triggerType: 'manual',
      idempotencyKey: manualIdempotencyKey(source.id),
    });
    const { worker } = await runVercelCronHeartbeat({ database: db, service });
    assert.ok(worker.processed);
    assert.equal(worker.runId, id);
    const run = await db.ingestionRun.findUniqueOrThrow({ where: { id } });
    assert.equal(run.status, worker.status === 'indexed' ? 'succeeded' : worker.status);
    return run;
  }

  async function stage(edition: 'A' | 'B') {
    const run = await ingest(edition);
    assert.equal(run.status, 'requires_review', run.safeErrorMessage ?? undefined);
    assert.ok(run.candidateVersionId);
    return {
      version: run.candidateVersionId,
      approval: { runId: run.id, approve: true, reviewedBy: 'Fixture' },
    };
  }

  return { source, validators, ingest, stage };
}
