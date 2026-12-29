import { randomUUID } from 'node:crypto';
import { RequestContext } from '@mastra/core/request-context';
import type {
  CorrectRagWorkflowRequest,
  RagWorkflowEventsResponse,
  RagWorkflowPlanSummary,
  RagWorkflowResponse,
  ResumeRagWorkflowRequest,
  SourceProvenance,
  StartRagWorkflowRequest,
} from '@onboarding/shared';
import type { AuthenticatedUser } from '../../auth';
import { AppError } from '../../core/errors/appError';
import type { SessionRepository } from '../../sessionRepository';
import { reviewUncitedHistory } from '../assistant/assistantResponse';
import {
  coversCompletedPhases,
  ExecutionPlanSchema,
  FailurePacketSchema,
  MAX_CORRECTIONS,
  MAX_RETRIES,
  outputPartition,
  RefinementSuspendSchema,
  PlanSuspendSchema,
  WorkflowOutputSchema,
  WorkflowStartInputSchema,
  WORKFLOW_VERSION,
  type ExecutionPlan,
  type FailurePacket,
  type PlanningData,
  type WorkflowOutput,
  type WorkflowRequestContext,
} from './ragWorkflow.contracts';
import { isIndexedEvidenceId, matchesIndexedEvidence } from './ragWorkflow.evidence';
import type { RagWorkflowRepository, RagWorkflowRunRecord } from './ragWorkflow.repository';
import type { RagWorkflowRuntime } from './ragWorkflow.runtime';
import { canCorrectPhase } from './ragWorkflow.planning';

interface RagWorkflowServiceOptions {
  enabled: boolean;
  sessions: SessionRepository;
  repository: RagWorkflowRepository;
  runtime?: Pick<RagWorkflowRuntime, 'workflows'>;
  resolveAccessScopes(userId: string): Promise<string[]>;
  resolveIndexedSource?(
    sourceId: string,
    allowedAccessScopes: string[],
  ): Promise<SourceProvenance | null>;
}

type MastraResultLike =
  | {
      status: 'success';
      result: unknown;
    }
  | {
      status: 'suspended';
      suspendPayload?: unknown;
    }
  | {
      status: 'failed' | 'tripwire' | 'paused';
      error?: { message?: string } | Error;
    };

export class RagWorkflowService {
  constructor(private readonly options: RagWorkflowServiceOptions) {}

  async start(
    sessionId: string,
    request: StartRagWorkflowRequest,
    user: AuthenticatedUser,
    requestId: string,
  ): Promise<RagWorkflowResponse> {
    const runtime = this.requireRuntime();
    await this.options.sessions.get(sessionId, user.id);
    const input = WorkflowStartInputSchema.parse({ ...request, sessionId });
    const existing = await this.options.repository.findByClientRequest(
      user.id,
      sessionId,
      input.clientRequestId,
    );
    const accessScopes = await this.requireAccessScopes(user.id, existing);
    if (existing) return this.toResponse(existing);

    const now = new Date().toISOString();
    const runId = randomUUID();
    const requestContext = this.requestContext(user, requestId, accessScopes);
    const record = await this.options.repository.create({
      id: runId,
      workflowVersion: WORKFLOW_VERSION,
      sessionId,
      ownerId: user.id,
      clientRequestId: input.clientRequestId,
      status: 'running',
      currentPartition: 'refinement',
      planRevision: 0,
      requestInput: input,
      createdAt: now,
      updatedAt: now,
    });
    // Only the unique-key winner starts Mastra.
    if (record.id !== runId) return this.get(sessionId, record.id, user);
    await this.options.repository.appendAudit({
      runId,
      actorUserId: user.id,
      eventType: 'workflow.started',
      partition: 'refinement',
      evidenceRefs: [],
      metadata: { workflowVersion: WORKFLOW_VERSION, requestId },
    });

    const run = runtime.workflows.parentWorkflow.createRun({
      runId,
      resourceId: sessionId,
    });
    return this.settle(
      record,
      requestContext,
      run.then((workflow) =>
        workflow.start({
          inputData: input,
          initialState: {
            workflowVersion: WORKFLOW_VERSION,
            currentPartition: 'refinement',
            status: 'running',
          },
          requestContext,
        }),
      ) as Promise<MastraResultLike>,
    );
  }

  async get(
    sessionId: string,
    runId: string,
    user: AuthenticatedUser,
  ): Promise<RagWorkflowResponse> {
    const { record } = await this.requireOwnedRun(sessionId, runId, user.id);
    return this.toResponse(record);
  }

  async events(
    sessionId: string,
    runId: string,
    user: AuthenticatedUser,
  ): Promise<RagWorkflowEventsResponse> {
    await this.requireOwnedRun(sessionId, runId, user.id);
    const events = await this.options.repository.listAudit(runId);
    return {
      events: events
        .filter(
          (event) =>
            event.eventType !== 'phase.retried' &&
            event.reasonCode !== 'assistant_temporarily_unavailable',
        )
        .map((event) => ({
          id: event.id,
          eventType: event.eventType,
          partition: event.partition,
          stepId: event.stepId,
          phaseId: event.phaseId,
          planRevision: event.planRevision,
          reasonCode: event.eventType === 'partition.suspended' ? event.reasonCode : undefined,
          eventAt: event.eventAt,
          metadata: publicEventMetadata(event.metadata),
        })),
    };
  }

  async resume(
    sessionId: string,
    runId: string,
    request: ResumeRagWorkflowRequest,
    user: AuthenticatedUser,
    requestId: string,
  ): Promise<RagWorkflowResponse> {
    const runtime = this.requireRuntime();
    const { record, accessScopes } = await this.requireOwnedRun(sessionId, runId, user.id);
    if (record.status !== 'suspended') {
      throw AppError.conflict('Only a suspended workflow can be resumed.');
    }
    const pending = this.toResponse(record).suspension;
    if (pending && request.step !== pending.step) {
      throw AppError.conflict('The requested step is not suspended.');
    }
    if (pending?.reasonCode === 'missing_evidence' && !request.clarification?.trim()) {
      throw AppError.conflict('This checkpoint needs an approved source or clarification.');
    }
    const stepPath =
      request.step === 'refinement-checkpoint'
        ? ['input-refinement-v1', request.step]
        : ['plan-module-v1', request.step];
    const requestContext = this.requestContext(user, requestId, accessScopes);
    await this.options.repository.appendAudit({
      runId,
      actorUserId: user.id,
      eventType: 'workflow.resumed',
      partition: record.currentPartition,
      stepId: request.step,
      evidenceRefs: [],
      metadata: { requestId },
    });
    const run = runtime.workflows.parentWorkflow.createRun({ runId, resourceId: sessionId });
    return this.settle(
      record,
      requestContext,
      run.then((workflow) =>
        workflow.resume({
          step: stepPath,
          resumeData:
            request.step === 'refinement-checkpoint'
              ? { clarification: request.clarification }
              : {
                  clarification: request.clarification,
                  approved: request.approved,
                },
          requestContext,
        }),
      ) as Promise<MastraResultLike>,
    );
  }

  async correct(
    sessionId: string,
    runId: string,
    request: CorrectRagWorkflowRequest,
    user: AuthenticatedUser,
    requestId: string,
  ): Promise<RagWorkflowResponse> {
    const { record, accessScopes } = await this.requireOwnedRun(sessionId, runId, user.id);
    if (record.status !== 'failed' || !record.plan || !record.refinement) {
      throw AppError.conflict('The workflow has no checked plan to correct.');
    }
    const plan = ExecutionPlanSchema.parse(record.plan);
    const existingFailure = FailurePacketSchema.safeParse(record.lastFailure);
    const failedPhase = plan.phases.find((phase) => phase.phaseId === request.phaseId);
    if (!failedPhase) throw AppError.validation('The requested phase does not exist.');
    const output = WorkflowOutputSchema.safeParse(record.result);
    if (
      !existingFailure.success ||
      !output.success ||
      output.data.plan.planHash !== plan.planHash ||
      record.planRevision !== plan.revision ||
      existingFailure.data.phaseId !== failedPhase.phaseId ||
      !canRecover(record, output.data, existingFailure.data)
    ) {
      throw AppError.conflict('The failed phase is not eligible for correction.');
    }
    const requestContext = this.requestContext(user, requestId, accessScopes);
    const failure = { ...existingFailure.data, safeMessage: request.reason };
    return this.settle(
      record,
      requestContext,
      this.timeTravelCorrection(record, failure, output.data, requestContext),
    );
  }

  private async settle(
    record: RagWorkflowRunRecord,
    context: RequestContext<WorkflowRequestContext>,
    execution: Promise<MastraResultLike>,
  ): Promise<RagWorkflowResponse> {
    let result: MastraResultLike;
    try {
      result = await execution;
      let previousRevision = -1;
      // Never publish an intermediate repair request as a terminal failure.
      while (result.status === 'success') {
        const output = WorkflowOutputSchema.parse(result.result);
        if (output.runId !== record.id) throw new Error('Run mismatch');
        if (
          output.status !== 'needs_correction' ||
          !output.failure ||
          !canRecover(record, output, output.failure) ||
          output.plan.revision <= previousRevision
        ) {
          break;
        }
        previousRevision = output.plan.revision;
        result = await this.timeTravelCorrection(record, output.failure, output, context);
      }
    } catch {
      result = { status: 'failed' };
    }
    return this.toResponse(await this.persistResult(record, result, record.ownerId));
  }

  private async timeTravelCorrection(
    record: RagWorkflowRunRecord,
    failure: FailurePacket,
    output: WorkflowOutput,
    requestContext: RequestContext<WorkflowRequestContext>,
  ): Promise<MastraResultLike> {
    const runtime = this.requireRuntime();
    const input = WorkflowStartInputSchema.parse(record.requestInput);
    const { refined, plan } = output;
    const planningData: PlanningData = {
      input,
      refined,
      evidence: [],
      plan,
      failure,
      completedPhases: output.completedPhases,
      retries: output.retries,
      correctionCount: output.corrections,
    };
    const run = await runtime.workflows.parentWorkflow.createRun({
      runId: record.id,
      resourceId: record.sessionId,
    });
    await this.options.repository.appendAudit({
      runId: record.id,
      actorUserId: record.ownerId,
      eventType: 'workflow.time_travel',
      partition: 'plan',
      stepId: 'correct-phase',
      phaseId: failure.phaseId,
      planRevision: plan.revision,
      reasonCode: failure.errorCode,
      evidenceRefs: failure.evidenceRefs,
      metadata: {},
    });
    return run.timeTravel({
      step: ['plan-module-v1', 'correct-phase'],
      inputData: planningData,
      requestContext,
    }) as Promise<MastraResultLike>;
  }

  private async persistResult(
    record: RagWorkflowRunRecord,
    result: MastraResultLike,
    actorUserId: string,
  ): Promise<RagWorkflowRunRecord> {
    if (result.status === 'suspended') {
      const suspension = parseSuspension(result.suspendPayload);
      const partition = suspension?.step === 'refinement-checkpoint' ? 'refinement' : 'plan';
      return this.options.repository.update(record.id, {
        status: 'suspended',
        currentPartition: partition,
        result: suspension ? { suspension } : undefined,
      });
    }
    if (result.status === 'success') {
      const output = WorkflowOutputSchema.parse(result.result);
      const status = output.status === 'completed' ? 'completed' : 'failed';
      await this.options.repository.appendAudit({
        runId: record.id,
        actorUserId,
        eventType: output.status === 'completed' ? 'workflow.completed' : 'workflow.failed',
        partition: outputPartition(output),
        phaseId: output.failure?.phaseId,
        planRevision: output.plan.revision,
        reasonCode: output.failure?.errorCode,
        evidenceRefs: output.evidenceRefs,
        metadata: {
          corrections: output.corrections,
          retries: output.retries ?? 0,
          outcome: terminalOutcome(output),
        },
      });
      return this.options.repository.update(record.id, {
        status,
        currentPartition: outputPartition(output),
        planRevision: output.plan.revision,
        refinement: output.refined,
        plan: output.plan,
        result: output,
        lastFailure: output.failure,
        safeErrorCode: output.failure?.errorCode,
        ...(status === 'completed' ? { completedAt: new Date().toISOString() } : {}),
      });
    }

    const safeErrorCode = result.status === 'tripwire' ? 'workflow_tripwire' : 'workflow_failed';
    await this.options.repository.appendAudit({
      runId: record.id,
      actorUserId,
      eventType: 'workflow.failed',
      partition: record.currentPartition,
      reasonCode: safeErrorCode,
      evidenceRefs: [],
      metadata: { outcome: safeErrorCode },
    });
    return this.options.repository.update(record.id, {
      status: 'failed',
      safeErrorCode,
    });
  }

  private async requireOwnedRun(sessionId: string, runId: string, ownerId: string) {
    this.requireRuntime();
    const record = await this.options.repository.get(runId, ownerId, sessionId);
    if (!record) throw AppError.notFound('RAG workflow run not found.');
    return { record, accessScopes: await this.requireAccessScopes(ownerId, record) };
  }

  private async requireAccessScopes(ownerId: string, record?: RagWorkflowRunRecord) {
    const scopes = await this.options.resolveAccessScopes(ownerId).catch((): string[] => []);
    if (!scopes.length) throw new AppError('FORBIDDEN', 'Workflow access is unavailable.');
    // One source may be authorized by several scopes. Without per-source
    // attribution, only an unchanged or broader grant can replay a saved answer.
    const output = record && WorkflowOutputSchema.safeParse(record.result);
    if (
      output?.success &&
      (!coversCompletedPhases(scopes, output.data.completedPhases) ||
        !(await this.hasCurrentEvidence(output.data, scopes)))
    ) {
      throw new AppError('FORBIDDEN', 'Workflow access is unavailable.');
    }
    return scopes;
  }

  private async hasCurrentEvidence(output: WorkflowOutput, scopes: string[]) {
    // A v1 output may have only final citations. A partially completed run can
    // instead retain evidence on its phase ledger for the next correction.
    const references = new Set(output.evidenceRefs);
    for (const phase of output.completedPhases ?? []) {
      for (const id of phase.evidenceRefs) references.add(id);
    }
    if (output.status === 'needs_correction') {
      for (const id of output.failure?.evidenceRefs ?? []) references.add(id);
    }
    // Check each indexed passage once on this read. Never fall through to
    // adapters, a historical excerpt or a previous request's authorization.
    try {
      for (const id of references) {
        if (!isIndexedEvidenceId(id)) continue;
        if (!this.options.resolveIndexedSource) return false;
        const current = await this.options.resolveIndexedSource(id, scopes);
        if (!matchesIndexedEvidence(id, current, scopes)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private requestContext(
    user: AuthenticatedUser,
    requestId: string,
    accessScopes: string[],
  ): RequestContext<WorkflowRequestContext> {
    return new RequestContext<WorkflowRequestContext>([
      ['actorId', user.id],
      ['actorRole', user.role === 'admin' ? 'admin' : 'user'],
      ['accessScopes', accessScopes],
      ['requestId', requestId],
    ]);
  }

  private requireRuntime(): Pick<RagWorkflowRuntime, 'workflows'> {
    if (!this.options.enabled || !this.options.runtime) {
      throw AppError.featureDisabled('Mastra RAG workflows are not enabled.');
    }
    return this.options.runtime;
  }

  private toResponse(record: RagWorkflowRunRecord): RagWorkflowResponse {
    const output = WorkflowOutputSchema.safeParse(record.result);
    const suspension = parseSuspension(
      record.result && typeof record.result === 'object' && 'suspension' in record.result
        ? record.result.suspension
        : undefined,
    );
    return {
      runId: record.id,
      status: record.status,
      currentPartition: record.currentPartition,
      ...(record.plan
        ? {
            plan: planSummary(
              ExecutionPlanSchema.parse(record.plan),
              output.success ? output.data : undefined,
            ),
          }
        : {}),
      ...(output.success
        ? {
            result: {
              summary: publicSummary(record, output.data),
              completedPhaseIds: output.data.completedPhaseIds,
              evidenceRefs: output.data.evidenceRefs,
              corrections: output.data.corrections,
            },
          }
        : {}),
      ...(record.status === 'suspended' && suspension ? { suspension } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }
}

function publicSummary(record: RagWorkflowRunRecord, output: WorkflowOutput): string {
  if (record.status !== 'completed' || output.status !== 'completed') return output.summary;

  // Use the saved question, including any clarification. A duplicate start can send
  // different text and the current session may have moved on to another topic.
  const input = WorkflowStartInputSchema.safeParse(record.requestInput);
  const prompt =
    output.refined.canonicalRequest.trim() || (input.success ? input.data.message : '');
  if (!prompt) return output.summary;
  const review = (content: string) =>
    reviewUncitedHistory(prompt, {
      id: record.id,
      createdAt: record.completedAt ?? record.updatedAt,
      role: 'assistant',
      content,
    }).content;

  // A v1 result without a phase ledger only records citations for the whole
  // summary. Planning candidates do not establish support for the answer.
  const cited = new Set(output.evidenceRefs.filter((id) => id.trim()));
  const phases = output.completedPhases;
  if (!phases?.length || phases.map((phase) => phase.summary).join('\n\n') !== output.summary) {
    return cited.size ? output.summary : review(output.summary);
  }
  return phases
    .map((phase) =>
      phase.evidenceRefs.some((id) => cited.has(id)) ? phase.summary : review(phase.summary),
    )
    .join('\n\n');
}

function canRecover(record: RagWorkflowRunRecord, output: WorkflowOutput, failure: FailurePacket) {
  const phase = output.plan.phases.find((item) => item.phaseId === failure.phaseId);
  const completed = output.completedPhases ?? [];
  return (
    output.status === 'needs_correction' &&
    output.runId === record.id &&
    failure.runId === record.id &&
    output.failure?.phaseId === failure.phaseId &&
    output.failure.failureClass === failure.failureClass &&
    output.failure.errorCode === failure.errorCode &&
    output.plan.revision === failure.planRevision &&
    output.corrections === output.plan.revision &&
    output.corrections < MAX_CORRECTIONS &&
    phase &&
    phase.phaseRevision === failure.phaseRevision &&
    canCorrectPhase(phase, failure) &&
    !output.completedPhaseIds.includes(phase.phaseId) &&
    completed.length === output.completedPhaseIds.length &&
    completed.length === failure.completedPhaseIds.length &&
    completed.every(
      (item) =>
        output.completedPhaseIds.includes(item.phaseId) &&
        failure.completedPhaseIds.includes(item.phaseId),
    )
  );
}

function terminalOutcome(output: WorkflowOutput) {
  if (output.status === 'completed' && output.completedPhases?.some((phase) => phase.unsupported))
    return 'unsupported';
  if (output.status === 'completed')
    return output.corrections || output.retries ? 'recovered' : 'first_pass';
  const failure = output.failure;
  if (!failure) return 'unexpected';
  if (failure.failureClass === 'transient' && (output.retries ?? 0) >= MAX_RETRIES)
    return 'retry_exhausted';
  if (
    output.corrections >= MAX_CORRECTIONS &&
    (failure.failureClass === 'verification' || failure.failureClass === 'plan_defect')
  )
    return 'correction_exhausted';
  return failure.failureClass;
}

function publicEventMetadata(metadata: Record<string, unknown>) {
  const result: Record<string, number> = {};
  for (const key of [
    'count',
    'corrections',
    'replacements',
    'termMappings',
    'refinementRevision',
  ]) {
    const value = metadata[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) result[key] = value;
  }
  return result;
}

const publicSuspensionFields = { step: true, reasonCode: true, questions: true } as const;
const refinementSuspension = RefinementSuspendSchema.pick(publicSuspensionFields);
const planSuspension = PlanSuspendSchema.pick(publicSuspensionFields);

function parseSuspension(
  value: unknown,
): { step: string; reasonCode: string; questions: string[] } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const refinement = refinementSuspension.safeParse(
    'input-refinement-v1' in value ? value['input-refinement-v1'] : value,
  );
  if (refinement.success) return refinement.data;
  const plan = planSuspension.safeParse(
    'plan-module-v1' in value ? value['plan-module-v1'] : value,
  );
  return plan.success ? plan.data : undefined;
}

function planSummary(plan: ExecutionPlan, output?: WorkflowOutput): RagWorkflowPlanSummary {
  const completed = new Set(output?.completedPhaseIds ?? []);
  return {
    revision: plan.revision,
    goal: plan.goal.statement,
    approach: plan.choice.approach,
    how: plan.choice.how,
    why: plan.choice.why,
    phases: plan.phases.map((phase) => ({
      phaseId: phase.phaseId,
      title: phase.title,
      status: completed.has(phase.phaseId)
        ? 'completed'
        : output?.failure?.phaseId === phase.phaseId
          ? 'failed'
          : 'pending',
    })),
  };
}
