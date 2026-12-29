import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { localHashEmbeddingProfile } from '../../embeddingProfile';
import { LocalHashEmbeddingService } from '../../embeddingService';
import { writeKnowledgeChunks } from '../../ragIngestion/knowledgeChunkWriter';
import { reviewSourceVersion } from '../../ragIngestion/sourceVersionWriter';
import { registerHandbook, withTestDatabase } from './fixtures/ingestion';

void test('queued ingestion through the cron heartbeat', async (t) => {
  await withTestDatabase(async (db) => {
    const current = async (id: string) =>
      (await db.knowledgeSource.findUniqueOrThrow({ where: { id } })).currentVersionId;
    const chunks = (sourceId: string, sourceVersionId: string) =>
      db.knowledgeChunk.findMany({
        where: { sourceId, sourceVersionId, embeddingProfile: localHashEmbeddingProfile },
        select: { id: true, excerpt: true, updatedAt: true },
        orderBy: { id: 'asc' },
      });

    await t.test('review, refresh, 304 and cleanup preserve both editions', async () => {
      const { source, stage, ingest, validators } = await registerHandbook(db);
      const a = await stage('A');
      assert.equal(await current(source.id), null);
      await reviewSourceVersion(db, a.approval);
      const original = await chunks(source.id, a.version);
      assert.equal(original.length, 2);

      const b = await stage('B');
      assert.equal(await current(source.id), a.version);
      await reviewSourceVersion(db, b.approval);
      const refreshed = await chunks(source.id, b.version);
      assert.equal(refreshed.length, 1);
      assert.match(refreshed[0]!.excerpt, /New hours/);
      assert.doesNotMatch(refreshed[0]!.excerpt, /Old/);
      assert.equal(await current(source.id), b.version);

      const repeat = await ingest('B');
      assert.deepEqual(validators, [null, '"A"', '"B"']);
      assert.equal(repeat.status, 'unchanged');
      assert.equal(repeat.candidateVersionId, null);
      assert.equal(repeat.embeddingCount, 0);
      await assert.rejects(reviewSourceVersion(db, a.approval), /reviewable candidate/);
      await assert.rejects(reviewSourceVersion(db, b.approval), /reviewable candidate/);
      const events = await db.ingestionRunEvent.findMany({
        where: { run: { sourceId: source.id }, eventType: 'version_published' },
        select: { outputHash: true },
      });
      assert.deepEqual(
        events.map((event) => event.outputHash).sort(),
        [a.version, b.version].sort(),
      );

      await assert.rejects(
        writeKnowledgeChunks(db, localHashEmbeddingProfile, source.id, [
          {
            chunk: {
              id: 'legacy',
              title: 'Snapshot',
              text: 'Legacy copy',
              uri: source.uri,
              metadata: { rootSourceId: source.id },
            },
            embedding: await new LocalHashEmbeddingService().embed('Legacy copy'),
          },
        ]),
        /versioned ingestion/,
      );
      const versions = await db.knowledgeSourceVersion.findMany({
        where: { sourceId: source.id },
        select: { id: true, status: true },
        orderBy: { status: 'asc' },
      });
      assert.deepEqual(versions, [
        { id: b.version, status: 'published' },
        { id: a.version, status: 'superseded' },
      ]);
      assert.equal(await current(source.id), b.version);
      assert.deepEqual(await chunks(source.id, a.version), original);
      assert.deepEqual(await chunks(source.id, b.version), refreshed);
    });

    await t.test('304 cannot use superseded chunks to hide a missing current index', async () => {
      const { source, stage, ingest, validators } = await registerHandbook(db, { id: 'repair' });
      const a = await stage('A');
      await reviewSourceVersion(db, a.approval);
      const previous = await chunks(source.id, a.version);
      const b = await stage('B');
      await reviewSourceVersion(db, b.approval);
      const removed = await db.knowledgeChunk.deleteMany({
        where: {
          sourceId: source.id,
          sourceVersionId: b.version,
          embeddingProfile: localHashEmbeddingProfile,
        },
      });
      assert.equal(removed.count, 1);
      const repair = await stage('B');
      assert.deepEqual(validators, [null, '"A"', '"B"', null]);
      assert.notEqual(repair.version, b.version);
      assert.equal(await current(source.id), b.version);
      const replacement = await chunks(source.id, repair.version);
      assert.equal(replacement.length, 1);
      assert.match(replacement[0]!.excerpt, /New hours/);
      await reviewSourceVersion(db, repair.approval);
      assert.equal((await ingest('B')).status, 'unchanged');
      assert.equal(await current(source.id), repair.version);
      assert.deepEqual(await chunks(source.id, a.version), previous);
    });

    await t.test('same local document in a fresh run does not create another version', async () => {
      const file = new URL('./fixtures/handbook.md', import.meta.url);
      const { source, ingest, validators } = await registerHandbook(db, {
        id: 'local-handbook',
        kind: 'document',
        uri: file.href,
        path: fileURLToPath(file),
        publicationPolicy: 'auto_after_validation',
      });
      const first = await ingest();
      assert.equal(first.status, 'succeeded', first.safeErrorMessage ?? undefined);
      assert.ok(first.candidateVersionId);
      const original = await chunks(source.id, first.candidateVersionId);
      assert.equal(original.length, 2);
      const repeated = await ingest();
      assert.notEqual(repeated.id, first.id);
      assert.equal(repeated.status, 'unchanged');
      assert.equal(repeated.candidateVersionId, null);
      assert.equal(repeated.embeddingCount, 0);
      assert.deepEqual(validators, []);
      assert.equal(await db.knowledgeSourceVersion.count({ where: { sourceId: source.id } }), 1);
      assert.equal(await current(source.id), first.candidateVersionId);
      assert.deepEqual(await chunks(source.id, first.candidateVersionId), original);
    });
  });
});
