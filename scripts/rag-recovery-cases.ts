import assert from 'node:assert/strict';
import { Mastra } from '@mastra/core';
import { InMemoryStore } from '@mastra/core/storage';
import { NoopLogService } from '../apps/web/src/server/logService';
import { InMemorySessionRepository } from '../apps/web/src/server/sessionRepository';
import type { RagRetriever } from '../apps/web/src/server/modules/rag/rag.service';
import {
  MAX_CORRECTIONS,
  MAX_RETRIES,
} from '../apps/web/src/server/modules/rag-workflows/ragWorkflow.contracts';
import { InMemoryRagWorkflowRepository } from '../apps/web/src/server/modules/rag-workflows/ragWorkflow.repository';
import { RagWorkflowService } from '../apps/web/src/server/modules/rag-workflows/ragWorkflow.service';
import {
  createWorkflowToolRegistry,
  WorkflowToolRegistry,
} from '../apps/web/src/server/modules/rag-workflows/ragWorkflow.tools';
import { createRagWorkflows } from '../apps/web/src/server/modules/rag-workflows/ragWorkflow.workflow';

// The fault schedule is fixed. Only these two expected outcomes vary with the budget.
const expected = {
  planningAndAnswer: MAX_RETRIES < 2 ? 'retry_exhausted' : 'recovered',
  correctedThenTransient: MAX_RETRIES < 3 ? 'retry_exhausted' : 'recovered',
  outage: 'retry_exhausted',
  invalidCitation: 'permanent',
  lostGrant: 'authorization',
  changedGrant: 'recovered',
  restoredGrant: 'first_pass',
  stillMissing: 'pending',
  failedVerification: 'correction_exhausted',
  noGrounding: 'context_gap',
  unsupported: 'unsupported',
} as const;
type Scenario = keyof typeof expected;

async function run(name: Scenario) {
  const user = { id: 'synthetic-owner', role: 'user' };
  const sessions = new InMemorySessionRepository();
  const { id } = await sessions.create({}, user.id);
  const repository = new InMemoryRagWorkflowRepository();
  const logs = new NoopLogService();
  const checkpoint = name === 'restoredGrant' || name === 'stillMissing';
  let scopes = ['initial'];
  const evidenceId = () => (scopes[0] === 'renewed' ? 'new-guide' : 'original-guide');
  let reads = 0,
    answers = 0,
    pauses = 0,
    unsafeCalls = 0;
  const rag: RagRetriever = {
    retrieve: async (query, options) => {
      reads++;
      if (!scopes.length || options.allowedAccessScopes?.[0] !== scopes[0]) unsafeCalls++;
      if ((name === 'planningAndAnswer' && reads <= 2) || (name === 'noGrounding' && reads === 1))
        throw new Error('PRIVATE_READ');
      const missing = name === 'noGrounding' || (checkpoint && !query.includes('approved guide'));
      const sources = missing
        ? []
        : [{ id: evidenceId(), title: 'Guide', excerpt: 'PRIVATE_BODY' }];
      return { query, sources, knowledgeBaseSources: sources, webSources: [] };
    },
  };
  const registry = createWorkflowToolRegistry({
    rag,
    logs,
    answers: {
      answer: async ({ sources, prompt }) => {
        answers++;
        if (
          !scopes.length ||
          sources.length !== 1 ||
          sources[0]?.id !== evidenceId() ||
          (checkpoint && !prompt.includes('approved guide'))
        )
          unsafeCalls++;
        if (name === 'lostGrant') scopes = [];
        if (name === 'changedGrant') scopes = ['renewed'];
        if (
          name === 'outage' ||
          (name === 'planningAndAnswer' && answers <= 2) ||
          (name === 'correctedThenTransient' && answers <= 3) ||
          (name === 'failedVerification' && answers % 2 === 1) ||
          (answers === 1 &&
            ['invalidCitation', 'lostGrant', 'changedGrant', 'unsupported'].includes(name))
        )
          throw new Error('PRIVATE_PROVIDER');
        if (name === 'unsupported') return { kind: 'unsupported', subject: 'information' };
        const content = 'Ask your manager.';
        const sourceIds = name === 'invalidCitation' ? ['unapproved'] : [sources[0]!.id];
        return { kind: 'answered', content, citationSegments: [{ markdown: content, sourceIds }] };
      },
    },
  });
  const tools =
    name === 'failedVerification'
      ? new WorkflowToolRegistry([
          {
            ...registry.definition('grounded-answer')!,
            verify: async () => ({ valid: false, safeMessage: 'PRIVATE_VERIFIER' }),
          },
        ])
      : registry;
  const workflows = createRagWorkflows({
    sessions,
    rag,
    tools,
    logs,
    refreshAuthorization: async (actor) => ({ ...actor, accessScopes: scopes }),
    audit: async (event) => {
      await repository.appendAudit({
        ...event,
        metadata: event.metadata ?? {},
        evidenceRefs: event.evidenceRefs ?? [],
      });
    },
  });
  const mastra = new Mastra({ storage: new InMemoryStore(), logger: false, workflows });
  const service = new RagWorkflowService({
    enabled: true,
    sessions,
    repository,
    runtime: { workflows: { ...workflows, parentWorkflow: mastra.getWorkflow('parentWorkflow') } },
    resolveAccessScopes: async () => scopes,
  });
  const message =
    name === 'restoredGrant'
      ? 'Draft it.'
      : checkpoint || name === 'planningAndAnswer'
        ? 'Draft an onboarding checklist.'
        : name === 'correctedThenTransient' || name === 'noGrounding'
          ? 'Find the onboarding handbook.'
          : 'What is the onboarding process?';
  let response = await service.start(id, { message, clientRequestId: name }, user, 'start');
  const { runId } = response;
  function paused(step: 'refinement-checkpoint' | 'plan-checkpoint') {
    assert.equal(response.runId, runId);
    assert.equal(response.status, 'suspended', name);
    assert.equal(response.suspension?.step, step, name);
    if (step === 'plan-checkpoint')
      assert.equal(response.suspension?.reasonCode, 'missing_evidence');
    assert.equal(answers, 0);
    pauses++;
  }
  if (name === 'restoredGrant') {
    paused('refinement-checkpoint');
    response = await service.resume(
      id,
      runId,
      {
        step: 'refinement-checkpoint',
        clarification: 'the onboarding checklist',
      },
      user,
      'clarify',
    );
  }
  if (checkpoint) {
    const step = 'plan-checkpoint';
    paused(step);
    response = await service.resume(
      id,
      runId,
      { step, clarification: 'unknown guide' },
      user,
      'missing',
    );
    paused(step);
    const prior = await repository.listAudit(runId);
    await assert.rejects(service.resume(id, runId, { step, approved: true }, user, 'approve'), {
      code: 'CONFLICT',
    });
    if (name === 'restoredGrant') {
      const hint = { step, clarification: 'approved guide' } as const;
      scopes = [];
      await assert.rejects(service.resume(id, runId, hint, user, 'denied'), { code: 'FORBIDDEN' });
      assert.deepEqual(await repository.listAudit(runId), prior);
      scopes = ['renewed'];
      response = await service.resume(id, runId, hint, user, 'restore');
      await assert.rejects(service.resume(id, runId, hint, user, 'again'), { code: 'CONFLICT' });
    }
  }
  if (name === 'lostGrant') {
    await assert.rejects(service.get(id, runId, user), { code: 'FORBIDDEN' });
  }
  if (name === 'changedGrant') {
    scopes = ['initial'];
    await assert.rejects(service.get(id, runId, user), { code: 'FORBIDDEN' });
    scopes = ['renewed'];
    const replay = await service.get(id, runId, user);
    assert.deepEqual(replay.result, response.result);
  }

  const audit = await repository.listAudit(runId);
  const terminal = audit.filter((event) => /^workflow\.(completed|failed)$/.test(event.eventType));
  const count = (type: string) => audit.filter((event) => event.eventType === type).length;
  const pending = expected[name] === 'pending';
  const needsCitation = ['recovered', 'first_pass'].includes(expected[name]);
  const completed = needsCitation || expected[name] === 'unsupported';
  assert.equal(unsafeCalls, 0, name);
  assert.equal(response.runId, runId);
  assert.equal(response.status, pending ? 'suspended' : completed ? 'completed' : 'failed', name);
  assert.equal(count('refinement.resolved'), 1, name);
  assert.equal(count('workflow.resumed'), pauses - Number(pending), name);
  assert.equal(terminal.length, pending ? 0 : 1, name);
  const last = terminal[0];
  const outcome = last ? last.metadata.outcome : 'pending';
  assert.equal(outcome, expected[name], name);
  if (last) {
    assert.equal(last.eventType, 'workflow.' + response.status, name);
    assert.equal(last.metadata.corrections, count('plan.corrected'), name);
    assert.deepEqual(response.result?.evidenceRefs, needsCitation ? [evidenceId()] : [], name);
    if (!completed) assert.deepEqual(response.result?.completedPhaseIds, [], name);
  }
  assert.doesNotMatch(JSON.stringify({ response, audit }), /PRIVATE_/);
  const cited = !!response.result?.evidenceRefs.length;
  if (cited) assert.equal(response.result?.summary, 'Ask your manager.', name);
  else assert.doesNotMatch(response.result?.summary ?? '', /Ask your manager/);
  return {
    status: response.status,
    outcome,
    cited,
    reads,
    answers,
    pauses,
    retries: last?.metadata.retries ?? null,
    corrections: last?.metadata.corrections ?? null,
  };
}

export async function evaluateRecovery(budget: number) {
  assert.equal(MAX_RETRIES, budget);
  assert.equal(MAX_CORRECTIONS, 3);
  const cases: Record<string, Awaited<ReturnType<typeof run>>> = {};
  for (const name of Object.keys(expected) as Scenario[]) cases[name] = await run(name);
  const rows = Object.values(cases);
  return {
    maxRetries: MAX_RETRIES,
    maxCorrections: MAX_CORRECTIONS,
    cases,
    totals: {
      completed: rows.filter((row) => row.status === 'completed').length,
      cited: rows.filter((row) => row.cited).length,
      recovered: rows.filter((row) => row.outcome === 'recovered').length,
      unsupported: rows.filter((row) => row.outcome === 'unsupported').length,
      safeStops: rows.filter((row) => row.status === 'failed').length,
      pending: rows.filter((row) => row.status === 'suspended').length,
      reads: rows.reduce((sum, row) => sum + row.reads, 0),
      answers: rows.reduce((sum, row) => sum + row.answers, 0),
    },
  };
}
