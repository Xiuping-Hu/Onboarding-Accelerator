import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { LocalHashEmbeddingService } from '../embeddingService';
import { createPrismaClient } from '../infrastructure/prisma/prismaClient';
import { PgvectorKnowledgeBase } from '../pgvectorKnowledgeBase';
import { withMigratedDatabase } from '../testing/migratedDatabase';
import { RagIngestionService } from './ingestionService';
import { processNextIngestionRun } from './ingestionWorker';
import { ensureKnowledgeSource } from './sourceVersionWriter';
import type { IngestionSource } from './types';

const original = 'local:first';
const replacement = 'local:second';
const html =
  '<h1>Accounts</h1><p>Reset the password.</p><h1>Expenses</h1><p>File mileage claims.</p>';

void test('unchanged upstream content must still have a complete published vector index', async (t) => {
  await withMigratedDatabase(async (connectionString) => {
    assert.equal(new URL(connectionString).hostname, '127.0.0.1');
    const db = createPrismaClient({ connectionString, max: 2 });
    async function fixture(id: string) {
      const source: IngestionSource = {
        id,
        title: 'Synthetic handbook ' + id,
        uri: 'https://fixture.test/' + id,
        kind: 'website',
        owner: 'Fixture',
        accessScope: 'staff',
        enabled: true,
      };
      const headers: Headers[] = [];
      const embeddings = new LocalHashEmbeddingService();
      const embed = t.mock.method(embeddings, 'embed');
      function ingest(
        profile: string,
        mode: 'conditional' | 'body' | 'no-body' | 'disable-on-refresh' | 'denied' = 'conditional',
        dryRun = false,
        runId?: string,
      ) {
        const service = new RagIngestionService(db, embeddings, {}, ['staff'], profile);
        return service.ingest(source, dryRun, {
          runId,
          connectorOptions: {
            resolveHostname: async () => ['203.0.113.10'],
            fetch: async (_url, init) => {
              const request = new Headers(init?.headers);
              headers.push(request);
              if (mode === 'no-body' || (mode !== 'body' && request.has('if-none-match'))) {
                return new Response(null, { status: 304 });
              }
              if (mode === 'disable-on-refresh') {
                await db.knowledgeSource.update({ where: { id }, data: { enabled: false } });
              }
              if (mode === 'denied') return new Response(null, { status: 403 });
              return new Response(html, {
                headers: { 'content-type': 'text/html', etag: '"fixture"' },
              });
            },
          },
        });
      }
      const first = await ingest(original);
      assert.equal(first.status, 'indexed', first.error);
      assert.equal(first.chunkCount, 2);
      const version = first.sourceVersionId!;
      const rows = (sourceVersionId: string, embeddingProfile: string) =>
        db.knowledgeChunk.findMany({
          where: { sourceId: id, sourceVersionId, embeddingProfile },
          select: { id: true, excerpt: true, metadata: true },
          orderBy: { id: 'asc' },
        });
      const current = () => db.knowledgeSource.findUniqueOrThrow({ where: { id } });
      const run = () =>
        db.ingestionRun.create({
          data: {
            sourceId: id,
            triggerType: 'manual',
            idempotencyKey: randomUUID(),
            status: 'running',
          },
        });
      const initial = await rows(version, original);
      const removeOne = () =>
        db.knowledgeChunk.deleteMany({
          where: {
            sourceId: id,
            sourceVersionId: version,
            embeddingProfile: original,
            id: initial[0]!.id,
          },
        });
      headers.length = 0;
      embed.mock.resetCalls();
      return {
        source,
        ingest,
        version,
        current,
        rows,
        initial,
        removeOne,
        run,
        headers,
        embed,
        embeddings,
      };
    }

    try {
      await t.test(
        'Hobby refuses an oversized refresh before staging and leaves the live index intact',
        async (context) => {
          const f = await fixture('hobby-limit');
          const previous = process.env.DEPLOYMENT_PROFILE;
          context.after(() => {
            if (previous === undefined) delete process.env.DEPLOYMENT_PROFILE;
            else process.env.DEPLOYMENT_PROFILE = previous;
          });
          process.env.DEPLOYMENT_PROFILE = 'hobby';
          const run = await f.run();
          const service = new RagIngestionService(db, f.embeddings, {}, ['staff'], original);
          const report = await service.ingest(f.source, false, {
            runId: run.id,
            connectorOptions: {
              resolveHostname: async () => ['203.0.113.10'],
              fetch: async () =>
                new Response(
                  Array.from(
                    { length: 65 },
                    (_, i) => '<h1>New ' + i + '</h1><p>Read ' + i + '</p>',
                  ).join(''),
                  { headers: { 'content-type': 'text/html' } },
                ),
            },
          });
          assert.equal(report.status, 'failed');
          assert.match(report.error ?? '', /Hobby.*embeddings/i);
          assert.equal(f.embed.mock.callCount(), 0);
          assert.equal((await f.current()).currentVersionId, f.version);
          assert.deepEqual(await f.rows(f.version, original), f.initial);
          const recorded = await db.ingestionRun.findUniqueOrThrow({ where: { id: run.id } });
          assert.equal(recorded.safeErrorCode, 'hobby_ingestion_limit');
          assert.equal(recorded.candidateVersionId, null);

          const denied = await service.ingest(f.source, false, {
            connectorOptions: {
              resolveHostname: async () => ['203.0.113.10'],
              fetch: async () => {
                await db.knowledgeSource.update({
                  where: { id: f.source.id },
                  data: { enabled: false },
                });
                return new Response(html + '<p>Changed handbook.</p>', {
                  headers: { 'content-type': 'text/html' },
                });
              },
            },
          });
          assert.equal(denied.status, 'failed');
          assert.equal((await f.current()).enabled, false);
          assert.equal((await f.current()).currentVersionId, f.version);
        },
      );

      await t.test(
        'Hobby workers report upstream failure once and cannot reactivate a revoked first import',
        async (context) => {
          const previous = process.env.DEPLOYMENT_PROFILE;
          context.after(() => {
            if (previous === undefined) delete process.env.DEPLOYMENT_PROFILE;
            else process.env.DEPLOYMENT_PROFILE = previous;
          });
          process.env.DEPLOYMENT_PROFILE = 'hobby';
          const source: IngestionSource = {
            id: 'hobby-first',
            kind: 'website',
            uri: 'https://example.test/first',
            owner: 'Training',
            accessScope: 'staff',
            enabled: true,
          };
          await ensureKnowledgeSource(db, source);
          const worker = async (fetch: typeof globalThis.fetch) => {
            const service = new RagIngestionService(
              db,
              new LocalHashEmbeddingService(),
              {},
              ['staff'],
              original,
              true,
              {
                resolveHostname: async () => ['203.0.113.10'],
                fetch,
              },
            );
            await db.ingestionRun.create({
              data: {
                sourceId: source.id,
                triggerType: 'manual',
                idempotencyKey: randomUUID(),
                status: 'queued',
              },
            });
            const outcome = await processNextIngestionRun(
              { database: db, service },
              { workerId: 'fixture' },
            );
            assert.equal(outcome.processed, true);
            return outcome;
          };
          await context.test('no automatic retry after a failed download', async () => {
            const failed = await worker(async () => new Response(null, { status: 503 }));
            assert.equal(failed.status, 'failed');
            assert.equal(failed.safeErrorCode, 'upstream_unavailable');
          });
          await context.test('revocation during the initial download', async () => {
            const revoked = await worker(async () => {
              await db.knowledgeSource.update({
                where: { id: source.id },
                data: { enabled: false },
              });
              return new Response(html, { headers: { 'content-type': 'text/html' } });
            });
            assert.equal(revoked.status, 'failed');
            const live = await db.knowledgeSource.findUniqueOrThrow({ where: { id: source.id } });
            assert.equal(live.enabled, false);
            assert.equal(live.currentVersionId, null);
          });
        },
      );

      await t.test(
        'healthy 304 and identical manifests skip embedding and publication',
        async () => {
          const f = await fixture('healthy');
          for (const mode of ['conditional', 'body'] as const) {
            const report = await f.ingest(original, mode);
            assert.equal(report.status, 'unchanged');
            assert.equal(report.sourceVersionId, f.version);
          }
          assert.equal(f.headers.length, 2);
          assert.equal(f.embed.mock.callCount(), 0);
          assert.equal((await f.current()).currentVersionId, f.version);
        },
      );

      await t.test(
        'a profile change on 304 fetches without validators and publishes a new version',
        async () => {
          const f = await fixture('profile');
          const run = await f.run();
          const report = await f.ingest(replacement, 'conditional', false, run.id);
          assert.equal(report.status, 'indexed', report.error);
          const next = report.sourceVersionId!;
          assert.notEqual(next, f.version);
          assert.equal((await f.current()).currentVersionId, next);
          assert.deepEqual(await f.rows(f.version, original), f.initial);
          assert.equal((await f.rows(f.version, replacement)).length, 0);
          assert.equal(f.embed.mock.callCount(), 2);
          assert.deepEqual(
            f.headers.map((h) => [h.has('if-none-match'), h.has('if-modified-since')]),
            [
              [true, true],
              [false, false],
            ],
          );
          const recorded = await db.ingestionRun.findUniqueOrThrow({ where: { id: run.id } });
          assert.equal(recorded.status, 'succeeded');
          assert.equal(recorded.candidateVersionId, next);
          const kb = new PgvectorKnowledgeBase(db, f.embeddings, 5, ['staff'], replacement);
          const rows = await f.rows(next, replacement);
          assert.equal(rows.length, 2);
          for (const row of rows) {
            assert.equal((await kb.resolveSource(row.id))?.excerpt, row.excerpt);
            assert.equal(await kb.resolveSource(row.id, ['other']), null);
          }
          assert.equal((await f.ingest(replacement)).status, 'unchanged');
        },
      );

      await t.test(
        'a partial index with a matching manifest only re-embeds the missing passage',
        async () => {
          const f = await fixture('partial');
          await f.removeOne();
          const report = await f.ingest(original, 'body');
          assert.equal(report.status, 'indexed', report.error);
          assert.notEqual(report.sourceVersionId, f.version);
          assert.equal(f.embed.mock.callCount(), 1);
          assert.equal((await f.rows(f.version, original)).length, 1);
          assert.equal((await f.rows(report.sourceVersionId!, original)).length, 2);
        },
      );

      await t.test(
        'older validation summaries use the published count for this profile only',
        async () => {
          const f = await fixture('prior');
          await db.knowledgeSourceVersion.update({
            where: { id: f.version },
            data: { validationSummary: { chunkCount: 2 } },
          });
          assert.equal((await f.ingest(original)).status, 'unchanged');
          await f.removeOne();
          const report = await f.ingest(original);
          assert.equal(report.status, 'indexed', report.error);
          assert.equal((await f.rows(report.sourceVersionId!, original)).length, 2);
        },
      );

      await t.test(
        'an unrelated row cannot mask a missing chunk even when counts match',
        async () => {
          const f = await fixture('swapped');
          await db.knowledgeChunk.updateMany({
            where: { sourceId: f.source.id, id: f.initial[0]!.id, embeddingProfile: original },
            data: { id: f.version + ':rag:' + '0'.repeat(64) },
          });
          const report = await f.ingest(original, 'body');
          assert.equal(report.status, 'indexed', report.error);
          const restored = await f.rows(report.sourceVersionId!, original);
          assert.deepEqual(
            restored.map(({ excerpt }) => excerpt),
            f.initial.map(({ excerpt }) => excerpt),
          );
        },
      );

      await t.test(
        'dry runs and required review never activate an incomplete-index replacement',
        async () => {
          const f = await fixture('review');
          await f.removeOne();
          f.source.publicationPolicy = 'manual_review';
          const dry = await f.ingest(original, 'conditional', true);
          assert.equal(dry.status, 'requires_review');
          assert.equal(dry.chunkCount, 2);
          assert.equal(f.embed.mock.callCount(), 0);
          assert.equal((await f.current()).publicationPolicy, 'auto_after_validation');
          assert.equal(
            await db.knowledgeSourceVersion.count({ where: { sourceId: f.source.id } }),
            1,
          );
          const run = await f.run();
          const report = await f.ingest(original, 'conditional', false, run.id);
          assert.equal(report.status, 'requires_review');
          assert.equal((await f.current()).currentVersionId, f.version);
          assert.equal((await f.rows(report.sourceVersionId!, original)).length, 2);
          const recorded = await db.ingestionRun.findUniqueOrThrow({ where: { id: run.id } });
          assert.equal(recorded.status, 'requires_review');
          assert.equal(recorded.candidateVersionId, report.sourceVersionId);
        },
      );

      await t.test(
        'another 304 without validators reports reindex required without a candidate',
        async () => {
          const f = await fixture('blocked');
          await f.removeOne();
          const run = await f.run();
          const report = await f.ingest(original, 'no-body', false, run.id);
          assert.equal(report.status, 'failed');
          assert.match(report.error ?? '', /reindex/i);
          assert.equal(f.headers.length, 2);
          assert.equal(f.embed.mock.callCount(), 0);
          assert.equal((await f.current()).currentVersionId, f.version);
          const recorded = await db.ingestionRun.findUniqueOrThrow({ where: { id: run.id } });
          assert.equal(recorded.status, 'failed');
          assert.equal(recorded.safeErrorCode, 'reindex_required');
          assert.equal(recorded.candidateVersionId, null);
        },
      );

      await t.test(
        'a repair cannot reactivate a source disabled during the full fetch',
        async () => {
          const f = await fixture('disabled');
          const report = await f.ingest(replacement, 'disable-on-refresh');
          assert.equal(report.status, 'failed');
          assert.match(report.error ?? '', /reindex/i);
          assert.equal((await f.current()).enabled, false);
          assert.equal((await f.current()).currentVersionId, f.version);
          assert.equal(f.embed.mock.callCount(), 0);
        },
      );

      await t.test('an inaccessible full response leaves an actionable reindex error', async () => {
        const f = await fixture('denied');
        const run = await f.run();
        const report = await f.ingest(replacement, 'denied', false, run.id);
        assert.equal(report.status, 'failed');
        assert.match(report.error ?? '', /reindex.+source access/i);
        assert.equal((await f.current()).currentVersionId, f.version);
        const recorded = await db.ingestionRun.findUniqueOrThrow({ where: { id: run.id } });
        assert.equal(recorded.safeErrorCode, 'reindex_required');
        assert.equal(recorded.candidateVersionId, null);
      });

      await t.test('a stale access scope never qualifies as a healthy no-op', async () => {
        const f = await fixture('scope');
        await db.knowledgeSource.update({
          where: { id: f.source.id },
          data: { accessScope: 'other' },
        });
        const report = await f.ingest(original);
        assert.equal(report.status, 'failed');
        assert.match(report.error ?? '', /reindex/i);
        assert.equal((await f.current()).accessScope, 'other');
        assert.equal(f.headers.length, 1);
      });

      await t.test(
        'stale settings cannot lower a live review requirement during repair',
        async () => {
          const f = await fixture('stale-settings');
          await db.knowledgeSource.update({
            where: { id: f.source.id },
            data: { publicationPolicy: 'manual_review' },
          });
          const report = await f.ingest(replacement);
          assert.equal(report.status, 'failed');
          assert.match(report.error ?? '', /reindex/i);
          assert.equal((await f.current()).publicationPolicy, 'manual_review');
          assert.equal((await f.current()).currentVersionId, f.version);
          assert.equal(f.embed.mock.callCount(), 0);
        },
      );

      await t.test(
        'an incomplete candidate cannot be reported as a successful repair',
        async () => {
          const f = await fixture('write-gap');
          const run = await f.run();
          await db.$executeRaw`create function skip_test_chunk() returns trigger language plpgsql as $$
          begin if new.source_id = 'write-gap' and new.embedding_profile = 'local:second'
            and new.section_key = 'Expenses' then return null; end if; return new; end; $$`;
          await db.$executeRaw`create trigger skip_test_chunk before insert on knowledge_chunks
          for each row execute function skip_test_chunk()`;
          const report = await f.ingest(replacement, 'body', false, run.id);
          assert.equal(report.status, 'failed');
          assert.match(report.error ?? '', /reindex/i);
          assert.equal((await f.current()).currentVersionId, f.version);
          const recorded = await db.ingestionRun.findUniqueOrThrow({ where: { id: run.id } });
          assert.equal(recorded.safeErrorCode, 'reindex_required');
          const version = await db.knowledgeSourceVersion.findUniqueOrThrow({
            where: { id: recorded.candidateVersionId! },
          });
          assert.equal(version.status, 'rejected');
        },
      );
    } finally {
      await db.$disconnect();
    }
  });
});
