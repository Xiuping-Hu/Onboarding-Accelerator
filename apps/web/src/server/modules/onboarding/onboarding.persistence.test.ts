import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { LegacyWorkspaceOnboardingState } from '@onboarding/shared';
import { AppError } from '../../core/errors/appError';
import { createPrismaClient } from '../../infrastructure/prisma/prismaClient';
import { PrismaSessionRepository } from '../../postgresSessionRepository';
import { InMemorySessionRepository, type SessionRepository } from '../../sessionRepository';
import { withMigratedDatabase } from '../../testing/migratedDatabase';
import { PrismaOnboardingRepository } from './onboarding.prisma.repository';
import { FileOnboardingRepository, type OnboardingRepository } from './onboarding.repository';
import { OnboardingService } from './onboarding.service';

void test('file roadmap persistence', async (t) => {
  const dir = await mkdtemp(join(import.meta.dirname, '.onboarding-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await verifyPersistence(
    t,
    new InMemorySessionRepository(),
    () => new FileOnboardingRepository(join(dir, 'plans.json')),
  );
});

void test('migrated Prisma roadmap persistence', async (t) => {
  await withMigratedDatabase(async (connectionString) => {
    const db = createPrismaClient({ connectionString, max: 1, ssl: false });
    try {
      await verifyPersistence(
        t,
        new PrismaSessionRepository(db),
        () => new PrismaOnboardingRepository(db),
      );
    } finally {
      await db.$disconnect();
    }
  });
});

function active(state: LegacyWorkspaceOnboardingState) {
  assert.equal(state.status, 'ready');
  return state.projection;
}

const conflict = (error: unknown) => error instanceof AppError && error.status === 409;
const complete = {
  expectedRevision: 0,
  idempotencyKey: 'complete-handbook',
  source: 'tasks_ui',
  status: 'completed',
} as const;

async function verifyPersistence(
  t: TestContext,
  sessions: SessionRepository,
  open: () => OnboardingRepository,
) {
  async function fixture() {
    const actor = { id: randomUUID(), role: 'user' };
    const { id } = await sessions.create({ title: 'Roadmap persistence' }, actor.id);
    const repo = open();
    const service = new OnboardingService(repo, sessions);
    const request = {
      clientRequestId: 'create-first',
      title: 'Orientation',
      stages: [
        {
          stableKey: 'start',
          title: 'Start',
          description: 'Start here',
          position: 1,
          tasks: [
            { stableKey: 'handbook', title: 'Read the handbook' },
            { stableKey: 'training', title: 'Training' },
          ],
        },
      ],
    };
    const plan = active((await service.create(id, request, actor)).state);
    const taskId = plan.tasks.find((task) => task.stableKey === 'handbook')!.id;
    const read = () => open().getActive(id, actor.id);
    const replace = async () => {
      const impact = await service.cancellationImpact(id, actor);
      const cancel = {
        idempotencyKey: 'cancel-first',
        expectedPlanRevision: impact.planRevision,
        impactHash: impact.impactHash,
        reason: 'Role changed',
      };
      await service.cancel(id, cancel, actor);
      const next = await service.create(
        id,
        { ...request, clientRequestId: 'create-second', title: 'Replacement' },
        actor,
      );
      return { cancel, replacement: active(next.state) };
    };
    return { id, service, repo, actor, request, plan, taskId, read, replace };
  }

  for (const operation of ['cancel', 'edit'] as const) {
    await t.test(
      `a pending ${operation} cannot target a replacement at the same revision`,
      async () => {
        const { id, service, repo, actor, plan, read, replace } = await fixture();
        const impact = await service.cancellationImpact(id, actor);
        // Commit the replacement between service validation and the original repository write.
        const writer = open();
        let nextId: string | undefined;
        if (operation === 'cancel') {
          repo.cancelPlan = async (input) => {
            repo.cancelPlan = writer.cancelPlan.bind(writer);
            nextId = (await replace()).replacement.planId;
            return writer.cancelPlan(input);
          };
          await assert.rejects(
            service.cancel(
              id,
              {
                idempotencyKey: 'late-cancel',
                expectedPlanRevision: 0,
                impactHash: impact.impactHash,
                reason: 'Delayed',
              },
              actor,
            ),
            conflict,
          );
        } else {
          repo.mutatePlan = async (input) => {
            nextId = (await replace()).replacement.planId;
            return writer.mutatePlan(input);
          };
          await assert.rejects(
            service.applyCommand(
              id,
              {
                idempotencyKey: 'late-edit',
                expectedPlanRevision: 0,
                command: { type: 'set_metadata', title: 'Stale' },
              },
              actor,
            ),
            conflict,
          );
        }
        const stored = await read();
        assert.ok(stored && nextId && nextId !== plan.planId);
        assert.equal(stored.plan.id, nextId);
        assert.equal(stored.plan.revision, 0);
        assert.equal(stored.definition.title, 'Replacement');
        assert.equal((await repo.listRevisionEvents(plan.planId, actor.id)).length, 2);
        assert.equal((await repo.listRevisionEvents(nextId, actor.id)).length, 1);
      },
    );
  }

  await t.test(
    'replaying old creation and cancellation returns the active plan without changing it',
    async () => {
      const { id, service, actor, request, replace, read } = await fixture();
      const { cancel, replacement } = await replace();
      const before = await read();
      const replay = await service.create(id, request, actor);
      assert.equal(replay.idempotentReplay, true);
      assert.equal(active(replay.state).planId, replacement.planId);
      assert.equal(active(await service.cancel(id, cancel, actor)).planId, replacement.planId);
      assert.deepEqual(await read(), before);
    },
  );

  await t.test(
    'a late progress replay after completion does not attempt to reopen the task',
    async () => {
      const { id, service, actor, taskId, read } = await fixture();
      const start = { ...complete, status: 'in_progress' as const, idempotencyKey: 'start' };
      await service.transitionTask(id, taskId, start, actor);
      await service.transitionTask(id, taskId, { ...complete, expectedRevision: 1 }, actor);
      const before = await read();
      const replay = await service.transitionTask(id, taskId, start, actor);
      assert.equal(replay.idempotentReplay, true);
      assert.equal(active(replay.state).progress.completedTaskCount, 1);
      assert.deepEqual(await read(), before);
    },
  );

  await t.test(
    'undo survives a completion replay and the key cannot be reused at a newer revision',
    async () => {
      const { id, service, actor, taskId, read } = await fixture();
      await service.transitionTask(id, taskId, complete, actor);
      const undo = {
        ...complete,
        status: 'not_started' as const,
        expectedRevision: 1,
        idempotencyKey: 'undo',
      };
      await assert.rejects(service.transitionTask(id, taskId, undo, actor), conflict);
      await service.transitionTask(id, taskId, undo, { ...actor, role: 'admin' });
      const replay = await service.transitionTask(id, taskId, complete, actor);
      assert.equal(replay.idempotentReplay, true);
      assert.equal(active(replay.state).progress.completedTaskCount, 0);
      await assert.rejects(
        service.transitionTask(id, taskId, { ...complete, expectedRevision: 2 }, actor),
        conflict,
      );
      const stored = await read();
      const task = stored?.tasks.find((row) => row.id === taskId);
      assert.equal(stored?.plan.revision, 2);
      assert.equal(task?.revision, 2);
      assert.equal(task?.status, 'not_started');
      assert.equal(task?.completedAt, undefined);
      assert.equal(task?.completedBy, undefined);
    },
  );

  await t.test(
    'criteria changes invalidate a first completion and preserve a confirmed reset on replay',
    async () => {
      const { id, service, actor, taskId, read, plan } = await fixture();
      const changeCriteria = (expectedPlanRevision: number, completionCriteria: string) => ({
        idempotencyKey: `criteria-${expectedPlanRevision}`,
        expectedPlanRevision,
        command: {
          type: 'update_task' as const,
          taskKey: 'handbook',
          patch: { completionCriteria },
        },
      });
      await service.applyCommand(id, changeCriteria(0, 'Pass the quiz'), actor);
      await assert.rejects(service.transitionTask(id, taskId, complete, actor), conflict);
      const stored = await read();
      assert.equal(stored?.definition.supersedesVersionId, plan.definitionVersionId);
      assert.equal(stored?.tasks.find((task) => task.id === taskId)?.revision, 1);
      const accepted = { ...complete, expectedRevision: 1 };
      await service.transitionTask(id, taskId, accepted, actor);
      assert.equal((await read())?.tasks.find((task) => task.id === taskId)?.status, 'completed');

      const reset = changeCriteria(2, 'Pass the practical exam');
      const { impact } = await service.commandImpact(id, reset, actor);
      assert.equal(impact.completedTasksReset, 1);
      await service.applyCommand(id, { ...reset, destructiveImpactHash: impact.impactHash }, actor);
      assert.equal(
        (await service.transitionTask(id, taskId, accepted, actor)).idempotentReplay,
        true,
      );
      const current = await read();
      const task = current?.tasks.find((row) => row.id === taskId);
      assert.equal(current?.definition.supersedesVersionId, stored?.definition.id);
      assert.equal(current?.plan.revision, 3);
      assert.equal(task?.revision, 3);
      assert.equal(task?.status, 'not_started');
      assert.equal(task?.completedBy, undefined);
      assert.equal(task?.completedAt, undefined);
    },
  );

  await t.test(
    'an unrelated task completion does not invalidate a pending task revision',
    async () => {
      const { id, service, repo, actor, taskId, plan, read } = await fixture();
      const trainingId = plan.tasks.find((task) => task.stableKey === 'training')!.id;
      const writer = new OnboardingService(open(), sessions);
      repo.transitionTask = async (input) => {
        await writer.transitionTask(
          id,
          trainingId,
          { ...complete, idempotencyKey: 'training' },
          actor,
        );
        return open().transitionTask(input);
      };
      await service.transitionTask(id, taskId, complete, actor);
      const stored = await read();
      assert.equal(stored?.plan.revision, 2);
      assert.ok(stored?.tasks.every((task) => task.status === 'completed' && task.revision === 1));
    },
  );

  for (const change of ['retire', 'require training'] as const) {
    await t.test(`a pending completion respects a concurrent edit to ${change}`, async () => {
      const { id, service, repo, actor, taskId, read } = await fixture();
      repo.transitionTask = async (input) => {
        await service.applyCommand(
          id,
          {
            idempotencyKey: 'change-task',
            expectedPlanRevision: 0,
            command:
              change === 'retire'
                ? { type: 'delete_task', taskKey: 'handbook' }
                : {
                    type: 'update_task',
                    taskKey: 'handbook',
                    patch: { dependsOnTaskKeys: ['training'] },
                  },
          },
          actor,
        );
        return open().transitionTask(input);
      };
      await assert.rejects(
        service.transitionTask(id, taskId, complete, actor),
        (error: unknown) =>
          conflict(error) ||
          (change === 'retire' && error instanceof AppError && error.status === 404),
      );
      const stored = await read();
      assert.equal(stored?.plan.revision, 1);
      assert.equal(
        stored?.tasks.find((row) => row.id === taskId)?.status,
        change === 'retire' ? undefined : 'not_started',
      );
    });
  }
}
