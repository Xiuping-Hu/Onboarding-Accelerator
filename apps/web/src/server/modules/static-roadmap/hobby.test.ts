import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/generated/prisma/client';
import { LocalHashEmbeddingService } from '../../embeddingService';
import type { PrismaTransaction } from '../../infrastructure/prisma/prismaTypes';
import {
  enqueueStaticRoadmapRefreshForPublication,
  staticRoadmapPublicationConfigFromEnv,
} from './publicationHook';
import { StaticRoadmapPrismaRepository } from './repository';
import { createStaticRoadmapCronController } from './staticRoadmapCron.controller';

process.env.DEPLOYMENT_PROFILE = 'hobby';
process.env.STATIC_ROADMAP_ENABLED = 'true';
process.env.STATIC_ROADMAP_REFRESH_CLAIMS_ENABLED = 'true';
process.env.EMBEDDING_PROVIDER = 'openai';

void test('Hobby authenticates roadmap heartbeats before skipping disabled and enabled schedules', async () => {
  const context = (authorized: boolean) => ({
    request: new NextRequest('https://example.test/api/internal/static-roadmap/cron', {
      headers: authorized ? { authorization: 'Bearer example' } : {},
    }),
    requestId: 'fixture',
    params: {},
  });
  for (const enabled of [false, true]) {
    const unexpected = async (): Promise<never> => {
      throw new Error('A paused schedule must not run workers.');
    };
    const controller = createStaticRoadmapCronController({
      enabled,
      secret: 'example',
      bootstrapRequestId: 'operator-id',
      service: enabled
        ? { bootstrap: unexpected, processNextRefresh: unexpected, processUserSyncs: unexpected }
        : undefined,
    });
    assert.equal((await controller.run(context(false))).status, 401);
    const result = await controller.run(context(true));
    assert.equal(result.status, 200);
    assert.equal(result.kind, 'json');
    assert.deepEqual(result.body, { ok: true, skipped: 'hobby' });
  }
});

void test('Hobby keeps roadmap governance enabled but never queues a healthy publication', async () => {
  const config = staticRoadmapPublicationConfigFromEnv();
  assert.equal(config.enabled, true);
  assert.equal(config.embeddingProfileId, 'local:hash-v1:1536');
  assert.equal(config.refreshClaimsEnabled, false);
  const sourceId = config.authoritativeSourceId;
  const transaction = {
    knowledgeSource: {
      findUnique: async () => ({
        id: sourceId,
        enabled: true,
        accessScope: 'all_users',
        currentVersionId: 'new',
        currentVersion: { id: 'new', status: 'published' },
      }),
    },
  } as unknown as PrismaTransaction;
  const result = await enqueueStaticRoadmapRefreshForPublication(transaction, {
    sourceId,
    sourceVersionId: 'new',
    publicationEventId: 'new-event',
  });
  assert.deepEqual(result, { kind: 'ignored' });
});

void test('Hobby manual workers leave stored refresh and rollout queues untouched', async () => {
  const repository = new StaticRoadmapPrismaRepository(
    {} as PrismaClient,
    new LocalHashEmbeddingService(),
    { ...staticRoadmapPublicationConfigFromEnv(), refreshClaimsEnabled: true },
  );
  assert.deepEqual(await repository.bootstrap('manual'), { kind: 'ignored' });
  assert.equal(await repository.claimNextRefresh('worker'), null);
  assert.equal((await repository.processUserSyncBatch('worker', 50)).processed, 0);
});
