import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPrismaClient } from '../../infrastructure/prisma/prismaClient';
import { createFixtureRoadmapService, withRoadmapFixture } from '../../testing/roadmapFixture';

void test('Hobby reads authorized published roadmaps without starting rollout jobs', async (t) => {
  process.env.DEPLOYMENT_PROFILE = 'standard';
  await withRoadmapFixture(async ({ databaseUrl, actorId, sourceId }) => {
    process.env.DEPLOYMENT_PROFILE = 'hobby';
    const db = createPrismaClient({ connectionString: databaseUrl, max: 1 });
    try {
      const service = createFixtureRoadmapService(db);
      const before = await service.getForUser(actorId);
      assert.equal(before.status, 'ready');
      assert.equal(before.userState.progress.completedTaskCount, 1);
      await t.test('new users do not build up jobs while processing is paused', async () => {
        const other = await db.user.create({
          data: { email: 'another@example.invalid', displayName: 'Another learner' },
        });
        assert.equal((await service.getForUser(other.id)).status, 'empty');
        assert.equal(await db.onboardingRoadmapUserSync.count({ where: { userId: other.id } }), 0);
      });
      await t.test(
        'already synchronized content is hidden if live source authorization changes',
        async () => {
          const reference = before.roadmap.sourceReferences[0]!;
          for (const data of [{ enabled: false }, { enabled: true, accessScope: 'private' }]) {
            await db.knowledgeSource.update({ where: { id: sourceId }, data });
            assert.equal((await service.getForUser(actorId)).status, 'empty');
            assert.equal(await service.resolveEvidenceForUser(actorId, reference.id), null);
          }
        },
      );
    } finally {
      await db.$disconnect();
    }
  });
});
