import assert from 'node:assert/strict';
import test from 'node:test';
import { Mastra } from '@mastra/core';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { z } from 'zod';
import { ASSISTANT_FAILURE_RESPONSE } from '../../../lib/assistantResponsePolicy';
import { AiPipelineError } from '../../core/errors/aiFailure';
import { AppError } from '../../core/errors/appError';
import type { AnswerProvider, AnsweredAnswerResult } from '../../core/ports/answerProvider';
import { NoopLogService, type AiFailureLogInput } from '../../logService';
import { InMemorySessionRepository } from '../../sessionRepository';
import { KnowledgeMapNotFoundError } from '../../knowledgeMapService';
import type { KnowledgeMapService } from '../knowledge-maps/knowledgeMap.application.service';
import type { RagRetriever } from '../rag/rag.service';
import {
  WORKFLOW_VERSION,
  WorkflowOutputSchema,
  type WorkflowRequestContext,
} from './ragWorkflow.contracts';
import { buildPlan, makeChoice, setGoal } from './ragWorkflow.planning';
import { refineInput, sha256 } from './ragWorkflow.refinement';
import { InMemoryRagWorkflowRepository } from './ragWorkflow.repository';
import { RagWorkflowService } from './ragWorkflow.service';
import {
  createWorkflowToolRegistry,
  WorkflowToolError,
  WorkflowToolRegistry,
} from './ragWorkflow.tools';
import { createRagWorkflows, type RagWorkflowDependencies } from './ragWorkflow.workflow';

const user = { id: 'owner', role: 'user' };
const question = 'What is the onboarding process?';
const source = { id: 'approved', title: 'Guide', excerpt: 'PRIVATE_SOURCE_BODY' };
const answered: AnsweredAnswerResult = {
  kind: 'answered',
  content: 'Ask your manager.',
  citationSegments: [{ markdown: 'Ask your manager.', sourceIds: ['approved'] }],
};

// The offline comparison observes one start per selected case, before any
// assertions, duplicate starts or user clarifications can change the counts.
export const serviceSamples = new Map<
  string,
  {
    status: string;
    cited: boolean;
    reads: number;
    answers: number;
    privateFailures: number;
    corrections: number;
    attempts: number;
  }
>();

async function fixture(
  options: {
    retrieve?: RagRetriever['retrieve'];
    answer?: AnswerProvider['answer'];
    refreshAuthorization?: RagWorkflowDependencies['refreshAuthorization'];
    tools?: WorkflowToolRegistry;
    knowledgeMaps?: Pick<KnowledgeMapService, 'getPublished' | 'search'>;
  } = {},
) {
  const sessions = new InMemorySessionRepository();
  const { id: sessionId } = await sessions.create({}, user.id);
  const repository = new InMemoryRagWorkflowRepository();
  const storage = new InMemoryStore();
  const queries: Array<[string, string[] | undefined]> = [];
  const prompts: string[] = [];
  const failures: AiFailureLogInput[] = [];
  const logs = new NoopLogService();
  logs.recordAiFailure = async (failure) => {
    failures.push(failure);
  };
  const rag: RagRetriever = {
    retrieve: async (query, config) => {
      queries.push([query, config.allowedAccessScopes]);
      if (options.retrieve) return options.retrieve(query, config);
      return { query, sources: [source], knowledgeBaseSources: [source], webSources: [] };
    },
  };
  const tools =
    options.tools ??
    createWorkflowToolRegistry({
      rag,
      logs,
      knowledgeMaps: options.knowledgeMaps,
      answers: {
        answer: async (request) => {
          prompts.push(request.prompt);
          if (options.answer) return options.answer(request);
          return structuredClone(answered);
        },
      },
    });
  function connect() {
    const workflows = createRagWorkflows({
      sessions,
      rag,
      tools,
      logs,
      refreshAuthorization: options.refreshAuthorization,
      audit: async (event) => {
        await repository.appendAudit({
          ...event,
          metadata: event.metadata ?? {},
          evidenceRefs: event.evidenceRefs ?? [],
        });
      },
    });
    const mastra = new Mastra({ storage, logger: false, workflows });
    return new RagWorkflowService({
      enabled: true,
      sessions,
      repository,
      runtime: {
        workflows: { ...workflows, parentWorkflow: mastra.getWorkflow('parentWorkflow') },
      },
      resolveAccessScopes: async () => ['initial'],
    });
  }
  const service = connect();
  const start = async (message = question, sample?: string) => {
    const result = await service.start(
      sessionId,
      { message, clientRequestId: 'client-1' },
      user,
      'request-1',
    );
    if (sample) {
      const audit = await repository.listAudit(result.runId);
      serviceSamples.set(sample, {
        status: result.status,
        cited: result.result?.evidenceRefs.includes(source.id) ?? false,
        reads: queries.length,
        answers: prompts.length,
        privateFailures: failures.length,
        corrections: result.result?.corrections ?? 0,
        attempts: audit.filter(
          (e) => e.eventType === 'phase.started' || e.eventType === 'phase.retried',
        ).length,
      });
    }
    return result;
  };
  return { service, connect, start, repository, sessionId, storage, queries, prompts, failures };
}

void test('concurrent starts for one client request create one run and one tool call', async () => {
  const f = await fixture();
  const [a, b] = await Promise.all([f.start(), f.start()]);
  assert.equal(a.runId, b.runId);
  assert.equal(f.prompts.length, 1);
  assert.equal(
    (await f.repository.listAudit(a.runId)).filter((e) => e.eventType === 'workflow.started')
      .length,
    1,
  );
});

void test('a provider retry refreshes evidence, hides retry details and counts recovery once', async () => {
  let first = true;
  const f = await fixture({
    answer: async () => {
      if (first) {
        first = false;
        throw new Error('PRIVATE_PROVIDER');
      }
      return structuredClone(answered);
    },
  });
  const result = await f.start(question, 'transient');
  assert.equal(result.status, 'completed');
  assert.deepEqual([f.queries.length, f.prompts.length, f.failures.length], [2, 2, 0]);
  const audit = await f.repository.listAudit(result.runId);
  const final = audit.filter((e) => e.eventType === 'workflow.completed');
  assert.equal(final.length, 1);
  assert.equal(final[0]?.metadata.outcome, 'recovered');
  assert.equal(final[0]?.metadata.retries, 1);
  assert.equal(audit.filter((e) => e.eventType === 'refinement.resolved').length, 1);
  const events = await f.service.events(f.sessionId, result.runId, user);
  const store = await f.storage.getStore('workflows');
  const snapshot = await store?.loadWorkflowSnapshot({
    workflowName: WORKFLOW_VERSION,
    runId: result.runId,
  });
  assert.ok(snapshot);
  assert.equal(snapshot.value.status, 'completed');
  assert.equal(snapshot.value.currentPartition, 'complete');
  assert.doesNotMatch(JSON.stringify({ snapshot, result, events, audit }), /PRIVATE_/);
  assert.doesNotMatch(JSON.stringify(events), /retried|retryCount|idempotencyKey|initial|retries/);
  assert.equal((await f.start()).runId, result.runId);
  assert.equal(f.prompts.length, 2);
});

void test('permanent AI configuration and citation failures stop before retry or correction', async () => {
  for (const stage of ['provider_configuration', 'citation_validation'] as const) {
    const f = await fixture({
      answer: async () => {
        if (stage === 'provider_configuration') {
          throw new AiPipelineError({
            stage,
            errorName: 'AiConfigurationError',
            retryable: false,
            sanitizedMessage: 'PRIVATE_CONFIG',
          });
        }
        return {
          kind: 'answered',
          content: 'PRIVATE_ANSWER',
          citationSegments: [{ markdown: 'PRIVATE_ANSWER', sourceIds: ['unauthorized'] }],
        };
      },
    });
    const result = await f.start(
      question,
      stage === 'provider_configuration' ? 'configuration' : undefined,
    );
    assert.equal(result.status, 'failed');
    assert.deepEqual([f.queries.length, f.prompts.length, f.failures.length], [1, 1, 1]);
    assert.equal(result.result?.summary, ASSISTANT_FAILURE_RESPONSE);
    const audit = await f.repository.listAudit(result.runId);
    assert.equal(audit.at(-1)?.metadata.outcome, 'permanent');
    await assert.rejects(
      f.service.correct(
        f.sessionId,
        result.runId,
        { phaseId: 'phase-grounded-answer', reason: 'try again' },
        user,
        'manual',
      ),
      { code: 'CONFLICT' },
    );
    const events = await f.service.events(f.sessionId, result.runId, user);
    assert.doesNotMatch(
      JSON.stringify({ result, events, audit }),
      /PRIVATE_|AiConfigurationError|citation_validation/,
    );
  }
});

void test('an authorization denial in retrieval stops before provider or retry', async () => {
  const f = await fixture({
    retrieve: async () => {
      throw new AppError('FORBIDDEN', 'PRIVATE_ACCESS');
    },
  });
  const result = await f.start(question, 'forbidden');
  assert.deepEqual([result.status, f.queries.length, f.prompts.length], ['failed', 1, 0]);
  assert.equal(
    (await f.repository.listAudit(result.runId)).at(-1)?.metadata.outcome,
    'authorization',
  );
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
});

void test('planning uses refreshed scopes once, and no evidence from a superseded scope reaches a retry', async () => {
  let scope = 'engineering';
  const seen: string[][] = [];
  const f = await fixture({
    refreshAuthorization: async (actor) => ({ ...actor, accessScopes: [scope] }),
    retrieve: async (query, config) => {
      const evidence = { ...source, id: config.allowedAccessScopes![0]! };
      return { query, sources: [evidence], knowledgeBaseSources: [evidence], webSources: [] };
    },
    answer: async ({ sources }) => {
      seen.push(sources.map((s) => s.id));
      if (scope === 'engineering') {
        scope = 'public';
        throw new Error('PRIVATE_PROVIDER');
      }
      return {
        kind: 'answered',
        content: answered.content,
        citationSegments: [{ markdown: answered.content, sourceIds: ['public'] }],
      };
    },
  });
  const result = await f.start('Draft an onboarding checklist.');
  assert.equal(result.status, 'completed');
  assert.deepEqual(
    f.queries.map(([, scopes]) => scopes),
    [['engineering'], ['public']],
  );
  assert.deepEqual(seen, [['engineering'], ['public']]);
  assert.deepEqual(result.result?.evidenceRefs, ['public']);
});

void test('a greeting skips retrieval and a how-to request is answered once', async () => {
  const greeting = await fixture({
    answer: async () => ({
      kind: 'answered',
      content: 'Hi!',
      citationSegments: [{ markdown: 'Hi!', sourceIds: [] }],
    }),
  });
  assert.equal((await greeting.start('Hi!', 'greeting')).status, 'completed');
  assert.equal(greeting.queries.length, 0);
  const f = await fixture();
  assert.equal((await f.start('Show me how to update my profile.')).status, 'completed');
  assert.deepEqual([f.queries.length, f.prompts.length], [1, 1]);
});

void test('missing published map triggers one checked fallback and one terminal success', async () => {
  const f = await fixture({
    knowledgeMaps: {
      getPublished: async () => {
        throw new KnowledgeMapNotFoundError();
      },
      search: async () => [],
    },
  });
  const result = await f.start('Find the onboarding handbook.', 'missingMap');
  assert.equal(result.status, 'completed');
  assert.equal(result.result?.corrections, 1);
  assert.match(result.plan?.approach ?? '', /grounded/);
  assert.deepEqual(f.queries, [['Find the onboarding handbook.', ['initial']]]);
  assert.deepEqual(f.prompts, ['Find the onboarding handbook.']);
  assert.deepEqual(result.result?.evidenceRefs, [source.id]);
  const audit = await f.repository.listAudit(result.runId);
  assert.deepEqual(
    audit.filter((e) => /^workflow\.(completed|failed)$/.test(e.eventType)).map((e) => e.eventType),
    ['workflow.completed'],
  );
  assert.equal(audit.at(-1)?.metadata.outcome, 'recovered');
  assert.equal(audit.filter((e) => e.eventType === 'refinement.resolved').length, 1);
  const stored = await f.repository.get(result.runId, user.id, f.sessionId);
  assert.equal(stored?.lastFailure, undefined);
  assert.equal(stored?.safeErrorCode, undefined);
});

void test('fresh Mastra instance resumes the exact saved checkpoint and heals without repeating triage', async () => {
  const f = await fixture();
  const pending = await f.start('Find it.', 'clarification');
  assert.equal(pending.status, 'suspended');
  assert.equal(pending.suspension?.step, 'refinement-checkpoint');
  const pendingAudit = await f.repository.listAudit(pending.runId);
  assert.ok(!pendingAudit.some((e) => /^workflow\.(completed|failed)$/.test(e.eventType)));
  const store = await f.storage.getStore('workflows');
  const snapshot = await store?.loadWorkflowSnapshot({
    workflowName: WORKFLOW_VERSION,
    runId: pending.runId,
  });
  assert.equal(snapshot?.value.status, 'suspended', JSON.stringify(snapshot?.value));
  const resumed = f.connect();
  await assert.rejects(
    resumed.resume(
      f.sessionId,
      pending.runId,
      { step: 'plan-checkpoint', approved: true },
      user,
      'wrong-step',
    ),
    { code: 'CONFLICT' },
  );
  const result = await resumed.resume(
    f.sessionId,
    pending.runId,
    { step: 'refinement-checkpoint', clarification: 'the onboarding guide' },
    user,
    'request-2',
  );
  assert.deepEqual(
    [result.status, result.result?.corrections, f.queries.length],
    ['completed', 1, 1],
  );
  const audit = await f.repository.listAudit(result.runId);
  assert.equal(audit.filter((e) => e.eventType === 'refinement.resolved').length, 1);
  assert.equal(audit.filter((e) => e.eventType === 'plan.corrected').length, 1);
});

void test('repeated verifier failure stops at the correction limit and cannot restart via correct', async () => {
  const revisions: string[] = [];
  const tools = new WorkflowToolRegistry([
    {
      id: 'grounded-answer',
      allowedRoles: ['user'],
      impact: 'read_only',
      idempotency: 'not_applicable',
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
      timeoutMs: 1000,
      execute: async (_, ctx) => {
        revisions.push(ctx.idempotencyKey);
        return { summary: 'PRIVATE_INVALID' };
      },
      verify: async () => ({ valid: false, safeMessage: 'PRIVATE_INVALID' }),
    },
  ]);
  const f = await fixture({ tools });
  const result = await f.start(question, 'verifier');
  assert.equal(result.status, 'failed');
  assert.equal(result.result?.corrections, 3);
  assert.equal(revisions.length, 4);
  assert.equal(new Set(revisions).size, 4);
  const audit = await f.repository.listAudit(result.runId);
  assert.equal(audit.filter((e) => e.eventType === 'workflow.failed').length, 1);
  assert.equal(audit.at(-1)?.metadata.outcome, 'correction_exhausted');
  assert.doesNotMatch(JSON.stringify({ result, audit }), /PRIVATE_INVALID/);
  await assert.rejects(
    f.service.correct(
      f.sessionId,
      result.runId,
      { phaseId: 'phase-grounded-answer', reason: 'try again' },
      user,
      'correct',
    ),
    { code: 'CONFLICT' },
  );
  assert.equal(revisions.length, 4);
});

void test('changed actor or tool impact cannot run a protected tool under a read-only plan', async () => {
  for (const change of ['actor', 'impact', 'role'] as const) {
    let calls = 0;
    const tools = new WorkflowToolRegistry([
      {
        id: 'grounded-answer',
        allowedRoles: change === 'role' ? ['admin'] : ['user'],
        impact: change === 'impact' ? 'destructive' : 'read_only',
        idempotency: 'required',
        inputSchema: z.unknown(),
        outputSchema: z.unknown(),
        timeoutMs: 1000,
        execute: async () => {
          calls++;
          throw new WorkflowToolError('transient', 'private', 'PRIVATE');
        },
      },
    ]);
    const f = await fixture({
      tools,
      refreshAuthorization: async (actor) =>
        change === 'actor' ? { ...actor, actorId: 'other' } : actor,
    });
    const result = await f.start();
    assert.deepEqual([result.status, calls], ['failed', 0], change);
    assert.equal(
      (await f.repository.listAudit(result.runId)).at(-1)?.metadata.outcome,
      'authorization',
    );
  }
});

void test('a resumed draft uses the clarified query and its authorized evidence once', async () => {
  const f = await fixture({
    retrieve: async (query) => {
      const sources = query.includes('policy 31') ? [source] : [];
      return { query, sources, knowledgeBaseSources: sources, webSources: [] };
    },
  });
  const pending = await f.start('Draft the onboarding checklist.');
  assert.equal(pending.suspension?.reasonCode, 'missing_evidence');
  assert.equal(f.prompts.length, 0);
  const snapshot = await (
    await f.storage.getStore('workflows')
  )?.loadWorkflowSnapshot({ workflowName: WORKFLOW_VERSION, runId: pending.runId });
  assert.equal(snapshot?.value.currentPartition, 'plan');
  assert.equal(snapshot?.value.status, 'suspended');
  const result = await f
    .connect()
    .resume(
      f.sessionId,
      pending.runId,
      { step: 'plan-checkpoint', clarification: 'policy 31' },
      user,
      'request-2',
    );
  assert.equal(result.status, 'completed');
  assert.equal(f.queries.length, 2);
  assert.equal(f.prompts[0], f.queries[1]?.[0]);
  assert.match(f.prompts[0]!, /policy 31/);
});

void test('no retry is attempted after a failed authorization refresh', async () => {
  let revoked = false;
  const f = await fixture({
    refreshAuthorization: async (actor) => {
      if (revoked) throw new Error('PRIVATE_ACCOUNT');
      return actor;
    },
    answer: async () => {
      revoked = true;
      throw new Error('PRIVATE_PROVIDER');
    },
  });
  const result = await f.start();
  assert.equal(result.status, 'failed');
  assert.deepEqual([f.queries.length, f.prompts.length], [1, 1]);
  const audit = await f.repository.listAudit(result.runId);
  assert.equal(audit.at(-1)?.metadata.outcome, 'authorization');
  assert.doesNotMatch(JSON.stringify({ result, audit }), /PRIVATE_/);
});

void test('retry exhaustion and a direct success have distinct terminal counters', async () => {
  const down = await fixture({
    answer: async () => {
      throw new Error('PRIVATE');
    },
  });
  const result = await down.start(question, 'outage');
  const first = await fixture();
  const success = await first.start(question, 'direct');
  assert.deepEqual(
    [result.status, down.prompts.length, down.queries.length, down.failures.length],
    ['failed', 3, 3, 1],
  );
  const terminal = (await down.repository.listAudit(result.runId)).at(-1);
  assert.equal(terminal?.metadata.outcome, 'retry_exhausted');
  assert.equal(terminal?.metadata.retries, 2);
  const snapshot = await (
    await down.storage.getStore('workflows')
  )?.loadWorkflowSnapshot({ workflowName: WORKFLOW_VERSION, runId: result.runId });
  assert.equal(snapshot?.value.status, 'failed');
  assert.equal(success.status, 'completed');
  assert.deepEqual(success.result?.evidenceRefs, [source.id]);
  assert.deepEqual(first.prompts, [question]);
  assert.deepEqual(first.queries, [[question, ['initial']]]);
  const completed = (await first.repository.listAudit(success.runId)).at(-1);
  assert.equal(completed?.metadata.outcome, 'first_pass');
  assert.equal(completed?.metadata.retries, 0);
});

void test('a saved completed phase is never repeated and a never-retry phase runs once', async () => {
  const calls: number[] = [];
  const tools = new WorkflowToolRegistry([
    {
      id: 'grounded-answer',
      allowedRoles: ['user'],
      impact: 'read_only',
      idempotency: 'not_applicable',
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
      timeoutMs: 1000,
      execute: async (_, ctx) => {
        calls.push(ctx.attempt);
        throw new WorkflowToolError('transient', 'temporary', 'PRIVATE');
      },
    },
  ]);
  const workflows = createRagWorkflows({
    tools,
    logs: new NoopLogService(),
    sessions: new InMemorySessionRepository(),
    rag: {
      retrieve: async () => {
        throw new Error('not used');
      },
    },
  });
  const mastra = new Mastra({ logger: false, workflows });
  const run = await mastra.getWorkflow('runWorkflow').createRun();
  const input = {
    sessionId: 'session',
    message: question,
    clientRequestId: 'saved',
    webSearchEnabled: false,
  };
  const refined = refineInput(input, {});
  const plan = buildPlan(refined, setGoal(refined), [], makeChoice(refined, []));
  const pending = plan.phases[0]!;
  plan.phases.unshift({
    ...pending,
    phaseId: 'saved-write',
    impact: 'externally_visible',
    approval: 'admin',
  });
  pending.dependsOn = ['saved-write'];
  pending.retryPolicy = 'never';
  const completedPhases = [
    {
      phaseId: 'saved-write',
      phaseRevision: 0,
      idempotencyKey: `${run.runId}:saved-write:0`,
      outputHash: 'hash',
      summary: 'Earlier result.',
      evidenceRefs: ['evidence'],
    },
  ];
  const inputData = { input, refined, plan, correctionCount: 1, completedPhases };
  const result = await run.start({
    inputData,
    requestContext: new RequestContext<WorkflowRequestContext>([
      ['actorId', user.id],
      ['actorRole', 'user'],
      ['accessScopes', ['public']],
      ['requestId', 'retry'],
    ]),
  });
  assert.equal(result.status, 'success');
  if (result.status !== 'success') return;
  assert.deepEqual(calls, [0]);
  assert.equal(result.result.status, 'failed');
  assert.deepEqual(result.result.completedPhaseIds, ['saved-write']);
  assert.equal(result.result.summary, ASSISTANT_FAILURE_RESPONSE);
});

void test('service correction retains a completed phase only while refreshed grants still cover it', async () => {
  for (const revokeAt of ['never', 'preflight', 'attempt'] as const) {
    let refreshes = 0;
    const f = await fixture({
      refreshAuthorization: async (actor) => {
        if (actor.requestId !== 'correct') return actor;
        refreshes++;
        const revoked = revokeAt === 'preflight' || (revokeAt === 'attempt' && refreshes > 1);
        return { ...actor, accessScopes: revoked ? ['new'] : ['initial', 'new'] };
      },
    });
    const first = await f.start();
    const row = await f.repository.get(first.runId, user.id, f.sessionId);
    const saved = WorkflowOutputSchema.parse(row?.result);
    // The v1 planner emits a single phase. Extend its real saved ledger with a
    // failed dependent phase to exercise the service's multi-phase repair path.
    const previous = saved.plan.phases[0]!;
    const pending = {
      ...previous,
      phaseId: 'second-read',
      dependsOn: [previous.phaseId],
      input: { query: 'Who approves onboarding?' },
    };
    saved.plan.phases.push(pending);
    saved.plan.planHash = sha256(JSON.stringify({ ...saved.plan, planHash: undefined }));
    saved.status = 'needs_correction';
    saved.failure = {
      runId: first.runId,
      planRevision: 0,
      phaseId: pending.phaseId,
      phaseRevision: 0,
      failureClass: 'verification',
      errorCode: 'tool_output_verification_failed',
      safeMessage: ASSISTANT_FAILURE_RESPONSE,
      inputHash: sha256(JSON.stringify(pending.input)),
      completedPhaseIds: saved.completedPhaseIds,
      evidenceRefs: [],
    };
    await f.repository.update(first.runId, {
      status: 'failed',
      currentPartition: 'plan',
      plan: saved.plan,
      lastFailure: saved.failure,
      result: saved,
    });

    const response = await f
      .connect()
      .correct(
        f.sessionId,
        first.runId,
        { phaseId: pending.phaseId, reason: 'check again' },
        user,
        'correct',
      );
    const events = await f.repository.listAudit(first.runId);
    assert.equal(events.filter((e) => e.eventType === 'refinement.resolved').length, 1);
    assert.equal(response.result?.corrections, 1);
    if (revokeAt === 'never') {
      assert.equal(response.status, 'completed');
      assert.deepEqual(response.result?.completedPhaseIds, [previous.phaseId, pending.phaseId]);
      assert.deepEqual(f.prompts, [question, pending.input.query]);
      assert.equal(events.at(-1)?.metadata.outcome, 'recovered');
    } else {
      assert.equal(response.status, 'failed', revokeAt);
      assert.equal(events.at(-1)?.metadata.outcome, 'authorization');
      assert.deepEqual(f.prompts, [question]);
      assert.equal(f.queries.length, 1);
      assert.doesNotMatch(JSON.stringify(response), /Ask your manager|approved/);
    }
  }
});

void test('unsupported answers are normal completions counted separately from grounded answers', async () => {
  const f = await fixture({
    answer: async () => ({ kind: 'unsupported', subject: 'information' }),
  });
  const result = await f.start(question, 'unsupported');
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.result?.evidenceRefs, []);
  assert.equal(
    (await f.repository.listAudit(result.runId)).at(-1)?.metadata.outcome,
    'unsupported',
  );
  assert.equal(f.failures.length, 0);
});

void test('role checks precede draft retrieval, including a downgraded admin', async () => {
  const tools = new WorkflowToolRegistry([
    {
      id: 'grounded-answer',
      allowedRoles: ['admin'],
      impact: 'read_only',
      idempotency: 'not_applicable',
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
      timeoutMs: 1000,
      execute: async () => ({ summary: 'Restricted.' }),
    },
  ]);
  const f = await fixture({
    tools,
    refreshAuthorization: async (actor) => ({ ...actor, actorRole: 'user' }),
  });
  const result = await f.service.start(
    f.sessionId,
    { message: 'Draft my onboarding plan.', clientRequestId: 'draft' },
    { ...user, role: 'admin' },
    'request',
  );
  assert.deepEqual([result.status, f.queries.length], ['failed', 0]);
});

void test('a missing map cannot be repaired with unsupported location claims', async () => {
  const f = await fixture({
    retrieve: async (query) => ({ query, sources: [], knowledgeBaseSources: [], webSources: [] }),
    answer: async () => ({
      kind: 'answered',
      content: 'Unverified location.',
      citationSegments: [{ markdown: 'Unverified location.', sourceIds: [] }],
    }),
  });
  const result = await f.start('Find the payroll checklist.', 'missingMapNoEvidence');
  assert.deepEqual([result.status, f.queries.length, f.prompts.length], ['failed', 1, 0]);
  assert.equal(result.result?.corrections, 1);
  assert.deepEqual(result.result?.evidenceRefs, []);
  assert.equal(
    (await f.repository.listAudit(result.runId)).at(-1)?.metadata.outcome,
    'context_gap',
  );
});

void test('a denied planning read terminates in the plan partition and never exposes an exception', async () => {
  const f = await fixture({
    retrieve: async () => {
      throw new AppError('FORBIDDEN', 'PRIVATE_PLAN');
    },
  });
  const result = await f.start('Draft an onboarding plan.');
  assert.deepEqual(
    [result.status, result.currentPartition, f.queries.length, f.prompts.length],
    ['failed', 'plan', 1, 0],
  );
  const events = await f.service.events(f.sessionId, result.runId, user);
  assert.doesNotMatch(JSON.stringify({ result, events }), /PRIVATE_PLAN|access_denied/);
});

void test('a current map answers directly under refreshed scopes without general retrieval or AI', async () => {
  const reads: string[][] = [];
  const f = await fixture({
    refreshAuthorization: async (actor) => ({ ...actor, accessScopes: ['staff'] }),
    knowledgeMaps: {
      getPublished: async (scopes) => {
        reads.push(scopes);
        return { id: 'm', versionId: 'v', versionNumber: 1, title: 'Staff', nodes: [], edges: [] };
      },
      search: async (version, query, scopes) => {
        reads.push(scopes);
        assert.equal(version, 'v');
        assert.equal(query, 'Find the handbook.');
        return [
          {
            id: 'node',
            stableKey: 'handbook',
            kind: 'resource',
            title: 'Handbook',
            summary: 'See team resources.',
            controllingDocumentRequired: false,
            evidenceHealth: 'current',
            sources: [source],
          },
        ];
      },
    },
  });
  const result = await f.start('Find the handbook.', 'publishedMap');
  assert.equal(result.status, 'completed');
  assert.deepEqual([f.queries.length, f.prompts.length], [0, 0]);
  assert.deepEqual(reads, [['staff'], ['staff']]);
  assert.deepEqual(result.result?.evidenceRefs, ['approved']);
});

void test('an explicitly permanent provider fault stops even when wrapped in a transient tool error', async () => {
  const f = await fixture({
    answer: async () => {
      throw new WorkflowToolError('transient', 'assistant_temporarily_unavailable', 'PRIVATE', {
        errorName: 'AiProviderRequestError',
        stage: 'provider_request',
        retryable: false,
      });
    },
  });
  const result = await f.start();
  assert.equal(f.prompts.length, 1);
  assert.equal((await f.repository.listAudit(result.runId)).at(-1)?.metadata.outcome, 'permanent');
});
