import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { register } from 'tsx/esm/api';

const root = fileURLToPath(new URL('../', import.meta.url));
const tsconfig = join(root, 'scripts', 'tsconfig.json');

test('Hobby ingestion commands share the database budget and respect registered policies', async (t) => {
  const unregister = register({ tsconfig });
  t.after(unregister);
  const folder = await mkdtemp(join(tmpdir(), 'oa-hobby-cli-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const originalEnv = process.env;
  process.env = { NODE_ENV: 'test' };
  t.after(() => {
    process.env = originalEnv;
  });
  t.mock.method(dotenv, 'config', () => ({}));
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected HTTP request');
  });
  const { withMigratedDatabase } =
    await import('../apps/web/src/server/testing/migratedDatabase.ts');
  const { getPrismaClient, resetPrismaClientForTests } =
    await import('../apps/web/src/server/infrastructure/prisma/prismaClient.ts');
  const { ensureKnowledgeSource } =
    await import('../apps/web/src/server/ragIngestion/sourceVersionWriter.ts');
  const { requestIngestionRun } =
    await import('../apps/web/src/server/ragIngestion/ingestionScheduler.ts');
  const registry = join(folder, 'registry.json');
  const fixture = {
    kind: 'document',
    uri: 'kb://handbook',
    path: join(root, 'apps/web/src/server/modules/rag-ingestion/fixtures/handbook.md'),
    enabled: true,
    owner: 'Training',
    accessScope: 'all_users',
    allowedTriggers: ['manual'],
  };
  const sources = ['new', 'blocked', 'restricted', 'scheduled', 'review'].map((id) => ({
    ...fixture,
    id,
  }));
  await writeFile(registry, JSON.stringify({ sources }));
  await withMigratedDatabase(async (connectionString) => {
    assert.equal(new URL(connectionString).hostname, '127.0.0.1');
    const db = getPrismaClient({ connectionString, max: 1 });
    // Run the actual command with fresh argv and environment each time. Reuse the
    // application's singleton so the CLI and assertions share the local database.
    let invocation = 0;
    const cli = async (command, args = [], overrides = {}) => {
      const { env, argv, exitCode } = process;
      const lines = [];
      const output = t.mock.method(console, 'info', (line) => lines.push(line));
      try {
        process.exitCode = 0;
        process.argv = [process.execPath, join(root, 'scripts', 'rag-' + command + '.ts'), ...args];
        process.env = {
          NODE_ENV: 'test',
          DEPLOYMENT_PROFILE: 'hobby',
          DATABASE_URL: connectionString,
          POSTGRES_POOL_MAX: '1',
          ...overrides,
        };
        await import('./rag-' + command + '.ts?run=' + ++invocation);
        if (process.exitCode) throw new Error(lines.join('\n'));
        return { stdout: lines.join('\n') };
      } finally {
        output.mock.restore();
        process.env = env;
        process.argv = argv;
        process.exitCode = exitCode;
      }
    };
    const ingest = (args, overrides) => cli('ingest', ['--config', registry, ...args], overrides);
    const usage = async () =>
      (await db.$queryRaw`SELECT daily_count FROM hobby_usage`)[0]?.daily_count ?? 0;
    try {
      await t.test(
        'requires one explicit source or one worker job before doing any work',
        async () => {
          await assert.rejects(ingest(['--dry-run']), /--source/);
          await assert.rejects(
            ingest(['--source', 'new', '--source', 'review', '--dry-run']),
            /--source/,
          );
          await assert.rejects(cli('worker', ['--limit', '2']), /--limit/);
          assert.equal(await usage(), 0);
        },
      );
      await t.test(
        'dry runs leave counters, registrations, jobs and indexes untouched',
        async () => {
          const result = await ingest(['--source', 'new', '--dry-run']);
          assert.match(result.stdout, /dry_run/);
          await assert.rejects(cli('worker', ['--dry-run']), /--dry-run/);
          assert.equal(await db.knowledgeSource.count(), 0);
          assert.equal(await db.ingestionRun.count(), 0);
          assert.equal(await db.knowledgeChunk.count(), 0);
          assert.equal(await usage(), 0);
        },
      );
      await t.test(
        'budget exhaustion stops registration, source reads and worker claims',
        async () => {
          const paused = { HOBBY_USAGE_PERCENT: '85' };
          await assert.rejects(ingest(['--source', 'new'], paused), /Hobby.*budget/i);
          assert.equal(await db.knowledgeSource.count(), 0);
          await ensureKnowledgeSource(db, { ...fixture, id: 'queue' });
          const job = await requestIngestionRun(db, {
            sourceId: 'queue',
            triggerType: 'manual',
            idempotencyKey: 'pending',
          });
          await assert.rejects(cli('worker', [], paused), /Hobby.*budget/i);
          assert.equal(
            (await db.ingestionRun.findUniqueOrThrow({ where: { id: job.id } })).status,
            'queued',
          );
          assert.equal(await usage(), 0);
          const done = await cli('worker');
          assert.match(done.stdout, /"processed":1/);
          assert.equal(await usage(), 1);
        },
      );
      await t.test(
        'a queued job cannot use a trigger revoked before the worker starts',
        async () => {
          const sourceId = 'revoked-trigger';
          await ensureKnowledgeSource(db, { ...fixture, id: sourceId });
          const job = await requestIngestionRun(db, {
            sourceId,
            triggerType: 'manual',
            idempotencyKey: 'revoked',
          });
          await db.knowledgeSource.update({
            where: { id: sourceId },
            data: { allowedTriggers: ['scheduled'] },
          });
          const before = await usage();
          await assert.rejects(cli('worker'), /does not allow manual ingestion/);
          assert.equal(
            (await db.ingestionRun.findUniqueOrThrow({ where: { id: job.id } })).status,
            'failed',
          );
          assert.equal(await db.knowledgeSourceVersion.count({ where: { sourceId } }), 0);
          assert.equal(await usage(), before + 1);
        },
      );
      await t.test(
        'manual ingestion cannot override a disabled source, audience or trigger policy',
        async () => {
          for (const changes of [
            { id: 'blocked', enabled: false },
            { id: 'restricted', accessScope: 'managers' },
            { id: 'scheduled', allowedTriggers: ['scheduled'] },
          ]) {
            await ensureKnowledgeSource(db, { ...fixture, ...changes });
            const where = { id: changes.id };
            const previous = await db.knowledgeSource.findUniqueOrThrow({ where });
            await assert.rejects(
              ingest(['--source', changes.id]),
              /not enabled|not allowed|does not allow|policy|scope/i,
            );
            assert.deepEqual(await db.knowledgeSource.findUniqueOrThrow({ where }), previous);
            assert.equal(await db.ingestionRun.count({ where: { sourceId: changes.id } }), 0);
          }
        },
      );
      await t.test(
        'registered review requirements survive a stale local config and new sources use local vectors',
        async () => {
          const before = await usage();
          await ensureKnowledgeSource(db, {
            ...fixture,
            id: 'review',
            publicationPolicy: 'manual_review',
          });
          const held = await ingest(['--source', 'review']);
          assert.match(held.stdout, /requires_review/);
          const source = await db.knowledgeSource.findUniqueOrThrow({ where: { id: 'review' } });
          assert.equal(source.publicationPolicy, 'manual_review');
          assert.equal(source.currentVersionId, null);
          const indexed = await ingest(['--source', 'new'], {
            EMBEDDING_PROVIDER: 'openai',
            EMBEDDING_PROFILE: 'openai:unused',
            OPENAI_API_KEY: 'test-only',
          });
          assert.match(indexed.stdout, /indexed/);
          const chunk = await db.knowledgeChunk.findFirstOrThrow({ where: { sourceId: 'new' } });
          assert.equal(chunk.embeddingProfile, 'local:hash-v1:1536');
          assert.equal(await usage(), before + 2);
        },
      );
      await t.test(
        'Hobby in production keeps authentication enabled and validates supplied settings',
        async () => {
          const production = {
            NODE_ENV: 'production',
            SESSION_STORE: 'postgres',
            AUTH_MICROSOFT_TENANT_ID: 'test-only',
            AUTH_MICROSOFT_CLIENT_ID: 'test-only',
            AUTH_MICROSOFT_CLIENT_SECRET: 'test-only',
            AUTH_MICROSOFT_REDIRECT_URI: 'https://example.invalid/test',
          };
          const args = ['--source', 'new', '--dry-run'];
          const preview = await ingest(args, production);
          assert.match(preview.stdout, /dry_run|unchanged/);
          await assert.rejects(
            ingest(args, { ...production, AUTH_DISABLED: 'true' }),
            /AUTH_DISABLED/,
          );
        },
      );
      await t.test(
        'standard still supports unmetered batch previews and worker limits',
        async () => {
          const before = await usage();
          const standard = {
            DEPLOYMENT_PROFILE: 'standard',
            EMBEDDING_PROVIDER: 'local',
            HOBBY_USAGE_PERCENT: '100',
          };
          const reports = await ingest(['--dry-run'], standard);
          assert.equal(reports.stdout.split('\n').length, sources.length);
          await cli('worker', ['--limit', '2'], standard);
          assert.equal(await usage(), before);
        },
      );
      await t.test(
        'Hobby previews its local handbook without a database or any network',
        async () => {
          const result = await cli('ingest', ['--source', 'hobby-handbook', '--dry-run'], {
            DATABASE_URL: '',
          });
          assert.match(result.stdout, /requires_review/);
          assert.equal(Object.hasOwn(JSON.parse(result.stdout), 'runId'), false);
          assert.equal(await db.knowledgeSource.count({ where: { id: 'hobby-handbook' } }), 0);
          await assert.rejects(
            cli('ingest', ['--source', 'tax-consulting-sharepoint', '--dry-run']),
            /No registered sources/,
          );
          assert.equal(globalThis.fetch.mock.callCount(), 0);
        },
      );
      await t.test(
        'Hobby production sync defaults to a manual local source with no queue',
        async () => {
          const production = {
            NODE_ENV: 'production',
            SESSION_STORE: 'postgres',
            STATIC_ROADMAP_ENABLED: 'true',
            AUTH_MICROSOFT_TENANT_ID: 'test-only',
            AUTH_MICROSOFT_CLIENT_ID: 'test-only',
            AUTH_MICROSOFT_CLIENT_SECRET: 'test-only',
            AUTH_MICROSOFT_REDIRECT_URI: 'https://example.invalid/test',
          };
          const priorRuns = await db.ingestionRun.count();
          const readOnly = { ...production, HOBBY_EXISTING_INDEX_ONLY: 'true' };
          const originalSources = await db.knowledgeSource.findMany({ orderBy: { id: 'asc' } });
          const skipped = await cli('schedules-sync', [], readOnly);
          assert.equal(JSON.parse(skipped.stdout).skipped, 'existing_index_only');
          assert.deepEqual(
            await db.knowledgeSource.findMany({ orderBy: { id: 'asc' } }),
            originalSources,
          );
          await assert.rejects(cli('worker', [], readOnly), /HOBBY_EXISTING_INDEX_ONLY/);
          await assert.rejects(cli('dispatch', [], readOnly), /HOBBY_EXISTING_INDEX_ONLY/);
          assert.equal(await db.ingestionRun.count(), priorRuns);
          const sync = await cli('schedules-sync', [], production);
          const report = JSON.parse(sync.stdout);
          assert.equal(report.sourceCount, 1);
          assert.equal(report.scheduleCount, 0);
          assert.equal(await db.ingestionSchedule.count(), 0);
          assert.equal(await db.ingestionRun.count(), priorRuns);
          assert.equal(
            await db.knowledgeSource.count({ where: { connectorKind: 'sharepoint' } }),
            0,
          );
          const where = { id: 'hobby-handbook' };
          const source = await db.knowledgeSource.findUniqueOrThrow({ where });
          assert.deepEqual(source.allowedTriggers, ['manual']);
          assert.equal(source.connectorKind, 'local_artifact');
          assert.equal(source.publicationPolicy, 'manual_review');
          const held = await cli('ingest', ['--source', source.id], production);
          assert.match(held.stdout, /requires_review/);
          assert.equal(
            (await db.knowledgeSource.findUniqueOrThrow({ where })).currentVersionId,
            null,
          );
          const { runId, sourceVersionId } = JSON.parse(held.stdout);
          assert.ok(runId, 'The CLI must provide a reviewable run ID');
          assert.ok(sourceVersionId);
          assert.notEqual(runId, sourceVersionId);
          const reviewed = await cli(
            'review',
            ['--run', runId, '--actor', 'demo-reviewer', '--approve'],
            production,
          );
          assert.equal(JSON.parse(reviewed.stdout).decision, 'approved');
          assert.equal(
            (await db.knowledgeSource.findUniqueOrThrow({ where })).currentVersionId,
            sourceVersionId,
          );
          await assert.rejects(
            cli('schedules-sync', [], { ...production, AUTH_DISABLED: 'true' }),
            /AUTH_DISABLED/,
          );
          assert.equal(globalThis.fetch.mock.callCount(), 0);
        },
      );
      await t.test(
        'Vercel Hobby production requires authentication before Next sets NODE_ENV',
        async () => {
          const build = { VERCEL: '1', VERCEL_ENV: 'production' };
          for (const [command, args] of [
            ['review', ['--run', 'pending', '--actor', 'reviewer', '--approve']],
            ['worker', []],
            ['dispatch', []],
            ['rollback', ['--source', 'sample', '--version', 'old', '--actor', 'reviewer']],
          ]) {
            await assert.rejects(
              cli(command, args, { ...build, AUTH_DISABLED: 'true' }),
              /AUTH_DISABLED/,
            );
          }
          await assert.rejects(
            cli('schedules-sync', [], build),
            /Microsoft authentication requires/,
          );
          await assert.rejects(
            cli('ingest', ['--source', 'hobby-handbook', '--dry-run'], build),
            /Microsoft authentication requires/,
          );
        },
      );
      await t.test(
        'both CLIs honor explicit registries and reject malformed overrides',
        async () => {
          const sync = await cli('schedules-sync', ['--config', registry]);
          assert.equal(JSON.parse(sync.stdout).sourceCount, sources.length);
          for (const args of [
            ['--config'],
            ['--config', '--dry-run'],
            ['--config', registry, '--config', registry],
          ]) {
            await assert.rejects(cli('schedules-sync', args), /--config/);
            await assert.rejects(
              cli('ingest', ['--source', 'new', '--dry-run', ...args]),
              /--config/,
            );
          }
        },
      );
      await t.test(
        'standard still selects the original registry and enforces roadmap authority',
        async () => {
          const standard = { DEPLOYMENT_PROFILE: 'standard', STATIC_ROADMAP_ENABLED: 'true' };
          await assert.rejects(
            cli('schedules-sync', ['--config', registry], standard),
            /exactly one/,
          );
          const sync = await cli('schedules-sync', [], standard);
          assert.equal(JSON.parse(sync.stdout).scheduleCount, 1);
          const where = { id: 'tax-consulting-sharepoint' };
          assert.equal(
            (await db.knowledgeSource.findUniqueOrThrow({ where })).connectorKind,
            'sharepoint',
          );
          assert.equal(globalThis.fetch.mock.callCount(), 0);
        },
      );
    } finally {
      await resetPrismaClientForTests();
    }
  });
});
