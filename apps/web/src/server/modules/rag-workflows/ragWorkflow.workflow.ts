import { createStep, createWorkflow } from '@mastra/core/workflows';
import type { SourceProvenance } from '@onboarding/shared';
import {
  ASSISTANT_FAILURE_RESPONSE,
  UNSUPPORTED_INFORMATION_RESPONSE,
} from '../../../lib/assistantResponsePolicy';
import type { LogService } from '../../logService';
import type { SessionRepository } from '../../sessionRepository';
import type { RagRetriever, RetrievalContext } from '../rag/rag.service';
import {
  CompletedPhaseSchema,
  coversCompletedPhases,
  MAX_CORRECTIONS,
  MAX_RETRIES,
  outputPartition,
  PlanPartitionOutputSchema,
  PlanResumeSchema,
  PlanSuspendSchema,
  PlanningDataSchema,
  RefinementPartitionOutputSchema,
  RefinementResumeSchema,
  RefinementSuspendSchema,
  RunDataSchema,
  WorkflowOutputSchema,
  WorkflowRequestContextSchema,
  WorkflowStartInputSchema,
  WorkflowStateSchema,
  WORKFLOW_VERSION,
  type EvidenceReference,
  type FailurePacket,
  type PlanPhase,
  type PlanningData,
  type WorkflowOutput,
  type WorkflowRequestContext,
} from './ragWorkflow.contracts';
import {
  buildPlan,
  canCorrectPhase,
  correctPlanPhase,
  makeChoice,
  setGoal,
  validatePlan,
} from './ragWorkflow.planning';
import {
  buildRefinementContext,
  clarificationQuestions,
  refineInput,
  sha256,
} from './ragWorkflow.refinement';
import {
  policyError,
  recordAiFailureSafely,
  retrieveWorkflowEvidence,
  WorkflowToolError,
  type WorkflowToolRegistry,
} from './ragWorkflow.tools';

export interface WorkflowAuditInput {
  runId: string;
  actorUserId: string;
  eventType: string;
  partition?: string;
  stepId?: string;
  phaseId?: string;
  planRevision?: number;
  reasonCode?: string;
  evidenceRefs?: string[];
  inputHash?: string;
  outputHash?: string;
  metadata?: Record<string, unknown>;
}

export interface RagWorkflowDependencies {
  sessions: SessionRepository;
  rag: RagRetriever;
  tools: WorkflowToolRegistry;
  logs: LogService;
  refreshAuthorization?: (actor: WorkflowRequestContext) => Promise<WorkflowRequestContext>;
  audit?: (event: WorkflowAuditInput) => Promise<void>;
  onFinish?: (output: {
    runId: string;
    status: string;
    result?: WorkflowOutput;
    errorCode?: string;
  }) => Promise<void>;
}

export function createRagWorkflows(dependencies: RagWorkflowDependencies) {
  // Pass a plan's read once to its first tool attempt. Keeping the body on
  // RequestContext would serialize it into Mastra snapshots. Retrying a tool
  // must re-read the source even when the actor and grants have not changed.
  const plannedEvidence = new WeakMap<object, { key: string; retrieval: RetrievalContext }>();
  async function retrieve(
    stage: 'plan' | 'execute',
    requestContext: object,
    runId: string,
    actor: WorkflowRequestContext,
    query: string,
    webSearchEnabled: boolean,
  ) {
    const key = JSON.stringify([
      runId,
      actor.actorId,
      actor.actorRole,
      actor.requestId,
      [...actor.accessScopes].sort(),
      webSearchEnabled,
      query,
    ]);
    const planned = plannedEvidence.get(requestContext);
    plannedEvidence.delete(requestContext);
    if (stage === 'execute' && planned?.key === key) return planned.retrieval;
    const retrieval = await retrieveWorkflowEvidence(dependencies.rag, query, {
      accessScopes: actor.accessScopes,
      webSearchEnabled,
    });
    if (stage === 'plan') plannedEvidence.set(requestContext, { key, retrieval });
    return retrieval;
  }

  async function checkEvidence(
    inputData: PlanningData,
    requestContext: Parameters<typeof actorContext>[0],
    runId: string,
    query: string,
  ): Promise<PlanningData> {
    const original = actorContext(requestContext);
    let retries = inputData.retries ?? 0;
    for (let attempt = 0; ; attempt++) {
      try {
        const actor = await refreshActor(dependencies, original);
        checkPermission(
          dependencies.tools,
          { toolId: 'grounded-answer', approval: 'none', impact: 'read_only' },
          actor,
        );
        const retrieval = await retrieve(
          'plan',
          requestContext,
          runId,
          actor,
          query,
          inputData.input.webSearchEnabled,
        );
        const evidence = retrieval.sources.map(toEvidenceReference);
        await safeAudit(dependencies, {
          runId,
          actorUserId: actor.actorId,
          eventType: 'context.retrieved',
          partition: 'plan',
          stepId: 'check-context',
          evidenceRefs: evidence.map((item) => item.id),
          metadata: { count: evidence.length },
        });
        return { ...inputData, retries, evidence };
      } catch (error) {
        if (isTransient(error) && attempt < MAX_RETRIES) {
          retries++;
          continue;
        }
        await logToolFailure(dependencies, error, original, inputData.input.sessionId);
        const contextFailure = failurePacket(error, {
          runId,
          partition: 'plan',
          planRevision: 0,
          phaseId: 'phase-grounded-answer',
          phaseRevision: 0,
          inputHash: sha256(query),
          completedPhaseIds: [],
          evidenceRefs: [],
        });
        return { ...inputData, retries, evidence: [], contextFailure };
      }
    }
  }

  const resolveInput = createStep({
    id: 'resolve-input',
    inputSchema: WorkflowStartInputSchema,
    outputSchema: RefinementPartitionOutputSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    execute: async ({ inputData, requestContext, runId }) => {
      const actor = actorContext(requestContext);
      const session = await dependencies.sessions.get(inputData.sessionId, actor.actorId);
      const refined = refineInput(inputData, buildRefinementContext(session, inputData));
      await safeAudit(dependencies, {
        runId,
        actorUserId: actor.actorId,
        eventType: 'refinement.resolved',
        partition: 'refinement',
        stepId: 'resolve-input',
        inputHash: refined.originalInputHash,
        metadata: {
          replacements: refined.resolvedReferences.length,
          termMappings: refined.termMappings.length,
          missingFields: refined.missingFields,
        },
      });
      return { input: inputData, refined };
    },
  });

  const refinementCheckpoint = createStep({
    id: 'refinement-checkpoint',
    inputSchema: RefinementPartitionOutputSchema,
    outputSchema: RefinementPartitionOutputSchema,
    suspendSchema: RefinementSuspendSchema,
    resumeSchema: RefinementResumeSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    execute: async ({ inputData, requestContext, resumeData, suspend, runId, setState }) => {
      if (inputData.refined.status === 'ready') return inputData;
      const actor = actorContext(requestContext);
      if (!resumeData || inputData.refined.revision >= 3) {
        await setState({
          workflowVersion: WORKFLOW_VERSION,
          currentPartition: 'refinement',
          status: 'suspended',
        });
      }
      if (!resumeData) {
        const questions = clarificationQuestions(inputData.refined);
        await safeAudit(dependencies, {
          runId,
          actorUserId: actor.actorId,
          eventType: 'partition.suspended',
          partition: 'refinement',
          stepId: 'refinement-checkpoint',
          planRevision: 0,
          reasonCode: inputData.refined.missingFields.includes('referenced_entity')
            ? 'ambiguous_reference'
            : 'incomplete_context',
          metadata: { questions },
        });
        return suspend({
          step: 'refinement-checkpoint',
          reasonCode: inputData.refined.missingFields.includes('referenced_entity')
            ? 'ambiguous_reference'
            : 'incomplete_context',
          questions,
          refinementRevision: inputData.refined.revision,
        });
      }

      if (inputData.refined.revision >= 3) {
        return suspend({
          step: 'refinement-checkpoint',
          reasonCode: 'incomplete_context',
          questions: ['Please provide the unresolved target and desired result explicitly.'],
          refinementRevision: inputData.refined.revision,
        });
      }
      const session = await dependencies.sessions.get(inputData.input.sessionId, actor.actorId);
      const context = buildRefinementContext(session, inputData.input);
      const revised = refineInput(
        inputData.input,
        {
          ...context,
          referencedEntity: context.referencedEntity ?? {
            title: resumeData.clarification,
            evidenceRef: `clarification:${runId}:${inputData.refined.revision + 1}`,
          },
        },
        inputData.refined.revision + 1,
        resumeData.clarification,
      );
      await safeAudit(dependencies, {
        runId,
        actorUserId: actor.actorId,
        eventType: 'refinement.revised',
        partition: 'refinement',
        stepId: 'refinement-checkpoint',
        reasonCode: 'user_clarification',
        outputHash: sha256(revised.canonicalRequest),
        metadata: { refinementRevision: revised.revision },
      });
      return { input: inputData.input, refined: revised };
    },
  });

  const inputRefinementWorkflow = createWorkflow({
    id: 'input-refinement-v1',
    inputSchema: WorkflowStartInputSchema,
    outputSchema: RefinementPartitionOutputSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    options: { shouldPersistSnapshot: () => true },
  })
    .then(resolveInput)
    .then(refinementCheckpoint)
    .commit();

  const goalStep = createStep({
    id: 'set-goal',
    inputSchema: RefinementPartitionOutputSchema,
    outputSchema: PlanningDataSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    execute: async ({ inputData, requestContext, runId, setState }) => {
      await setState({
        workflowVersion: WORKFLOW_VERSION,
        currentPartition: 'plan',
        status: 'running',
      });
      const actor = actorContext(requestContext);
      const goal = setGoal(inputData.refined);
      await safeAudit(dependencies, {
        runId,
        actorUserId: actor.actorId,
        eventType: 'goal.set',
        partition: 'plan',
        stepId: 'set-goal',
        outputHash: sha256(JSON.stringify(goal)),
      });
      return {
        ...inputData,
        goal,
        evidence: [],
        correctionCount: 0,
      };
    },
  });

  const checkContext = createStep({
    id: 'check-context',
    inputSchema: PlanningDataSchema,
    outputSchema: PlanningDataSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    execute: async ({ inputData, requestContext, runId }) => {
      if (!requiresPlanningEvidence(inputData)) return inputData;
      return checkEvidence(inputData, requestContext, runId, inputData.refined.canonicalRequest);
    },
  });

  const chooseApproach = createStep({
    id: 'make-choice',
    inputSchema: PlanningDataSchema,
    outputSchema: PlanningDataSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    execute: async ({ inputData, requestContext, runId }) => {
      const actor = actorContext(requestContext);
      const choice = makeChoice(inputData.refined, inputData.evidence);
      await safeAudit(dependencies, {
        runId,
        actorUserId: actor.actorId,
        eventType: 'choice.made',
        partition: 'plan',
        stepId: 'make-choice',
        evidenceRefs: choice.evidenceRefs,
        metadata: {
          approach: choice.approach,
          how: choice.how,
          why: choice.why,
        },
      });
      return { ...inputData, choice };
    },
  });

  const buildPhasePlan = createStep({
    id: 'build-phase-plan',
    inputSchema: PlanningDataSchema,
    outputSchema: PlanningDataSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    execute: async ({ inputData }) => {
      if (!inputData.goal || !inputData.choice) {
        throw new Error('Goal and choice are required before plan construction.');
      }
      return {
        ...inputData,
        plan: buildPlan(inputData.refined, inputData.goal, inputData.evidence, inputData.choice),
      };
    },
  });

  const correctPhase = createStep({
    id: 'correct-phase',
    inputSchema: PlanningDataSchema,
    outputSchema: PlanningDataSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    execute: async ({ inputData, requestContext, runId }) => {
      if (!inputData.failure) return inputData;
      if (!inputData.plan) throw new Error('A plan is required for phase correction.');
      if (inputData.correctionCount >= MAX_CORRECTIONS) {
        throw new Error('The phase correction limit was reached.');
      }
      const ledger = inputData.completedPhases ?? [];
      const completed = inputData.failure.completedPhaseIds;
      if (
        inputData.failure.runId !== runId ||
        ledger.length !== completed.length ||
        ledger.some((phase) => !completed.includes(phase.phaseId))
      ) {
        throw new Error('The phase correction requires a matching snapshot.');
      }
      const actor = actorContext(requestContext);
      const previousHash = inputData.plan.planHash;
      const plan = correctPlanPhase(inputData.plan, inputData.failure);
      await safeAudit(dependencies, {
        runId,
        actorUserId: actor.actorId,
        eventType: 'plan.corrected',
        partition: 'plan',
        stepId: 'correct-phase',
        phaseId: inputData.failure.phaseId,
        planRevision: plan.revision,
        reasonCode: inputData.failure.errorCode,
        evidenceRefs: inputData.failure.evidenceRefs,
        inputHash: previousHash,
        outputHash: plan.planHash,
      });
      return {
        ...inputData,
        plan,
        failure: undefined,
        correctionCount: inputData.correctionCount + 1,
      };
    },
  });

  const planCheckpoint = createStep({
    id: 'plan-checkpoint',
    inputSchema: PlanningDataSchema,
    outputSchema: PlanPartitionOutputSchema,
    suspendSchema: PlanSuspendSchema,
    resumeSchema: PlanResumeSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    execute: async ({ inputData, requestContext, resumeData, suspend, runId, setState }) => {
      if (!inputData.plan) throw new Error('Plan checkpoint requires a plan.');
      const actor = actorContext(requestContext);
      let plan = validatePlan(inputData.plan);
      const pause = async (payload: Parameters<typeof suspend>[0]) => {
        await setState({
          workflowVersion: WORKFLOW_VERSION,
          currentPartition: 'plan',
          status: 'suspended',
        });
        return suspend(payload);
      };

      if (inputData.contextFailure) return { ...inputData, plan };
      if (!plan.contextAssessment.sufficient && requiresPlanningEvidence(inputData)) {
        if (!resumeData?.clarification) {
          return pause({
            step: 'plan-checkpoint',
            reasonCode: 'missing_evidence',
            questions: [
              'No current authorized evidence supports this request. Which approved source or additional context should be used?',
            ],
            planRevision: plan.revision,
          });
        }
        const canonicalRequest = `${inputData.refined.canonicalRequest} ${resumeData.clarification}`;
        inputData = await checkEvidence(inputData, requestContext, runId, canonicalRequest);
        if (inputData.contextFailure) return { ...inputData, plan };
        const evidence = inputData.evidence;
        if (!evidence.length) {
          return pause({
            step: 'plan-checkpoint',
            reasonCode: 'missing_evidence',
            questions: [
              'The clarification still has no authorized evidence. Provide an approved source.',
            ],
            planRevision: plan.revision,
          });
        }
        inputData = { ...inputData, refined: { ...inputData.refined, canonicalRequest } };
        const goal = setGoal(inputData.refined);
        const choice = makeChoice(inputData.refined, evidence);
        plan = validatePlan(buildPlan(inputData.refined, goal, evidence, choice));
      }

      const approvalRequired = plan.phases.some(
        (phase) =>
          phase.approval !== 'none' &&
          !inputData.completedPhases?.some((item) => item.phaseId === phase.phaseId),
      );
      if (approvalRequired && resumeData?.approved !== true) {
        return pause({
          step: 'plan-checkpoint',
          reasonCode: 'approval_required',
          questions: ['Approve the checked plan before the workflow invokes its protected tool.'],
          planRevision: plan.revision,
        });
      }

      await safeAudit(dependencies, {
        runId,
        actorUserId: actor.actorId,
        eventType: 'plan.checkpointed',
        partition: 'plan',
        stepId: 'plan-checkpoint',
        planRevision: plan.revision,
        evidenceRefs: plan.contextAssessment.evidenceRefs,
        outputHash: plan.planHash,
      });
      return {
        input: inputData.input,
        refined: inputData.refined,
        plan,
        completedPhases: inputData.completedPhases,
        retries: inputData.retries,
        correctionCount: inputData.correctionCount,
      };
    },
  });

  const planWorkflow = createWorkflow({
    id: 'plan-module-v1',
    inputSchema: RefinementPartitionOutputSchema,
    outputSchema: PlanPartitionOutputSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    options: { shouldPersistSnapshot: () => true },
  })
    .then(goalStep)
    .then(checkContext)
    .then(chooseApproach)
    .then(buildPhasePlan)
    .then(correctPhase)
    .then(planCheckpoint)
    .commit();

  const preflight = createStep({
    id: 'preflight',
    inputSchema: PlanPartitionOutputSchema,
    outputSchema: RunDataSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    execute: async ({ inputData, requestContext, runId, setState }) => {
      await setState({
        workflowVersion: WORKFLOW_VERSION,
        currentPartition: 'run',
        status: 'running',
      });
      const plan = validatePlan(inputData.plan);
      const completedPhases = inputData.completedPhases ?? [];
      const ids = new Set(completedPhases.map((item) => item.phaseId));
      for (const item of completedPhases) {
        const phase = plan.phases.find((candidate) => candidate.phaseId === item.phaseId);
        if (
          !phase ||
          phase.phaseRevision !== item.phaseRevision ||
          ids.size !== completedPhases.length ||
          item.idempotencyKey !== `${runId}:${item.phaseId}:${item.phaseRevision}` ||
          phase.dependsOn.some((id) => !ids.has(id))
        ) {
          throw new Error('Invalid completed phase ledger.');
        }
      }
      let failedPhase = inputData.contextFailure;
      const pending = plan.phases.filter((phase) => !ids.has(phase.phaseId));
      if (!failedPhase && pending.length) {
        const actor = actorContext(requestContext);
        let current = pending[0]!;
        try {
          const refreshed = await refreshActor(dependencies, actor, completedPhases);
          for (const phase of pending) {
            current = phase;
            checkPermission(dependencies.tools, phase, refreshed);
          }
        } catch (error) {
          failedPhase = failurePacket(error, {
            runId,
            planRevision: plan.revision,
            phaseId: current.phaseId,
            phaseRevision: current.phaseRevision,
            inputHash: sha256(JSON.stringify(current.input)),
            completedPhaseIds: [...ids],
            evidenceRefs: current.evidenceRefs,
          });
        }
      }
      return RunDataSchema.parse({
        ...inputData,
        plan,
        completedPhases,
        outputSummaries: completedPhases.map((phase) => phase.summary),
        failedPhase,
        status: failedPhase ? 'failed' : 'running',
      });
    },
  });

  const executePhase = createStep({
    id: 'execute-phase',
    inputSchema: RunDataSchema,
    outputSchema: RunDataSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    retries: 0,
    execute: async ({ inputData, requestContext, runId }) => {
      if (inputData.status !== 'running') return inputData;
      const completedIds = new Set(inputData.completedPhases.map((phase) => phase.phaseId));
      const phase = inputData.plan.phases.find(
        (candidate) =>
          !completedIds.has(candidate.phaseId) &&
          candidate.dependsOn.every((dependency) => completedIds.has(dependency)),
      );
      if (!phase) {
        return RunDataSchema.parse({
          ...inputData,
          status: completedIds.size === inputData.plan.phases.length ? 'completed' : 'failed',
        });
      }

      const original = actorContext(requestContext);
      const retryCount = inputData.attempt;
      const idempotencyKey = `${runId}:${phase.phaseId}:${phase.phaseRevision}`;
      try {
        const actor = await refreshActor(dependencies, original, inputData.completedPhases);
        checkPermission(dependencies.tools, phase, actor);
        await safeAudit(dependencies, {
          runId,
          actorUserId: actor.actorId,
          eventType: retryCount > 0 ? 'phase.retried' : 'phase.started',
          partition: 'run',
          stepId: 'execute-phase',
          phaseId: phase.phaseId,
          planRevision: inputData.plan.revision,
          inputHash: sha256(JSON.stringify(phase.input)),
          metadata: { retryCount, idempotencyKey },
        });

        const result = await dependencies.tools.execute(phase.toolId, phase.input, {
          runId,
          sessionId: inputData.input.sessionId,
          actorId: actor.actorId,
          actorRole: actor.actorRole,
          requestId: actor.requestId,
          attempt: retryCount,
          accessScopes: actor.accessScopes,
          webSearchEnabled: inputData.input.webSearchEnabled,
          idempotencyKey,
          approved: false,
          requireEvidence: inputData.refined.intent !== 'answer',
          refreshScopes: async () => {
            const current = await refreshActor(dependencies, original, inputData.completedPhases);
            checkPermission(dependencies.tools, phase, current);
            return current.accessScopes;
          },
          retrieve: (query) =>
            retrieve(
              'execute',
              requestContext,
              runId,
              actor,
              query,
              inputData.input.webSearchEnabled,
            ),
        });
        const outputHash = sha256(JSON.stringify(result.output));
        const completed = CompletedPhaseSchema.parse({
          phaseId: phase.phaseId,
          phaseRevision: phase.phaseRevision,
          idempotencyKey,
          outputHash,
          accessScopes: actor.accessScopes,
          unsupported: result.unsupported,
          summary: result.summary,
          evidenceRefs: result.evidenceRefs,
        });
        await safeAudit(dependencies, {
          runId,
          actorUserId: actor.actorId,
          eventType: 'phase.completed',
          partition: 'run',
          stepId: 'execute-phase',
          phaseId: phase.phaseId,
          planRevision: inputData.plan.revision,
          evidenceRefs: result.evidenceRefs,
          outputHash,
        });
        const completedPhases = [...inputData.completedPhases, completed];
        return RunDataSchema.parse({
          ...inputData,
          completedPhases,
          attempt: 0,
          outputSummaries: [...inputData.outputSummaries, result.summary],
          status: completedPhases.length === inputData.plan.phases.length ? 'completed' : 'running',
        });
      } catch (error) {
        if (
          isTransient(error) &&
          phase.retryPolicy === 'transient_only' &&
          phase.impact === 'read_only' &&
          phase.approval === 'none' &&
          retryCount < MAX_RETRIES
        ) {
          // The existing Mastra loop checkpoints the attempt without throwing
          // provider errors or sharing retry counters across phases.
          return { ...inputData, attempt: retryCount + 1, retries: inputData.retries + 1 };
        }
        await logToolFailure(dependencies, error, original, inputData.input.sessionId);
        const failure = failurePacket(error, {
          runId,
          planRevision: inputData.plan.revision,
          phaseId: phase.phaseId,
          phaseRevision: phase.phaseRevision,
          inputHash: sha256(JSON.stringify(phase.input)),
          completedPhaseIds: [...completedIds],
          evidenceRefs: phase.evidenceRefs,
        });
        await safeAudit(dependencies, {
          runId,
          actorUserId: original.actorId,
          eventType: 'phase.failed',
          partition: 'run',
          stepId: 'execute-phase',
          phaseId: phase.phaseId,
          planRevision: inputData.plan.revision,
          reasonCode: failure.errorCode,
          evidenceRefs: failure.evidenceRefs,
        });
        return RunDataSchema.parse({
          ...inputData,
          failedPhase: failure,
          status:
            canCorrectPhase(phase, failure) && inputData.correctionCount < MAX_CORRECTIONS
              ? 'needs_correction'
              : 'failed',
        });
      }
    },
  });

  const synthesizeResult = createStep({
    id: 'synthesize-result',
    inputSchema: RunDataSchema,
    outputSchema: WorkflowOutputSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    execute: async ({ inputData, runId, setState }) => {
      const output = WorkflowOutputSchema.parse({
        runId,
        status:
          inputData.status === 'completed'
            ? 'completed'
            : inputData.status === 'needs_correction'
              ? 'needs_correction'
              : 'failed',
        summary:
          inputData.status === 'completed'
            ? inputData.outputSummaries.join('\n\n')
            : (inputData.failedPhase?.safeMessage ?? ASSISTANT_FAILURE_RESPONSE),
        refined: inputData.refined,
        plan: inputData.plan,
        completedPhaseIds: inputData.completedPhases.map((phase) => phase.phaseId),
        completedPhases: inputData.completedPhases,
        retries: inputData.retries,
        evidenceRefs:
          inputData.failedPhase?.failureClass === 'authorization'
            ? []
            : [...new Set(inputData.completedPhases.flatMap((phase) => phase.evidenceRefs))],
        corrections: inputData.correctionCount,
        ...(inputData.failedPhase ? { failure: inputData.failedPhase } : {}),
      });
      await setState({
        workflowVersion: WORKFLOW_VERSION,
        currentPartition: outputPartition(output),
        status: output.status === 'needs_correction' ? 'running' : output.status,
      });
      return output;
    },
  });

  const runWorkflow = createWorkflow({
    id: 'run-module-v1',
    inputSchema: PlanPartitionOutputSchema,
    outputSchema: WorkflowOutputSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    options: { shouldPersistSnapshot: () => true },
  })
    .then(preflight)
    .dowhile(
      executePhase,
      async ({ inputData }) =>
        inputData.status === 'running' &&
        inputData.completedPhases.length < inputData.plan.phases.length,
    )
    .then(synthesizeResult)
    .commit();

  const parentWorkflow = createWorkflow({
    id: WORKFLOW_VERSION,
    inputSchema: WorkflowStartInputSchema,
    outputSchema: WorkflowOutputSchema,
    stateSchema: WorkflowStateSchema,
    requestContextSchema: WorkflowRequestContextSchema,
    options: {
      shouldPersistSnapshot: () => true,
      onFinish: async (result) => {
        const output =
          result.status === 'success' ? WorkflowOutputSchema.safeParse(result.result) : undefined;
        await dependencies.onFinish?.({
          runId: result.runId,
          status: result.status,
          ...(output?.success ? { result: output.data } : {}),
          ...(result.error?.message ? { errorCode: 'workflow_execution_failed' } : {}),
        });
      },
    },
  })
    .then(inputRefinementWorkflow)
    .then(planWorkflow)
    .then(runWorkflow)
    .commit();

  return {
    parentWorkflow,
    inputRefinementWorkflow,
    planWorkflow,
    runWorkflow,
  };
}

function requiresPlanningEvidence({ refined }: Pick<PlanningData, 'refined'>) {
  return refined.intent === 'draft' || refined.intent === 'execute';
}

function isTransient(error: unknown) {
  return (
    error instanceof WorkflowToolError &&
    error.failureClass === 'transient' &&
    error.aiFailure?.retryable !== false
  );
}

function checkPermission(
  tools: WorkflowToolRegistry,
  phase: Pick<PlanPhase, 'toolId' | 'impact' | 'approval'>,
  actor: WorkflowRequestContext,
) {
  const definition = tools.definition(phase.toolId);
  if (!definition)
    throw new WorkflowToolError('plan_defect', 'unknown_tool', ASSISTANT_FAILURE_RESPONSE);
  if (
    !definition.allowedRoles.includes(actor.actorRole) ||
    (phase.approval === 'admin' && actor.actorRole !== 'admin')
  ) {
    throw new WorkflowToolError('authorization', 'tool_role_forbidden', ASSISTANT_FAILURE_RESPONSE);
  }
  // The v1 interactive registry is read-only. A stale or mislabeled plan
  // must never act as approval for an adapter with side effects.
  if (definition.impact !== 'read_only' || phase.impact !== definition.impact) {
    throw new WorkflowToolError(
      'authorization',
      'tool_impact_forbidden',
      ASSISTANT_FAILURE_RESPONSE,
    );
  }
}

async function logToolFailure(
  dependencies: RagWorkflowDependencies,
  error: unknown,
  actor: WorkflowRequestContext,
  sessionId: string,
): Promise<void> {
  if (!(error instanceof WorkflowToolError) || !error.aiFailure) return;
  await recordAiFailureSafely(dependencies.logs, error.aiFailure, { ...actor, sessionId });
}

function actorContext(requestContext: {
  get<T = unknown>(key: string): T;
}): WorkflowRequestContext {
  return WorkflowRequestContextSchema.parse({
    actorId: requestContext.get('actorId'),
    actorRole: requestContext.get('actorRole'),
    accessScopes: requestContext.get('accessScopes'),
    requestId: requestContext.get('requestId'),
  });
}

function toEvidenceReference(source: SourceProvenance): EvidenceReference {
  return {
    id: source.id,
    title: source.title,
    sourceType: source.sourceType ?? (source.kind === 'web' ? 'web' : 'knowledge_base'),
    sourceId: stringMetadata(source.metadata?.sourceId),
    sourceVersionId: stringMetadata(source.metadata?.sourceVersionId),
    sectionKey: stringMetadata(source.metadata?.sectionKey),
    score: source.score ?? source.confidence,
  };
}

function stringMetadata(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function failurePacket(
  error: unknown,
  base: Omit<FailurePacket, 'failureClass' | 'errorCode' | 'safeMessage'>,
): FailurePacket {
  const classified = policyError(error);
  if (classified) {
    return {
      ...base,
      failureClass: classified.failureClass,
      errorCode: classified.code,
      safeMessage:
        classified.failureClass === 'context_gap'
          ? UNSUPPORTED_INFORMATION_RESPONSE
          : ASSISTANT_FAILURE_RESPONSE,
    };
  }
  return {
    ...base,
    failureClass: 'unexpected',
    errorCode: 'unexpected_tool_error',
    safeMessage: ASSISTANT_FAILURE_RESPONSE,
  };
}

async function safeAudit(
  dependencies: RagWorkflowDependencies,
  event: WorkflowAuditInput,
): Promise<void> {
  try {
    await dependencies.audit?.(event);
  } catch {
    console.error('Failed to persist RAG workflow audit event.');
  }
}

async function refreshActor(
  dependencies: RagWorkflowDependencies,
  actor: WorkflowRequestContext,
  completed?: WorkflowOutput['completedPhases'],
): Promise<WorkflowRequestContext> {
  try {
    const refreshed = dependencies.refreshAuthorization
      ? WorkflowRequestContextSchema.parse(await dependencies.refreshAuthorization({ ...actor }))
      : actor;
    if (
      refreshed.actorId === actor.actorId &&
      refreshed.requestId === actor.requestId &&
      coversCompletedPhases(refreshed.accessScopes, completed)
    )
      return refreshed;
  } catch {
    // A failed lookup cannot grant or retain permissions from a snapshot.
  }
  throw new WorkflowToolError(
    'authorization',
    'authorization_refresh_failed',
    ASSISTANT_FAILURE_RESPONSE,
  );
}
