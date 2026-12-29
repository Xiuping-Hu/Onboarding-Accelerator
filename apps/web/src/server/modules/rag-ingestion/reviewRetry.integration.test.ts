import assert from 'node:assert/strict';
import test from 'node:test';
import { localHashEmbeddingProfile } from '../../embeddingProfile';
import {
  publishSourceVersion,
  reviewSourceVersion,
  rollbackSourceVersion,
} from '../../ragIngestion/sourceVersionWriter';
import { registerHandbook, withTestDatabase } from './fixtures/ingestion';

void test('manual review guards the decision and publication in one transaction', async (t) => {
  await withTestDatabase(async (db) => {
    const current = async (id: string) =>
      (await db.knowledgeSource.findUniqueOrThrow({ where: { id } })).currentVersionId;
    const versionStatus = async (id: string) =>
      (await db.knowledgeSourceVersion.findUniqueOrThrow({ where: { id } })).status;
    const runStatus = async (id: string) =>
      (await db.ingestionRun.findUniqueOrThrow({ where: { id } })).status;
    const decisions = (runId: string) =>
      db.ingestionRunEvent.findMany({
        where: { runId, eventType: { in: ['version_published', 'candidate_rejected'] } },
        select: { eventType: true },
      });
    await t.test('concurrent approvals of one run produce one publication', async () => {
      const { stage } = await registerHandbook(db, { id: 'race' });
      const { approval } = await stage('A');
      const attempts = await Promise.allSettled([
        reviewSourceVersion(db, approval),
        reviewSourceVersion(db, approval),
      ]);
      assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
      for (const attempt of attempts) {
        if (attempt.status === 'rejected')
          assert.match(String(attempt.reason), /reviewable candidate/);
      }
      const count = await db.ingestionRunEvent.count({
        where: { runId: approval.runId, eventType: 'version_published' },
      });
      assert.equal(count, 1);
    });

    await t.test('a delayed approval cannot republish a superseded edition', async () => {
      const { source, stage } = await registerHandbook(db);
      const a = await stage('A');
      async function state() {
        const current = await db.knowledgeSource.findUniqueOrThrow({ where: { id: source.id } });
        const version = await db.knowledgeSourceVersion.findUniqueOrThrow({
          where: { id: a.version },
        });
        const publications = await db.ingestionRunEvent.count({
          where: { runId: a.approval.runId, eventType: 'version_published' },
        });
        return { current: current.currentVersionId, statusA: version.status, publications };
      }

      // Delay only delivery of the real read. Other requests use the unextended client.
      let expected: Awaited<ReturnType<typeof state>> | undefined;
      const delayed = db.$extends({
        query: {
          ingestionRun: {
            async findUnique({ args, query }) {
              const result = await query(args);
              await reviewSourceVersion(db, a.approval);
              const b = await stage('B');
              await reviewSourceVersion(db, b.approval);
              expected = await state();
              assert.deepEqual(expected, {
                current: b.version,
                statusA: 'superseded',
                publications: 1,
              });
              return result;
            },
          },
        },
      });
      await assert.rejects(
        reviewSourceVersion(delayed as unknown as typeof db, a.approval),
        /reviewable candidate/,
      );
      assert.ok(expected, 'the retry must overlap the publication of B');
      assert.deepEqual(await state(), expected);
    });

    await t.test('approval and rejection are mutually exclusive', async () => {
      const { source, stage } = await registerHandbook(db, { id: 'opposite-decisions' });
      const a = await stage('A');
      const [approval, rejection] = await Promise.allSettled([
        reviewSourceVersion(db, a.approval),
        reviewSourceVersion(db, { ...a.approval, approve: false }),
      ]);
      const approved = approval.status === 'fulfilled';
      assert.notEqual(approval.status, rejection.status);
      const loser = approved ? rejection : approval;
      assert.equal(loser.status, 'rejected');
      assert.match(String(loser.reason), /reviewable candidate/);
      assert.equal(await runStatus(a.approval.runId), approved ? 'succeeded' : 'cancelled');
      assert.equal(await versionStatus(a.version), approved ? 'published' : 'rejected');
      assert.equal(await current(source.id), approved ? a.version : null);
      assert.deepEqual(await decisions(a.approval.runId), [
        { eventType: approved ? 'version_published' : 'candidate_rejected' },
      ]);
    });

    await t.test('duplicate rejection never publishes or adds another event', async () => {
      const { source, stage } = await registerHandbook(db, { id: 'rejections' });
      const a = await stage('A');
      const rejection = { ...a.approval, approve: false };
      const results = await Promise.allSettled([
        reviewSourceVersion(db, rejection),
        reviewSourceVersion(db, rejection),
      ]);
      assert.equal(results.filter((attempt) => attempt.status === 'fulfilled').length, 1);
      await assert.rejects(reviewSourceVersion(db, a.approval), /reviewable candidate/);
      assert.equal(await current(source.id), null);
      assert.equal(await runStatus(a.approval.runId), 'cancelled');
      assert.equal(await versionStatus(a.version), 'rejected');
      assert.deepEqual(await decisions(a.approval.runId), [{ eventType: 'candidate_rejected' }]);
    });

    await t.test('an inactive source or candidate cannot be approved', async () => {
      const { source, stage } = await registerHandbook(db, { id: 'inactive' });
      const a = await stage('A');
      await db.knowledgeSource.update({ where: { id: source.id }, data: { enabled: false } });
      await assert.rejects(reviewSourceVersion(db, a.approval), /disabled/);
      assert.equal(await versionStatus(a.version), 'candidate');
      await db.knowledgeSource.update({ where: { id: source.id }, data: { enabled: true } });
      await db.knowledgeSourceVersion.update({
        where: { id: a.version },
        data: { status: 'superseded' },
      });
      for (const approve of [true, false]) {
        await assert.rejects(
          reviewSourceVersion(db, { ...a.approval, approve }),
          /reviewable candidate/,
        );
        assert.equal(await versionStatus(a.version), 'superseded');
        assert.equal(await runStatus(a.approval.runId), 'requires_review');
      }
      assert.equal(await current(source.id), null);
      assert.deepEqual(await decisions(a.approval.runId), []);
    });

    await t.test('only an explicit rollback can restore a superseded edition', async () => {
      const { source, stage } = await registerHandbook(db, { id: 'rollback' });
      const a = await stage('A');
      await reviewSourceVersion(db, a.approval);
      const b = await stage('B');
      await reviewSourceVersion(db, b.approval);
      await assert.rejects(
        publishSourceVersion(db, source.id, a.version, { rollback: true }),
        /not eligible/,
      );
      assert.equal(await current(source.id), b.version);
      const rollback = {
        sourceId: source.id,
        sourceVersionId: a.version,
        actor: 'Fixture',
        embeddingProfile: localHashEmbeddingProfile,
      };
      await assert.rejects(
        rollbackSourceVersion(db, { ...rollback, embeddingProfile: 'absent' }),
        /no chunks/,
      );
      const id = await rollbackSourceVersion(db, rollback);
      assert.notEqual(id, a.approval.runId);
      assert.equal(await current(source.id), a.version);
      assert.equal(await versionStatus(a.version), 'published');
      assert.equal(await versionStatus(b.version), 'superseded');
      assert.equal(await runStatus(id), 'succeeded');
      assert.deepEqual(await decisions(id), [{ eventType: 'version_published' }]);
      assert.deepEqual(await decisions(a.approval.runId), [{ eventType: 'version_published' }]);
      assert.equal(
        await db.ingestionRunEvent.count({ where: { runId: id, eventType: 'rollback_requested' } }),
        1,
      );
    });

    await t.test(
      'an event write failure rolls back the decision, pointer and version changes',
      async () => {
        const { source, stage } = await registerHandbook(db, { id: 'event-failure' });
        const a = await stage('A');
        await reviewSourceVersion(db, a.approval);
        const b = await stage('B');
        const failing = db.$extends({
          query: {
            ingestionRunEvent: {
              async create({ args, query }) {
                await query(args);
                throw new Error('synthetic event conflict');
              },
            },
          },
        }) as unknown as typeof db;
        for (const approve of [true, false]) {
          await assert.rejects(
            reviewSourceVersion(failing, { ...b.approval, approve }),
            /synthetic event conflict/,
          );
          assert.equal(await current(source.id), a.version);
          assert.equal(await versionStatus(a.version), 'published');
          assert.equal(await versionStatus(b.version), 'candidate');
          assert.equal(await runStatus(b.approval.runId), 'requires_review');
          assert.deepEqual(await decisions(b.approval.runId), []);
        }
        await reviewSourceVersion(db, b.approval);
        assert.equal(await current(source.id), b.version);
        assert.deepEqual(await decisions(b.approval.runId), [{ eventType: 'version_published' }]);
        await assert.rejects(
          rollbackSourceVersion(failing, {
            sourceId: source.id,
            sourceVersionId: a.version,
            actor: 'Fixture',
            embeddingProfile: localHashEmbeddingProfile,
          }),
          /synthetic event conflict/,
        );
        assert.equal(await current(source.id), b.version);
        assert.equal(await versionStatus(a.version), 'superseded');
        assert.equal(await db.ingestionRun.count({ where: { sourceId: source.id } }), 2);
      },
    );
  });
});
