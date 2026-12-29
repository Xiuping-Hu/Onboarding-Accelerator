import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma } from '../../../generated/prisma/client';
import type { PrismaDatabase } from '../../infrastructure/prisma/prismaTypes';
import { InMemorySessionRepository, type SessionRepository } from '../../sessionRepository';
import { WORKFLOW_VERSION } from './ragWorkflow.contracts';
import {
  InMemoryRagWorkflowRepository,
  PrismaRagWorkflowRepository,
} from './ragWorkflow.repository';
import type { RagWorkflowRuntime } from './ragWorkflow.runtime';
import { RagWorkflowService } from './ragWorkflow.service';

void test('normal-user workflow DTOs omit private AI failure events and codes', async () => {
  const repository = new InMemoryRagWorkflowRepository();
  const runId = '00000000-0000-4000-8000-000000000020';
  const sessionId = '00000000-0000-4000-8000-000000000021';
  const ownerId = 'workflow-user';
  const now = new Date().toISOString();
  await repository.create({
    id: runId,
    workflowVersion: WORKFLOW_VERSION,
    sessionId,
    ownerId,
    clientRequestId: 'client-request',
    status: 'failed',
    currentPartition: 'run',
    planRevision: 0,
    requestInput: {},
    safeErrorCode: 'assistant_temporarily_unavailable',
    createdAt: now,
    updatedAt: now,
  });
  await repository.appendAudit({
    runId,
    actorUserId: ownerId,
    eventType: 'workflow.started',
    evidenceRefs: [],
    metadata: {},
  });
  await repository.appendAudit({
    runId,
    actorUserId: ownerId,
    eventType: 'phase.retried',
    evidenceRefs: [],
    metadata: { retryCount: 1 },
  });
  await repository.appendAudit({
    runId,
    actorUserId: ownerId,
    eventType: 'workflow.failed',
    reasonCode: 'assistant_temporarily_unavailable',
    evidenceRefs: [],
    metadata: { errorName: 'AiProviderRequestError' },
  });

  const service = new RagWorkflowService({
    enabled: true,
    sessions: {} as SessionRepository,
    repository,
    runtime: {} as RagWorkflowRuntime,
    resolveAccessScopes: async () => ['all_users'],
  });
  const response = await service.get(sessionId, runId, { id: ownerId });
  const events = await service.events(sessionId, runId, { id: ownerId });

  assert.equal('safeErrorCode' in response, false);
  assert.deepEqual(
    events.events.map((event) => event.eventType),
    ['workflow.started'],
  );
  assert.doesNotMatch(JSON.stringify({ response, events }), /AiProvider|temporarily_unavailable/i);
});

void test('an unavailable snapshot store leaves a safe failed projection, not an active run', async () => {
  const repository = new InMemoryRagWorkflowRepository();
  const sessions = new InMemorySessionRepository();
  const user = { id: 'owner' };
  const session = await sessions.create({}, user.id);
  const service = new RagWorkflowService({
    enabled: true,
    repository,
    sessions,
    runtime: {
      workflows: {
        parentWorkflow: {
          createRun: async () => {
            throw new Error('PRIVATE_STORAGE');
          },
        },
      },
    } as unknown as RagWorkflowRuntime,
    resolveAccessScopes: async () => ['public'],
  });
  const result = await service.start(
    session.id,
    { message: 'Find the onboarding guide.', clientRequestId: 'start' },
    user,
    'request',
  );
  assert.equal(result.status, 'failed');
  assert.equal((await service.get(session.id, result.runId, user)).status, 'failed');
  await assert.rejects(service.get(session.id, result.runId, { id: 'stranger' }), {
    code: 'NOT_FOUND',
  });
  const events = await repository.listAudit(result.runId);
  assert.equal(events.at(-1)?.metadata.outcome, 'workflow_failed');
  assert.doesNotMatch(JSON.stringify({ result, events }), /PRIVATE_STORAGE/);
});

void test('a successful correction clears both persisted failure columns in the Prisma update', async () => {
  const row = {
    id: 'run',
    ownerId: 'owner',
    sessionId: 'session',
    clientRequestId: 'client',
    workflowVersion: WORKFLOW_VERSION,
    planRevision: 1,
    currentPartition: 'complete',
    requestInput: {},
    refinement: null,
    plan: null,
    result: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    completedAt: new Date(),
    lastFailure: { errorCode: 'old' },
    safeErrorCode: 'old',
  };
  const repository = new PrismaRagWorkflowRepository({
    ragWorkflowRun: {
      update: async ({ data }: { data: Prisma.RagWorkflowRunUpdateInput }) => ({
        ...row,
        status: data.status,
        lastFailure: data.lastFailure === Prisma.DbNull ? null : row.lastFailure,
        safeErrorCode: data.safeErrorCode === undefined ? row.safeErrorCode : data.safeErrorCode,
      }),
    },
  } as unknown as PrismaDatabase);
  const result = await repository.update('run', { status: 'completed' });
  assert.equal(result.lastFailure, undefined);
  assert.equal(result.safeErrorCode, undefined);
});
