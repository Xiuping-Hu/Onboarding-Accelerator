import assert from 'node:assert/strict';
import test from 'node:test';
import { Mastra } from '@mastra/core';
import { RequestContext } from '@mastra/core/request-context';
import type { OnboardingSession, SourceProvenance } from '@onboarding/shared';
import { ASSISTANT_FAILURE_RESPONSE } from '../../../lib/assistantResponsePolicy';
import type { AnswerProvider } from '../../core/ports/answerProvider';
import { NoopLogService, type AiFailureLogInput, type LogService } from '../../logService';
import type { SessionRepository } from '../../sessionRepository';
import type { RagRetriever } from '../rag/rag.service';
import { WORKFLOW_VERSION, type WorkflowRequestContext } from './ragWorkflow.contracts';
import { createRagWorkflows } from './ragWorkflow.workflow';
import { createWorkflowToolRegistry } from './ragWorkflow.tools';

const session: OnboardingSession = {
  id: '00000000-0000-4000-8000-000000000010',
  title: 'Workflow test',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  settings: { webSearchEnabled: false },
  chatHistory: [],
  guide: { rootNodeIds: [], nodes: {}, expandedNodeIds: [] },
};

const source: SourceProvenance = {
  id: 'source-1',
  title: 'Approved onboarding source',
  excerpt: 'The approved onboarding process.',
  sourceType: 'knowledge_base',
  score: 0.95,
  metadata: {
    sourceId: 'root-source-1',
    sourceVersionId: 'source-version-1',
    sectionKey: 'overview',
  },
};

const sessions = {
  get: async () => structuredClone(session),
} as unknown as SessionRepository;

const rag: RagRetriever = {
  retrieve: async (query) => ({
    query,
    sources: [source],
    knowledgeBaseSources: [source],
    webSources: [],
  }),
};

const logs = new NoopLogService();

function fixture(
  options: {
    rag?: RagRetriever;
    answers?: AnswerProvider;
    logs?: LogService;
  } = {},
) {
  const fixtureRag = options.rag ?? rag;
  const fixtureLogs = options.logs ?? logs;
  const tools = createWorkflowToolRegistry({
    rag: fixtureRag,
    answers:
      options.answers ??
      ({
        answer: async () => ({
          kind: 'answered',
          content: 'Grounded workflow answer.',
          citationSegments: [{ markdown: 'Grounded workflow answer.', sourceIds: ['source-1'] }],
        }),
      } satisfies AnswerProvider),
    logs: fixtureLogs,
  });
  const workflows = createRagWorkflows({ sessions, rag: fixtureRag, tools, logs: fixtureLogs });
  const mastra = new Mastra({
    logger: false,
    workflows: { onboardingRagAction: workflows.parentWorkflow },
  });
  return {
    workflow: mastra.getWorkflow('onboardingRagAction'),
    context: new RequestContext<WorkflowRequestContext>([
      ['actorId', 'user-1'],
      ['actorRole', 'user'],
      ['accessScopes', ['all_users']],
      ['requestId', 'request-1'],
    ]),
  };
}

void test('Mastra workflow executes all three partitions', async () => {
  const { workflow, context } = fixture();
  const run = await workflow.createRun();
  const result = await run.start({
    inputData: {
      sessionId: session.id,
      message: 'What is the approved onboarding process?',
      webSearchEnabled: false,
      clientRequestId: 'workflow-complete',
    },
    initialState: {
      workflowVersion: WORKFLOW_VERSION,
      currentPartition: 'refinement',
      status: 'running',
    },
    requestContext: context,
  });

  assert.equal(result.status, 'success');
  if (result.status !== 'success') return;
  assert.equal(result.result.status, 'completed');
  assert.deepEqual(result.result.completedPhaseIds, ['phase-grounded-answer']);
  assert.match(result.result.summary, /Grounded workflow answer/);
});

void test('Mastra workflow treats zero-source conversation and unsupported service as normal', async () => {
  const zeroSourceRag: RagRetriever = {
    retrieve: async (query) => ({
      query,
      sources: [],
      knowledgeBaseSources: [],
      webSources: [],
    }),
  };
  let answerCalls = 0;
  const conversational = fixture({
    rag: zeroSourceRag,
    answers: {
      answer: async () => {
        answerCalls += 1;
        return {
          kind: 'answered',
          content: 'Hi! What can I help with?',
          citationSegments: [{ markdown: 'Hi! What can I help with?', sourceIds: [] }],
        };
      },
    },
  });
  const greetingRun = await conversational.workflow.createRun();
  const greeting = await greetingRun.start({
    inputData: {
      sessionId: session.id,
      message: 'Hi',
      webSearchEnabled: false,
      clientRequestId: 'workflow-greeting',
    },
    initialState: {
      workflowVersion: WORKFLOW_VERSION,
      currentPartition: 'refinement',
      status: 'running',
    },
    requestContext: conversational.context,
  });
  assert.equal(greeting.status, 'success');
  if (greeting.status === 'success') {
    assert.equal(greeting.result.status, 'completed');
    assert.equal(greeting.result.summary, 'Hi! What can I help with?');
    assert.deepEqual(greeting.result.evidenceRefs, []);
  }
  assert.equal(answerCalls, 1);

  const unsupported = fixture({
    rag: zeroSourceRag,
    answers: { answer: async () => ({ kind: 'unsupported', subject: 'service' }) },
  });
  const unsupportedRun = await unsupported.workflow.createRun();
  const unsupportedResult = await unsupportedRun.start({
    inputData: {
      sessionId: session.id,
      message: 'Can you process payroll for me?',
      webSearchEnabled: false,
      clientRequestId: 'workflow-unsupported',
    },
    initialState: {
      workflowVersion: WORKFLOW_VERSION,
      currentPartition: 'refinement',
      status: 'running',
    },
    requestContext: unsupported.context,
  });
  assert.equal(unsupportedResult.status, 'success');
  if (unsupportedResult.status === 'success') {
    assert.equal(unsupportedResult.result.status, 'completed');
    assert.equal(unsupportedResult.result.summary, "Sorry, we don't offer that service.");
    assert.equal(unsupportedResult.result.failure, undefined);
  }
});

void test('Mastra workflow records one final private AI failure after bounded retries', async () => {
  const capturingLogs = new CapturingLogService();
  let answerCalls = 0;
  const { workflow, context } = fixture({
    logs: capturingLogs,
    answers: {
      answer: async () => {
        answerCalls += 1;
        throw new Error('private provider stack and response body');
      },
    },
  });
  const run = await workflow.createRun();
  const result = await run.start({
    inputData: {
      sessionId: session.id,
      message: 'What is the approved onboarding process?',
      webSearchEnabled: false,
      clientRequestId: 'workflow-provider-failure',
    },
    initialState: {
      workflowVersion: WORKFLOW_VERSION,
      currentPartition: 'refinement',
      status: 'running',
    },
    requestContext: context,
  });

  assert.equal(result.status, 'success');
  if (result.status !== 'success') return;
  assert.equal(result.result.status, 'failed');
  assert.equal(result.result.summary, ASSISTANT_FAILURE_RESPONSE);
  assert.equal(result.result.failure?.errorCode, 'assistant_temporarily_unavailable');
  assert.doesNotMatch(result.result.summary, /provider|stack|response body/i);
  assert.equal(answerCalls, 3);
  assert.equal(capturingLogs.failures.length, 1);
  assert.deepEqual(capturingLogs.failures[0], {
    errorName: 'AiProviderRequestError',
    stage: 'provider_request',
    retryable: true,
    sanitizedMessage: 'The assistant provider request failed.',
    operation: 'chat',
    userId: 'user-1',
    requestId: 'request-1',
    sessionId: session.id,
  });
});

void test('Mastra workflow contains and records a final retrieval failure', async () => {
  const capturingLogs = new CapturingLogService();
  let retrievalCalls = 0;
  let answerCalls = 0;
  const { workflow, context } = fixture({
    logs: capturingLogs,
    rag: {
      retrieve: async () => {
        retrievalCalls += 1;
        throw new Error('private database host and retrieval stack');
      },
    },
    answers: {
      answer: async () => {
        answerCalls += 1;
        return { kind: 'unsupported', subject: 'unknown' };
      },
    },
  });
  const run = await workflow.createRun();
  const result = await run.start({
    inputData: {
      sessionId: session.id,
      message: 'What is the approved onboarding process?',
      webSearchEnabled: false,
      clientRequestId: 'workflow-retrieval-failure',
    },
    initialState: {
      workflowVersion: WORKFLOW_VERSION,
      currentPartition: 'refinement',
      status: 'running',
    },
    requestContext: context,
  });

  assert.equal(result.status, 'success');
  if (result.status !== 'success') return;
  assert.equal(result.result.status, 'failed');
  assert.equal(result.result.summary, ASSISTANT_FAILURE_RESPONSE);
  assert.doesNotMatch(result.result.summary, /database|host|retrieval|stack/i);
  assert.equal(retrievalCalls, 3);
  assert.equal(answerCalls, 0);
  assert.equal(capturingLogs.failures.length, 1);
  assert.equal(capturingLogs.failures[0]?.errorName, 'AiRetrievalError');
  assert.equal(capturingLogs.failures[0]?.stage, 'retrieval');
  assert.equal(capturingLogs.failures[0]?.userId, 'user-1');
});

void test('Mastra workflow suspends and resumes at incomplete input', async () => {
  const { workflow, context } = fixture();
  const run = await workflow.createRun();
  const initial = await run.start({
    inputData: {
      sessionId: session.id,
      message: 'Update it.',
      webSearchEnabled: false,
      clientRequestId: 'workflow-suspend',
    },
    initialState: {
      workflowVersion: WORKFLOW_VERSION,
      currentPartition: 'refinement',
      status: 'running',
    },
    requestContext: context,
  });

  assert.equal(initial.status, 'suspended');
  const resumed = await run.resume({
    step: ['input-refinement-v1', 'refinement-checkpoint'],
    resumeData: { clarification: 'the approved onboarding process' },
    requestContext: context,
  });
  assert.equal(resumed.status, 'success');
});

void test('Mastra time travel corrects only the failed plan phase', async () => {
  const { workflow, context } = fixture();
  const run = await workflow.createRun();
  const initial = await run.start({
    inputData: {
      sessionId: session.id,
      message: 'Find the approved onboarding process.',
      webSearchEnabled: false,
      clientRequestId: 'workflow-correction',
    },
    initialState: {
      workflowVersion: WORKFLOW_VERSION,
      currentPartition: 'refinement',
      status: 'running',
    },
    requestContext: context,
  });

  assert.equal(initial.status, 'success');
  if (initial.status !== 'success') return;
  assert.equal(initial.result.status, 'needs_correction');
  assert.equal(initial.result.failure?.errorCode, 'knowledge_map_unavailable');

  const corrected = await run.timeTravel({
    step: ['plan-module-v1', 'correct-phase'],
    inputData: {
      input: initial.input,
      refined: initial.result.refined,
      evidence: [],
      plan: initial.result.plan,
      failure: initial.result.failure,
      correctionCount: initial.result.corrections,
    },
    requestContext: context,
  });

  assert.equal(corrected.status, 'success');
  if (corrected.status !== 'success') return;
  assert.equal(corrected.result.status, 'completed');
  assert.equal(corrected.result.plan.revision, 1);
  assert.deepEqual(corrected.result.completedPhaseIds, ['phase-knowledge-map-search']);
});

class CapturingLogService extends NoopLogService {
  readonly failures: AiFailureLogInput[] = [];

  override async recordAiFailure(input: AiFailureLogInput): Promise<void> {
    this.failures.push(input);
  }
}
