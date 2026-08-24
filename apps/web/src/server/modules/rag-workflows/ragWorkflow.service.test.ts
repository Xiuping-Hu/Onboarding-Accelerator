import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionRepository } from '../../sessionRepository';
import { WORKFLOW_VERSION } from './ragWorkflow.contracts';
import { InMemoryRagWorkflowRepository } from './ragWorkflow.repository';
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
