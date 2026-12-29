import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PostgresStore } from '@mastra/pg';
import { createPrismaClient } from '../../infrastructure/prisma/prismaClient';
import { PrismaKnowledgeMapRepository } from '../../knowledgeMapService';
import { NoopLogService } from '../../logService';
import { PrismaSessionRepository } from '../../postgresSessionRepository';
import { withMigratedDatabase } from '../../testing/migratedDatabase';
import { KnowledgeMapService } from '../knowledge-maps/knowledgeMap.application.service';
import type { RagRetriever } from '../rag/rag.service';
import { WORKFLOW_VERSION } from './ragWorkflow.contracts';
import { PrismaRagWorkflowRepository } from './ragWorkflow.repository';
import { createRagWorkflowRuntime } from './ragWorkflow.runtime';
import { RagWorkflowService } from './ragWorkflow.service';
import { createWorkflowToolRegistry } from './ragWorkflow.tools';

const schemaName = 'mastra_workflow';
const request = { message: 'Find it.', clientRequestId: 'restart' };
const clarification = {
  step: 'refinement-checkpoint',
  clarification: 'the onboarding handbook',
} as const;

// pg.Pool.end() can resolve before its socket closes. PGlite retires the
// server-side handler on the next event loop turn and has just two slots.
async function closeStore(store: PostgresStore, shutdown?: () => Promise<void>) {
  const removed = store.pool.totalCount
    ? once(store.pool, 'remove', { signal: AbortSignal.timeout(5000) })
    : undefined;
  try {
    await shutdown?.();
  } finally {
    await store.close();
    await removed;
    await setImmediate();
  }
}

// Start each instance with new Prisma and Mastra pools. Only SQL state survives shutdown.
function connect(connectionString: string, reads: string[][]) {
  const db = createPrismaClient({ connectionString, max: 1, ssl: false });
  const sessions = new PrismaSessionRepository(db);
  const repository = new PrismaRagWorkflowRepository(db);
  const knowledgeMaps = new KnowledgeMapService(
    new PrismaKnowledgeMapRepository(db, ['first', 'second']),
  );
  const resolveAccessScopes = (id: string) => knowledgeMaps.accessScopesFor(id);
  const logs = new NoopLogService();
  const rag: RagRetriever = {
    retrieve: async (query, options) => {
      reads.push(options.allowedAccessScopes ?? []);
      const source = { id: 'handbook', title: 'Handbook', excerpt: 'PRIVATE_SOURCE_BODY' };
      return { query, sources: [source], knowledgeBaseSources: [source], webSources: [] };
    },
  };
  const tools = createWorkflowToolRegistry({
    knowledgeMaps,
    rag,
    logs,
    answers: {
      answer: async () => ({
        kind: 'answered',
        content: 'Open the staff handbook.',
        citationSegments: [{ markdown: 'Open the staff handbook.', sourceIds: ['handbook'] }],
      }),
    },
  });
  const runtime = createRagWorkflowRuntime({
    config: {
      databaseUrl: connectionString,
      postgresSsl: false,
      mastraStorageSchema: schemaName,
      mastraStorageDisableInit: true,
      mastraPostgresPoolMax: 1,
      mastraSnapshotRetentionDays: 1,
    },
    repository,
    dependencies: {
      sessions,
      rag,
      logs,
      tools,
      refreshAuthorization: async (actor) => ({
        ...actor,
        accessScopes: await resolveAccessScopes(actor.actorId),
      }),
    },
  });
  const service = new RagWorkflowService({
    enabled: true,
    sessions,
    runtime,
    repository,
    resolveAccessScopes,
  });
  return {
    db,
    sessions,
    repository,
    service,
    resolveAccessScopes,
    snapshot: async (runId: string) => {
      const workflows = await runtime.storage.getStore('workflows');
      assert.ok(workflows);
      const snapshot = await workflows.loadWorkflowSnapshot({
        workflowName: WORKFLOW_VERSION,
        runId,
      });
      assert.ok(snapshot);
      return snapshot;
    },
    close: async () => {
      try {
        await db.$disconnect();
      } finally {
        await closeStore(runtime.storage, () => runtime.mastra.shutdown());
      }
    },
  };
}

void test('PostgresStore and Prisma resume one authorized run across fresh pools on migrated PGlite', async () => {
  await withMigratedDatabase(async (connectionString) => {
    const address = new URL(connectionString);
    assert.equal(address.hostname, '127.0.0.1');
    assert.ok(address.port);
    const provision = new PostgresStore({
      id: 'workflow-test-init',
      connectionString,
      schemaName,
      max: 1,
      ssl: false,
      disableInit: false,
    });
    try {
      await provision.init();
    } finally {
      await closeStore(provision);
    }

    const reads: string[][] = [];
    const first = connect(connectionString, reads);
    let owner: { id: string };
    let sessionId: string;
    let runId: string;
    try {
      owner = await first.db.user.create({
        data: { email: 'owner@example.invalid', displayName: 'Test Owner' },
        select: { id: true },
      });
      await first.db.knowledgeAudienceMembership.create({
        data: { accountId: owner.id, accessScope: 'first', validFrom: new Date(0) },
      });
      sessionId = (await first.sessions.create({}, owner.id)).id;
      const pending = await first.service.start(sessionId, request, owner, 'start');
      assert.equal(pending.status, 'suspended');
      assert.equal(pending.suspension?.step, clarification.step);
      runId = pending.runId;
      assert.equal((await first.snapshot(runId)).value.status, 'suspended');
    } finally {
      await first.close();
    }

    const next = connect(connectionString, reads);
    try {
      const { db, service, repository } = next;
      const stranger = await db.user.create({
        data: { email: 'other@example.invalid', displayName: 'Other User' },
        select: { id: true },
      });
      assert.equal((await next.snapshot(runId)).status, 'suspended');
      assert.equal((await service.get(sessionId, runId, owner)).status, 'suspended');
      await assert.rejects(service.get(sessionId, runId, stranger), { code: 'NOT_FOUND' });
      await assert.rejects(service.events(sessionId, runId, stranger), { code: 'NOT_FOUND' });
      await assert.rejects(service.resume(sessionId, runId, clarification, stranger, 'foreign'), {
        code: 'NOT_FOUND',
      });
      await assert.rejects(
        service.correct(
          sessionId,
          runId,
          { phaseId: 'phase-knowledge-map-search', reason: 'retry' },
          stranger,
          'foreign',
        ),
        { code: 'NOT_FOUND' },
      );

      await db.knowledgeAudienceMembership.updateMany({
        where: { accountId: owner.id },
        data: { validUntil: new Date(1000) },
      });
      await assert.rejects(service.resume(sessionId, runId, clarification, owner, 'expired'), {
        code: 'FORBIDDEN',
      });
      assert.equal((await next.snapshot(runId)).status, 'suspended');
      assert.equal((await repository.get(runId, owner.id, sessionId))?.status, 'suspended');
      assert.deepEqual(reads, []);

      await db.knowledgeAudienceMembership.create({
        data: { accountId: owner.id, accessScope: 'second' },
      });
      const completed = await service.resume(sessionId, runId, clarification, owner, 'resume');
      assert.equal(completed.status, 'completed');
      assert.equal(completed.result?.corrections, 1);
      assert.deepEqual(completed.result?.evidenceRefs, ['handbook']);
      assert.deepEqual(reads, [['second']]);
      const snapshot = await next.snapshot(runId);
      assert.equal(snapshot.value.status, 'completed');
      assert.equal(snapshot.value.currentPartition, 'complete');
      const row = await repository.get(runId, owner.id, sessionId);
      assert.equal(row?.status, 'completed');
      assert.equal(row.planRevision, 1);
      assert.equal(row.lastFailure, undefined);
      assert.equal(row.safeErrorCode, undefined);
      const audits = await repository.listAudit(runId);
      assert.ok(audits.every((e) => e.actorUserId === owner.id && e.runId === runId));
      for (const event of [
        'refinement.resolved',
        'workflow.resumed',
        'plan.corrected',
        'workflow.completed',
      ]) {
        assert.equal(audits.filter((e) => e.eventType === event).length, 1, event);
      }
      assert.equal(
        audits.find((e) => e.eventType === 'workflow.completed')?.metadata.outcome,
        'recovered',
      );
      assert.ok(!audits.some((e) => e.eventType === 'workflow.failed'));
      const events = await service.events(sessionId, runId, owner);
      assert.doesNotMatch(
        JSON.stringify(events),
        /idempotencyKey|scopes|accessScopes|knowledge_map_unavailable/,
      );
      assert.doesNotMatch(
        JSON.stringify({ snapshot, row, audits }),
        /PRIVATE_SOURCE_BODY|foreign|expired/,
      );
      await db.knowledgeAudienceMembership.deleteMany({
        where: { accountId: owner.id, accessScope: 'second' },
      });
      await db.knowledgeAudienceMembership.updateMany({
        where: { accountId: owner.id },
        data: { validUntil: null },
      });
      assert.deepEqual(await next.resolveAccessScopes(owner.id), ['first']);
      await assert.rejects(service.get(sessionId, runId, owner), { code: 'FORBIDDEN' });
      await assert.rejects(service.events(sessionId, runId, owner), { code: 'FORBIDDEN' });
      await assert.rejects(service.start(sessionId, request, owner, 'changed'), {
        code: 'FORBIDDEN',
      });
      await db.knowledgeAudienceMembership.create({
        data: { accountId: owner.id, accessScope: 'second' },
      });
      const duplicate = await service.start(sessionId, request, owner, 'duplicate');
      assert.equal(duplicate.runId, runId);
      assert.deepEqual(duplicate.result, completed.result);
      assert.doesNotMatch(JSON.stringify(duplicate), /accessScopes|idempotencyKey/);
      await db.user.update({ where: { id: owner.id }, data: { isActive: false } });
      assert.deepEqual(await next.resolveAccessScopes(owner.id), []);
      await assert.rejects(service.get(sessionId, runId, owner), { code: 'FORBIDDEN' });
      await assert.rejects(service.events(sessionId, runId, owner), { code: 'FORBIDDEN' });
      await assert.rejects(service.start(sessionId, request, owner, 'duplicate'), {
        code: 'FORBIDDEN',
      });
      assert.equal((await repository.listAudit(runId)).length, audits.length);
      assert.deepEqual(reads, [['second']]);
    } finally {
      await next.close();
    }
  });
});
