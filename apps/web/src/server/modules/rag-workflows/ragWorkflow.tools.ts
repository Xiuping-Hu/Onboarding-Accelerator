import type { AnswerProvider } from '../../core/ports/answerProvider';
import { ASSISTANT_FAILURE_RESPONSE } from '../../../lib/assistantResponsePolicy';
import { normalizeAiPipelineError, type AiFailure } from '../../core/errors/aiFailure';
import { AppError } from '../../core/errors/appError';
import { KnowledgeMapNotFoundError } from '../../knowledgeMapService';
import { isGreeting } from './ragWorkflow.refinement';
import type { FailurePacket } from './ragWorkflow.contracts';
import type { LogService } from '../../logService';
import type { KnowledgeMapService } from '../knowledge-maps/knowledgeMap.application.service';
import type { RagRetriever, RagService, RetrievalContext } from '../rag/rag.service';
import { isIndexedEvidenceId, matchesIndexedEvidence } from './ragWorkflow.evidence';
import { materializeProviderAnswer, selectAnswerSources } from '../assistant/assistantResponse';
import { z } from 'zod';

export type WorkflowFailureClass = FailurePacket['failureClass'];

export interface AuthorizedToolContext {
  runId: string;
  sessionId: string;
  actorId: string;
  requestId: string;
  attempt: number;
  actorRole: 'user' | 'admin';
  accessScopes: string[];
  webSearchEnabled: boolean;
  idempotencyKey: string;
  approved: boolean;
  retrieve?: (query: string) => Promise<RetrievalContext>;
  refreshScopes?: () => Promise<string[]>;
  requireEvidence?: boolean;
}

export interface ToolVerification {
  valid: boolean;
  safeMessage?: string;
}

export interface WorkflowToolDefinition<TInput = unknown, TOutput = unknown> {
  id: string;
  inputSchema: z.ZodType<TInput>;
  outputSchema: z.ZodType<TOutput>;
  allowedRoles: Array<'user' | 'admin'>;
  impact: 'read_only' | 'reversible' | 'externally_visible' | 'destructive';
  idempotency: 'required' | 'supported' | 'not_applicable';
  timeoutMs: number;
  execute(input: TInput, context: AuthorizedToolContext): Promise<TOutput>;
  verify?(output: TOutput, context: AuthorizedToolContext): Promise<ToolVerification>;
}

export interface ToolExecutionResult {
  toolId: string;
  unsupported?: true;
  output: unknown;
  summary: string;
  evidenceRefs: string[];
}

export class WorkflowToolRegistry {
  private readonly definitions: Map<string, WorkflowToolDefinition>;

  constructor(definitions: WorkflowToolDefinition[]) {
    this.definitions = new Map(definitions.map((definition) => [definition.id, definition]));
    if (this.definitions.size !== definitions.length) {
      throw new Error('Workflow tool IDs must be unique.');
    }
  }

  has(toolId: string): boolean {
    return this.definitions.has(toolId);
  }

  definition(toolId: string): WorkflowToolDefinition | undefined {
    return this.definitions.get(toolId);
  }

  async execute(
    toolId: string,
    input: unknown,
    context: AuthorizedToolContext,
  ): Promise<ToolExecutionResult> {
    const definition = this.definitions.get(toolId);
    if (!definition) {
      throw new WorkflowToolError('plan_defect', 'unknown_tool', `Unknown tool: ${toolId}`);
    }
    if (!definition.allowedRoles.includes(context.actorRole)) {
      throw new WorkflowToolError(
        'authorization',
        'tool_role_forbidden',
        'The current account is not allowed to use this tool.',
      );
    }
    if (definition.impact !== 'read_only' && !context.approved) {
      throw new WorkflowToolError(
        'authorization',
        'tool_approval_required',
        'This tool requires a fresh approval checkpoint.',
      );
    }
    if (definition.idempotency === 'required' && !context.idempotencyKey) {
      throw new WorkflowToolError(
        'plan_defect',
        'idempotency_key_required',
        'The tool requires an idempotency key.',
      );
    }

    const parsedInput = definition.inputSchema.safeParse(input);
    if (!parsedInput.success) {
      throw new WorkflowToolError('permanent', 'invalid_tool_input', ASSISTANT_FAILURE_RESPONSE);
    }
    const output = await withTimeout(
      definition.execute(parsedInput.data, context),
      definition.timeoutMs,
      toolId,
    );
    const parsedOutput = definition.outputSchema.parse(output);
    const verification = definition.verify
      ? await definition.verify(parsedOutput, context)
      : { valid: true };
    if (!verification.valid) {
      throw new WorkflowToolError(
        'verification',
        'tool_output_verification_failed',
        verification.safeMessage ?? 'The tool output did not pass verification.',
      );
    }

    return {
      toolId,
      output: parsedOutput,
      ...(parsedOutput &&
      typeof parsedOutput === 'object' &&
      'unsupported' in parsedOutput &&
      parsedOutput.unsupported === true
        ? { unsupported: true }
        : {}),
      summary: toolOutputSummary(parsedOutput),
      evidenceRefs: evidenceRefs(parsedOutput),
    };
  }
}

export class WorkflowToolError extends Error {
  constructor(
    readonly failureClass: WorkflowFailureClass,
    readonly code: string,
    safeMessage: string,
    readonly aiFailure?: AiFailure,
  ) {
    super(safeMessage);
    this.name = 'WorkflowToolError';
  }
}

interface ToolRegistryDependencies {
  rag: RagRetriever & Partial<Pick<RagService, 'resolveSource'>>;
  answers: AnswerProvider;
  logs: LogService;
  knowledgeMaps?: Pick<KnowledgeMapService, 'getPublished' | 'search'>;
}

// The provider sees every passage, including ones it might not cite. Do not
// release an answer derived from a withdrawn document or a previous version.
async function checkIndexedEvidence(
  rag: ToolRegistryDependencies['rag'],
  sources: RetrievalContext['sources'],
  context: AuthorizedToolContext,
): Promise<void> {
  const indexed = sources.filter((source) => isIndexedEvidenceId(source.id));
  if (!indexed.length) return;
  try {
    const scopes = context.refreshScopes ? await context.refreshScopes() : context.accessScopes;
    if (rag.resolveSource && context.accessScopes.every((scope) => scopes.includes(scope))) {
      const resolve = rag.resolveSource.bind(rag);
      const checks = await Promise.all(
        indexed.map(async (source) => {
          const current = await resolve(source.id, {
            allowedAccessScopes: context.accessScopes,
            webSearchEnabled: false,
          });
          return (
            current !== null &&
            matchesIndexedEvidence(source.id, current, context.accessScopes) &&
            current.title === source.title &&
            current.excerpt === source.excerpt &&
            current.uri === source.uri
          );
        }),
      );
      if (checks.every(Boolean)) return;
    }
  } catch {
    // A failed lookup cannot extend the original publication's authority.
  }
  throw new WorkflowToolError('authorization', 'evidence_unavailable', ASSISTANT_FAILURE_RESPONSE);
}

const queryInputSchema = z
  .object({
    query: z.string().trim().min(1).max(8_000),
    correctionReason: z.string().max(2_000).optional(),
  })
  .strict();

const groundedAnswerOutputSchema = z.object({
  unsupported: z.literal(true).optional(),
  summary: z.string().min(1),
  evidenceRefs: z.array(z.string()),
});

const knowledgeMapOutputSchema = z.object({
  summary: z.string().min(1),
  evidenceRefs: z.array(z.string()),
  nodeIds: z.array(z.string()),
});

export function createWorkflowToolRegistry(
  dependencies: ToolRegistryDependencies,
): WorkflowToolRegistry {
  const groundedAnswer: WorkflowToolDefinition<
    z.infer<typeof queryInputSchema>,
    z.infer<typeof groundedAnswerOutputSchema>
  > = {
    id: 'grounded-answer',
    inputSchema: queryInputSchema,
    outputSchema: groundedAnswerOutputSchema,
    allowedRoles: ['user', 'admin'],
    impact: 'read_only',
    idempotency: 'not_applicable',
    timeoutMs: 30_000,
    execute: async ({ query }, context) => {
      const retrieval = isGreeting(query)
        ? undefined
        : await (context.retrieve?.(query) ??
            retrieveWorkflowEvidence(dependencies.rag, query, context));
      const sources = retrieval?.sources ?? [];
      if (context.requireEvidence && !sources.length) {
        throw new WorkflowToolError('context_gap', 'missing_evidence', ASSISTANT_FAILURE_RESPONSE);
      }
      const partialRetrievalFailure = retrieval && retrievalTraceFailure(retrieval);
      if (partialRetrievalFailure && context.attempt === 0) {
        await recordAiFailureSafely(dependencies.logs, partialRetrievalFailure, context);
      }

      await checkIndexedEvidence(dependencies.rag, sources, context);
      try {
        const providerAnswer = await dependencies.answers.answer({
          prompt: query,
          sources,
        });
        await checkIndexedEvidence(dependencies.rag, sources, context);
        const answer = materializeProviderAnswer(providerAnswer, query, sources);
        if (answer.kind === 'unsupported') {
          return { summary: answer.content, evidenceRefs: [], unsupported: true };
        }
        return {
          summary: answer.content,
          evidenceRefs: selectAnswerSources(sources, answer.citationSegments).map(
            (source) => source.id,
          ),
        };
      } catch (error) {
        throw workflowAiError(error, {
          errorName: 'AiProviderRequestError',
          stage: 'provider_request',
          retryable: true,
          sanitizedMessage: 'The assistant provider request failed.',
        });
      }
    },
    verify: async (output) => ({
      valid: Boolean(output.summary.trim()),
      safeMessage: ASSISTANT_FAILURE_RESPONSE,
    }),
  };

  const knowledgeMapSearch: WorkflowToolDefinition<
    z.infer<typeof queryInputSchema>,
    z.infer<typeof knowledgeMapOutputSchema>
  > = {
    id: 'knowledge-map-search',
    inputSchema: queryInputSchema,
    outputSchema: knowledgeMapOutputSchema,
    allowedRoles: ['user', 'admin'],
    impact: 'read_only',
    idempotency: 'not_applicable',
    timeoutMs: 15_000,
    execute: async ({ query }, context) => {
      if (!dependencies.knowledgeMaps) {
        throw new WorkflowToolError(
          'plan_defect',
          'knowledge_map_unavailable',
          'The knowledge map is not configured.',
        );
      }
      const map = await dependencies.knowledgeMaps
        .getPublished(context.accessScopes)
        .catch((error: unknown) => {
          if (error instanceof KnowledgeMapNotFoundError) {
            throw new WorkflowToolError(
              'plan_defect',
              'knowledge_map_unavailable',
              ASSISTANT_FAILURE_RESPONSE,
            );
          }
          throw error;
        });
      const nodes = await dependencies.knowledgeMaps.search(
        map.versionId,
        query,
        context.accessScopes,
      );
      if (!nodes.length) {
        throw new WorkflowToolError(
          'context_gap',
          'knowledge_map_no_match',
          'No authorized knowledge-map node matched the request.',
        );
      }
      return {
        summary: nodes
          .slice(0, 5)
          .map((node) => `${node.title}: ${node.summary}`)
          .join('\n'),
        evidenceRefs: nodes.flatMap((node) => node.sources.map((source) => source.id)),
        nodeIds: nodes.map((node) => node.id),
      };
    },
    verify: async (output) => ({
      valid: output.nodeIds.length > 0,
      safeMessage: 'The map search returned no authorized nodes.',
    }),
  };

  return new WorkflowToolRegistry([groundedAnswer, knowledgeMapSearch]);
}

export async function retrieveWorkflowEvidence(
  rag: RagRetriever,
  query: string,
  context: Pick<AuthorizedToolContext, 'accessScopes' | 'webSearchEnabled'>,
): Promise<RetrievalContext> {
  try {
    const retrieval = await rag.retrieve(query, {
      webSearchEnabled: context.webSearchEnabled,
      allowedAccessScopes: context.accessScopes,
    });
    const failure = retrievalTraceFailure(retrieval);
    if (failure && !retrieval.sources.length) throw assistantUnavailableError(failure);
    return retrieval;
  } catch (error) {
    throw workflowAiError(error, {
      errorName: 'AiRetrievalError',
      stage: 'retrieval',
      retryable: true,
      sanitizedMessage: 'Authorized onboarding retrieval failed.',
    });
  }
}

export function policyError(error: unknown): WorkflowToolError | undefined {
  if (
    error instanceof WorkflowToolError &&
    error.failureClass === 'transient' &&
    error.aiFailure?.retryable === false
  ) {
    return assistantUnavailableError(error.aiFailure);
  }
  if (error instanceof WorkflowToolError) return error;
  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
  if (status === 401 || status === 403) {
    return new WorkflowToolError('authorization', 'access_denied', ASSISTANT_FAILURE_RESPONSE);
  }
  if (
    (typeof status === 'number' &&
      status >= 400 &&
      status < 500 &&
      status !== 408 &&
      status !== 429) ||
    error instanceof z.ZodError ||
    (error instanceof AppError && error.code !== 'RATE_LIMITED')
  ) {
    return new WorkflowToolError('permanent', 'request_rejected', ASSISTANT_FAILURE_RESPONSE);
  }
  return undefined;
}

function workflowAiError(error: unknown, fallback: AiFailure): WorkflowToolError {
  return (
    policyError(error) ??
    assistantUnavailableError(normalizeAiPipelineError(error, fallback).failure)
  );
}

function assistantUnavailableError(failure: AiFailure): WorkflowToolError {
  if (failure.retryable !== true || failure.stage === 'provider_configuration') {
    return new WorkflowToolError(
      'permanent',
      'assistant_request_rejected',
      ASSISTANT_FAILURE_RESPONSE,
      failure,
    );
  }
  return new WorkflowToolError(
    'transient',
    'assistant_temporarily_unavailable',
    ASSISTANT_FAILURE_RESPONSE,
    failure,
  );
}

function retrievalTraceFailure(retrieval: RetrievalContext): AiFailure | undefined {
  const failedSteps = retrieval.agent?.steps.filter((step) => step.status === 'failed') ?? [];
  if (failedSteps.length === 0) return undefined;
  return {
    errorName: 'AiRetrievalError',
    stage: 'retrieval',
    retryable: true,
    sanitizedMessage: `${failedSteps.length} authorized retrieval step(s) failed.`,
  };
}

export async function recordAiFailureSafely(
  logs: LogService,
  failure: AiFailure,
  context: Pick<AuthorizedToolContext, 'actorId' | 'requestId' | 'sessionId'>,
): Promise<void> {
  try {
    await logs.recordAiFailure({
      ...failure,
      operation: 'chat',
      userId: context.actorId,
      requestId: context.requestId,
      sessionId: context.sessionId,
    });
  } catch {
    console.error(
      JSON.stringify({
        event: 'ai.failure_log.write_failed',
        errorName: failure.errorName,
        operation: 'chat',
      }),
    );
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, toolId: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new WorkflowToolError(
            'transient',
            'assistant_temporarily_unavailable',
            ASSISTANT_FAILURE_RESPONSE,
            toolId === 'grounded-answer'
              ? {
                  errorName: 'AiWorkflowTimeoutError',
                  stage: 'provider_timeout',
                  retryable: true,
                  sanitizedMessage: 'The assistant workflow step timed out.',
                }
              : undefined,
          ),
        ),
      timeoutMs,
    );
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function toolOutputSummary(output: unknown): string {
  if (
    output &&
    typeof output === 'object' &&
    'summary' in output &&
    typeof output.summary === 'string'
  ) {
    return output.summary.slice(0, 4_000);
  }
  return 'Tool completed successfully.';
}

function evidenceRefs(output: unknown): string[] {
  if (
    output &&
    typeof output === 'object' &&
    'evidenceRefs' in output &&
    Array.isArray(output.evidenceRefs)
  ) {
    return output.evidenceRefs.filter((value): value is string => typeof value === 'string');
  }
  return [];
}
