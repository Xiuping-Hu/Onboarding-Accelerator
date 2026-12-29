import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
import type { AnswerProvider } from '../core/ports/answerProvider';
import { localHashEmbeddingProfile } from '../embeddingProfile';
import { LocalHashEmbeddingService } from '../embeddingService';
import { createPrismaClient } from '../infrastructure/prisma/prismaClient';
import { createStaticRoadmapService } from '../modules/static-roadmap/factory';
import type { GeneratedStaticRoadmap, StaticRoadmapConfig } from '../modules/static-roadmap/types';
import { formatVector } from '../pgvectorKnowledgeBase';
import { withMigratedDatabase } from './migratedDatabase';

const sourceId = 'fixture-first-week';
const versionId = 'fixture-first-week-v1';
const guide = 'First week guide';
const excerpt =
  'During your first week, read the welcome guide to learn your team responsibilities. ' +
  'Then set up your workspace and check that your tools open. ' +
  'Only after setup, complete the security checklist and review each control.';
const config: StaticRoadmapConfig = {
  enabled: true,
  refreshClaimsEnabled: true,
  authoritativeSourceId: sourceId,
  embeddingProfileId: localHashEmbeddingProfile,
  retrievalLimitPerQuery: 1,
  userSyncBatchSize: 5,
  maxRefreshAttempts: 1,
  maxUserSyncAttempts: 1,
  leaseMs: 120_000,
  retryBaseMs: 1_000,
  objectiveVersion: 'global-onboarding-v1',
  retrievalConfigVersion: 'snapshot-pgvector-v1',
  retrievalQuerySetVersion: 'onboarding-queries-v1',
  generatorSchemaVersion: 'static-roadmap-v1',
  promptVersion: 'static-roadmap-prompt-v1',
  provider: 'local',
  model: 'first-week-fixture',
  decodingConfigVersion: 'fixed-v1',
};

const answers: AnswerProvider = {
  async answer() {
    throw new Error('The fixture supports structured roadmap generation only.');
  },
  async generateStructured({ prompt }) {
    // Cite the ID captured by the worker, never a fabricated source reference.
    const evidenceId = /^\[([^\]]+)\] First week guide$/m.exec(prompt)?.[1];
    assert.ok(evidenceId && prompt.includes(excerpt), 'Expected the retrieved first-week guide.');
    const sourceReferenceIds = [evidenceId];
    const roadmap: GeneratedStaticRoadmap = {
      title: 'First Week Onboarding',
      sourceReferences: sourceReferenceIds,
      stages: [
        {
          stableKey: 'first-week',
          position: 1,
          title: 'First week essentials',
          description: 'Get to know your team, prepare your workspace and review security.',
          // Undated tasks are ordered by stable key in the server's upcoming list.
          tasks: [
            {
              stableKey: 'step-1-welcome',
              title: 'Read the welcome guide',
              completionCriteria: 'Identify your team responsibilities in the welcome guide.',
              sourceReferenceIds,
            },
            {
              stableKey: 'step-2-workspace',
              title: 'Set up your workspace',
              completionCriteria: 'Check that each workspace tool opens.',
              dependsOnTaskKeys: ['step-1-welcome'],
              sourceReferenceIds,
            },
            {
              stableKey: 'step-3-security',
              title: 'Complete the security checklist',
              completionCriteria: 'Review each control on the security checklist.',
              dependsOnTaskKeys: ['step-2-workspace'],
              sourceReferenceIds,
            },
          ],
        },
      ],
    };
    return { content: JSON.stringify(roadmap) };
  },
};

export function createFixtureRoadmapService(db: PrismaClient) {
  return createStaticRoadmapService({
    db,
    answers,
    config,
    embeddings: new LocalHashEmbeddingService(),
  });
}

async function seed(db: PrismaClient, actorId: string) {
  await db.user.create({
    data: { id: actorId, email: 'learner@example.invalid', displayName: 'Example Learner' },
  });
  const uri = 'https://onboarding.example.invalid/first-week';
  await db.knowledgeSource.create({
    data: { id: sourceId, uri, title: guide, owner: 'fixture', accessScope: 'all_users' },
  });
  const publishedAt = new Date();
  await db.knowledgeSourceVersion.create({
    data: {
      id: versionId,
      sourceId,
      status: 'published',
      publishedAt,
      upstreamUpdatedAt: publishedAt,
      contentHash: createHash('sha256').update(excerpt).digest('hex'),
    },
  });
  const vector = formatVector(await new LocalHashEmbeddingService().embed(excerpt));
  await db.$executeRaw`
    INSERT INTO knowledge_chunks
      (id, source_id, source_version_id, embedding_profile, embedding, title, excerpt, section_key, metadata)
    VALUES ('first-week-guide', ${sourceId}, ${versionId}, ${localHashEmbeddingProfile},
      ${vector}::vector, ${guide}, ${excerpt}, 'first-week', '{"accessScope":"all_users"}'::jsonb)
  `;
  await db.knowledgeSource.update({
    where: { id: sourceId },
    data: { currentVersionId: versionId },
  });

  const service = createFixtureRoadmapService(db);
  const queued = await service.bootstrap('first-week-fixture');
  assert.equal(queued.kind, 'enqueued');
  const { refresh, userSyncs } = await service.process('first-week-worker');
  assert.equal(refresh.status, 'published', refresh.error);
  assert.equal(userSyncs.applied, 1);
  const initial = await service.getForUser(actorId);
  assert.equal(initial.status, 'ready');
  const welcome = initial.userState.tasks.find((task) => task.stableKey === 'step-1-welcome');
  assert.ok(welcome);
  const result = await service.transitionTask(actorId, welcome.taskInstanceId, {
    status: 'completed',
    expectedTaskRevision: welcome.taskRevision,
    expectedStateRevision: initial.userState.stateRevision,
    clientRequestId: randomUUID(),
  });
  assert.equal(result.kind, 'updated');
}

/** The temporary socket exists only for the callback. Close clients opened by the caller there. */
export async function withRoadmapFixture<T>(
  run: (input: { databaseUrl: string; actorId: string; sourceId: string }) => Promise<T>,
): Promise<T> {
  return withMigratedDatabase(async (databaseUrl) => {
    const actorId = randomUUID();
    const db = createPrismaClient({ connectionString: databaseUrl, max: 1, ssl: false });
    try {
      await seed(db, actorId);
    } finally {
      await db.$disconnect();
    }
    return run({ databaseUrl, actorId, sourceId });
  });
}
