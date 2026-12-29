import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { deriveAllTasks, deriveUpcomingTasks } from '@/features/workspace/workspaceDashboardModel';
import { createPrismaClient } from '../../infrastructure/prisma/prismaClient';
import { createFixtureRoadmapService, withRoadmapFixture } from '../../testing/roadmapFixture';

void test('published pgvector evidence produces a durable, owner-scoped first-week workflow', async () => {
  const percent = await withRoadmapFixture(async ({ databaseUrl, actorId, sourceId }) => {
    const open = () => createPrismaClient({ connectionString: databaseUrl, max: 1, ssl: false });
    const db = open();
    try {
      const service = createFixtureRoadmapService(db);
      const before = await service.getForUser(actorId);
      assert.equal(before.status, 'ready');
      assert.equal(before.roadmap.title, 'First Week Onboarding');
      assert.equal(before.roadmap.versionNumber, 1);
      assert.equal(before.userState.appliedVersionId, before.roadmap.versionId);
      assert.equal(before.userState.progress.percentComplete, 33);
      assert.equal(before.userState.progress.completedTaskCount, 1);
      assert.equal(before.unreadNoticeCount, 0);
      const [reference] = before.roadmap.sourceReferences;
      assert.ok(reference);
      const evidence = await service.resolveEvidenceForUser(actorId, reference.id);
      assert.equal(evidence?.sourceId, sourceId);
      assert.match(evidence?.excerpt ?? '', /security checklist/);
      assert.equal(evidence?.embeddingProfileId, 'local:hash-v1:1536');
      const tasks = deriveAllTasks(before);
      assert.deepEqual(
        tasks.map((task) => task.title),
        ['Read the welcome guide', 'Set up your workspace', 'Complete the security checklist'],
      );
      const [done, next, locked] = tasks;
      assert.ok(done && next && locked);
      assert.equal(done.status, 'completed');
      assert.equal(done.completedBy, actorId);
      assert.equal(next.recommended, true);
      assert.equal(next.lockedReason, undefined);
      assert.ok(locked.lockedReason?.includes(next.title));
      const upcoming = deriveUpcomingTasks(before);
      assert.deepEqual(
        upcoming.items.map((task) => task.title),
        [next.title, locked.title],
      );
      assert.deepEqual(
        before.userState.upcomingTasks.map((task) => task.stableKey),
        [next.stableKey, locked.stableKey],
      );

      const complete = (task: typeof next, stateRevision = before.userState.stateRevision) => ({
        status: 'completed' as const,
        expectedTaskRevision: task.taskRevision,
        expectedStateRevision: stateRevision,
        clientRequestId: randomUUID(),
      });
      const early = complete(locked);
      const blocked = await service.transitionTask(actorId, locked.taskInstanceId, early);
      assert.equal(blocked.kind, 'conflict');
      assert.equal(blocked.latest.status, 'ready');
      assert.equal(blocked.latest.userState.stateRevision, before.userState.stateRevision);
      assert.equal(
        await db.onboardingTaskEvent.count({ where: { taskId: locked.taskInstanceId } }),
        0,
      );

      const other = await db.user.create({
        data: { email: 'other@example.invalid', displayName: 'Other learner' },
      });
      assert.equal(await service.resolveEvidenceForUser(other.id, reference.id), null);
      await service.getForUser(other.id);
      assert.equal((await service.processUserSyncs('second-learner')).applied, 1);
      const separate = await service.getForUser(other.id);
      assert.equal(separate.status, 'ready');
      assert.equal(separate.userState.appliedVersionId, before.roadmap.versionId);
      assert.equal(separate.userState.progress.completedTaskCount, 0);
      assert.equal(
        (await service.resolveEvidenceForUser(other.id, reference.id))?.sourceId,
        sourceId,
      );
      assert.equal(
        (await service.transitionTask(other.id, next.taskInstanceId, complete(next))).kind,
        'not_found',
      );
      const request = complete(next);
      const saved = await service.transitionTask(actorId, next.taskInstanceId, request);
      assert.equal(saved.kind, 'updated');
      assert.equal(saved.stateRevision, before.userState.stateRevision + 1);
      assert.equal(
        (await service.transitionTask(actorId, next.taskInstanceId, request)).kind,
        'replay',
      );
      assert.equal(
        await db.onboardingTaskEvent.count({ where: { taskId: next.taskInstanceId } }),
        1,
      );
      assert.equal(
        (await service.transitionTask(actorId, locked.taskInstanceId, early)).kind,
        'conflict',
      );
    } finally {
      await db.$disconnect();
    }

    const reopened = open();
    try {
      const service = createFixtureRoadmapService(reopened);
      const advanced = await service.getForUser(actorId);
      assert.equal(advanced.status, 'ready');
      assert.equal(advanced.userState.progress.percentComplete, 67);
      const upcoming = deriveUpcomingTasks(advanced);
      assert.equal(upcoming.items.length, 1);
      const [last] = upcoming.items;
      assert.ok(last);
      assert.equal(last.title, 'Complete the security checklist');
      assert.equal(last.lockedReason, undefined);
      assert.equal(last.recommended, true);
      const result = await service.transitionTask(actorId, last.taskInstanceId, {
        status: 'completed',
        expectedTaskRevision: last.taskRevision,
        expectedStateRevision: advanced.userState.stateRevision,
        clientRequestId: randomUUID(),
      });
      assert.equal(result.kind, 'updated');
      const finished = await service.getForUser(actorId);
      assert.equal(finished.status, 'ready');
      assert.deepEqual(finished.userState.upcomingTasks, []);
      assert.equal(finished.userState.progress.completedTaskCount, 3);
      return finished.userState.progress.percentComplete;
    } finally {
      await reopened.$disconnect();
    }
  });
  assert.equal(percent, 100);
});
