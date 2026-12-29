import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { register } from 'tsx/esm/api';

test('snapshot reindex respects the published corpus on a migrated database', async (t) => {
  const unregister = register({
    tsconfig: fileURLToPath(new URL('./tsconfig.json', import.meta.url)),
  });
  t.after(unregister);
  const environment = process.env;
  process.env = { NODE_ENV: 'test' };
  t.after(() => {
    process.env = environment;
  });
  t.mock.method(dotenv, 'config', () => ({}));
  const { publish, withVectorFixture } = await import('./rag-evaluate-vector.ts');
  const { PgvectorKnowledgeBase } = await import('../apps/web/src/server/pgvectorKnowledgeBase.ts');
  const { LocalHashEmbeddingService } = await import('../apps/web/src/server/embeddingService.ts');
  const { localHashEmbeddingProfile: profile } =
    await import('../apps/web/src/server/embeddingProfile.ts');
  const { writeKnowledgeChunks } =
    await import('../apps/web/src/server/ragIngestion/knowledgeChunkWriter.ts');

  await withVectorFixture(async (db, documents) => {
    const embeddings = new LocalHashEmbeddingService();
    const root = 'offline-all_users';
    const row = async (rootSourceId, id, text = 'Legacy snapshot') => ({
      chunk: { id, title: 'Snapshot', text, uri: 'kb://snapshot', metadata: { rootSourceId } },
      embedding: await embeddings.embed(text),
    });
    const stored = () =>
      db.knowledgeChunk.findMany({
        select: {
          id: true,
          sourceVersionId: true,
          excerpt: true,
          updatedAt: true,
          embeddingProfile: true,
        },
        orderBy: [{ id: 'asc' }, { embeddingProfile: 'asc' }],
      });
    await publish(db, embeddings, documents, 'all_users', 'initial');
    await publish(db, embeddings, documents, 'all_users', 'updated');

    await t.test(
      'a registered root cannot lose current or superseded chunks to a legacy refresh',
      async () => {
        const before = await stored();
        assert.equal(new Set(before.map((chunk) => chunk.sourceVersionId)).size, 2);
        const kb = new PgvectorKnowledgeBase(db, embeddings, 5, ['all_users'], profile);
        const query = 'virtual private network';
        const cold = await kb.retrieveWithStats(query);
        assert.equal(cold.cacheStatus, 'miss');
        assert.equal(cold.sources[0]?.metadata.documentKey, 'network-setup');
        assert.equal((await kb.retrieveWithStats(query)).cacheStatus, 'hit');
        await assert.rejects(
          writeKnowledgeChunks(db, profile, root, [await row(root, 'legacy')]),
          /registered/i,
        );
        assert.deepEqual(await stored(), before);
        assert.deepEqual(await kb.retrieveWithStats(query), { ...cold, cacheStatus: 'hit' });
      },
    );

    await t.test(
      'an ID collision with a different root or version rolls back earlier changes',
      async () => {
        await publish(db, embeddings, documents, 'managers', 'initial');
        const published = await db.knowledgeChunk.findFirstOrThrow({
          where: { sourceId: 'offline-managers' },
          select: { id: true },
        });
        await writeKnowledgeChunks(db, profile, 'other', [await row('other', 'other-owner')]);
        await writeKnowledgeChunks(db, profile, 'incoming', [await row('incoming', 'existing')]);
        const before = await stored();
        for (const id of [published.id, 'other-owner']) {
          const batch = [
            await row('incoming', 'existing', 'Replaced'),
            await row('incoming', 'new'),
            await row('incoming', id, 'Should not overwrite'),
          ];
          await assert.rejects(writeKnowledgeChunks(db, profile, 'incoming', batch), /conflict/i);
          assert.deepEqual(await stored(), before);
        }
      },
    );

    await t.test(
      'legacy replacement is confined to its root, profile and unversioned rows',
      async () => {
        const target = 'replaceable';
        const otherProfile = 'local:secondary';
        const previous = await row(target, 'old');
        await writeKnowledgeChunks(db, profile, target, [previous]);
        await writeKnowledgeChunks(db, otherProfile, target, [previous]);
        // Imported metadata may refer to a different root from the authoritative columns.
        await writeKnowledgeChunks(
          db,
          profile,
          'authority',
          [await row(target, 'protected')],
          'edition',
        );
        const replacement = await row(target, 'newer');
        await writeKnowledgeChunks(db, profile, target, [replacement]);
        await writeKnowledgeChunks(db, profile, target, [await row(target, 'newer', 'Revised')]);
        const rows = await stored();
        assert.equal(rows.find((item) => item.id === 'newer')?.excerpt, 'Revised');
        assert.deepEqual(
          rows.filter((item) => item.id === 'old').map((item) => item.embeddingProfile),
          [otherProfile],
        );
        assert.ok(rows.some((item) => item.id === 'edition:protected'));
        await assert.rejects(writeKnowledgeChunks(db, profile, target, []), /empty/i);
        await assert.rejects(
          writeKnowledgeChunks(db, profile, target, [await row('wrong-root', 'wrong')]),
          /root/i,
        );
        assert.deepEqual(await stored(), rows);
      },
    );

    await t.test(
      'the command skips registered roots before embedding and retains the selected legacy root',
      async () => {
        const { reindexSnapshots } = await import('./rag-reindex-snapshots.ts');
        const snapshot = (sourceId, rootSourceId, content) => ({
          sourceId,
          uri: `kb://${sourceId}`,
          title: 'Offline snapshot',
          content,
          metadata: { rootSourceId },
        });
        await db.ragSourceSnapshot.createMany({
          data: [
            snapshot('published-child', root, 'Protected material'),
            snapshot('offline-managers', 'retired', 'Private child under its old root'),
            snapshot('archived-page', 'archive', 'Public archive'),
            snapshot('empty-page', 'blank', '   '),
          ],
        });
        const sends = [];
        const local = {
          embed: async (text) => {
            sends.push(text);
            return embeddings.embed(text);
          },
        };
        const run = async (options) => {
          const reports = {};
          for await (const item of reindexSnapshots(db, local, profile, options)) {
            reports[item.rootSourceId] = item.status;
          }
          return reports;
        };
        const before = await stored();
        assert.deepEqual(await run({ dryRun: true }), {
          [root]: 'skipped_registered',
          retired: 'skipped_registered',
          archive: 'dry_run',
          blank: 'skipped_empty',
        });
        assert.deepEqual(await run({ dryRun: false, sourceFilter: root }), {
          [root]: 'skipped_registered',
        });
        assert.deepEqual(sends, []);
        assert.deepEqual(await stored(), before);
        assert.deepEqual(await run({ dryRun: false }), {
          [root]: 'skipped_registered',
          retired: 'skipped_registered',
          archive: 'indexed',
          blank: 'skipped_empty',
        });
        assert.equal(sends.length, 1);
        assert.match(sends[0], /Public archive/);
        const after = await stored();
        assert.equal(after.length, before.length + 1);
        assert.deepEqual(
          after.filter((item) => !item.excerpt.includes('Public archive')),
          before,
        );
        const child = await row('retired', 'stale-child');
        child.chunk.metadata.sourceId = 'offline-managers';
        await assert.rejects(writeKnowledgeChunks(db, profile, 'retired', [child]), /registered/i);
        assert.deepEqual(await stored(), after);
      },
    );
    await t.test(
      'an old root replacement leaves independently registered children untouched',
      async () => {
        const parent = 'old-parent';
        const child = await row(parent, 'former-child');
        child.chunk.metadata.sourceId = 'promoted';
        await writeKnowledgeChunks(db, profile, parent, [child]);
        await db.knowledgeSource.create({
          data: { id: 'promoted', uri: 'kb://promoted', title: 'Promoted', owner: 'Training' },
        });
        await writeKnowledgeChunks(db, profile, parent, [await row(parent, 'remaining')]);
        const before = await stored();
        assert.ok(before.some((item) => item.id === child.chunk.id));
        await assert.rejects(
          writeKnowledgeChunks(db, profile, parent, [
            await row(parent, child.chunk.id, 'Replacement'),
          ]),
          /conflict/i,
        );
        assert.deepEqual(await stored(), before);
      },
    );

    await t.test(
      'Hobby reindexes one complete source at a time and leaves oversized roots intact',
      async (context) => {
        const previous = process.env;
        context.after(() => {
          process.env = previous;
        });
        process.env = { ...previous, DEPLOYMENT_PROFILE: 'hobby', HOBBY_USAGE_PERCENT: '0' };
        const { reindexSnapshots } = await import('./rag-reindex-snapshots.ts');
        const run = (sourceFilter) =>
          reindexSnapshots(db, embeddings, profile, { dryRun: false, sourceFilter }).next();
        const snapshot = (sourceId, rootSourceId, content = 'Training') => ({
          sourceId,
          content,
          metadata: { rootSourceId },
          title: sourceId,
          uri: 'kb://' + sourceId,
        });
        await db.ragSourceSnapshot.createMany({
          data: [
            ...Array.from({ length: 21 }, (_, i) => snapshot('overflow-' + i, 'overflow')),
            snapshot('large-text', 'large-text', 'x'.repeat(262_145)),
            snapshot('target-a', 'target'),
            snapshot('target-b', 'target'),
          ],
        });
        await writeKnowledgeChunks(db, profile, 'overflow', [await row('overflow', 'previous')]);
        const before = await stored();
        await assert.rejects(run(undefined), /--source/);
        const dry = await reindexSnapshots(db, embeddings, profile, {
          dryRun: true,
          sourceFilter: 'target',
        }).next();
        assert.equal(dry.value.status, 'dry_run');
        process.env.HOBBY_USAGE_PERCENT = '85';
        await assert.rejects(run('target'), /Hobby.*budget/i);
        assert.deepEqual(await db.$queryRaw`SELECT daily_count FROM hobby_usage`, []);
        assert.deepEqual(await stored(), before);
        process.env.HOBBY_USAGE_PERCENT = '0';
        await assert.rejects(run('overflow'), /Hobby.*files/i);
        await assert.rejects(run('large-text'), /Hobby.*text/i);
        assert.deepEqual(await stored(), before);
        const { value } = await run('target');
        assert.equal(value.status, 'indexed');
        assert.equal(value.snapshotCount, 2);
        assert.deepEqual(await db.$queryRaw`SELECT daily_count FROM hobby_usage`, [
          { daily_count: 3 },
        ]);
        assert.equal((await stored()).length, before.length + 2);
      },
    );

    await t.test('registration during embedding prevents a stale snapshot write', async () => {
      const { reindexSnapshots } = await import('./rag-reindex-snapshots.ts');
      const sourceId = 'register-during-embedding';
      const page = { uri: 'kb://register', title: 'Training' };
      await db.ragSourceSnapshot.create({
        data: { ...page, sourceId, content: 'Legacy training' },
      });
      const before = await stored();
      const provider = {
        async embed(text) {
          await db.knowledgeSource.create({
            data: { ...page, id: sourceId, owner: 'Training', enabled: false },
          });
          return embeddings.embed(text);
        },
      };
      const command = reindexSnapshots(db, provider, profile, {
        dryRun: false,
        sourceFilter: sourceId,
      });
      await assert.rejects(command.next(), /registered/i);
      assert.deepEqual(await stored(), before);
    });
  }, false);
});
