import type { AnswerProvider } from '../../core/ports/answerProvider';
import { ASSISTANT_FAILURE_RESPONSE } from '../../../lib/assistantResponsePolicy';
import { normalizeAiPipelineError, type AiFailure } from '../../core/errors/aiFailure';
import type { LogService } from '../../logService';
import type { KnowledgeMapService } from '../knowledge-maps/knowledgeMap.application.service';
import type { RagRetriever, RetrievalContext } from '../rag/rag.service';
import { materializeProviderAnswer, selectAnswerSources } from '../assistant/assistantResponse';
import { z } from 'zod';

export type WorkflowFailureClass =
  | 'transient'
  | 'plan_defect'
  | 'verification'
  | 'context_gap'
  | 'authorization'
  | 'unexpected';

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

    const parsedInput = definition.inputSchema.parse(input);
    const output = await withTimeout(
      definition.execute(parsedInput, context),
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
  rag: RagRetriever;
  answers: AnswerProvider;
  logs: LogService;
  knowledgeMaps?: KnowledgeMapService;
}

const queryInputSchema = z
  .object({
    query: z.string().trim().min(1).max(8_000),
    correctionReason: z.string().max(2_000).optional(),
  })
  .strict();

const groundedAnswerOutputSchema = z.object({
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
      let retrieval;
      try {
        retrieval = await dependencies.rag.retrieve(query, {
          webSearchEnabled: context.webSearchEnabled,
          allowedAccessScopes: context.accessScopes,
        });
      } catch (error) {
        const failure = normalizeAiPipelineError(error, {
          errorName: 'AiRetrievalError',
          stage: 'retrieval',
          retryable: true,
          sanitizedMessage: 'Authorized onboarding retrieval failed.',
        }).failure;
        throw assistantUnavailableError(failure);
      }

      const partialRetrievalFailure = retrievalTraceFailure(retrieval);
      if (partialRetrievalFailure) {
        if (!retrieval.sources.length) throw assistantUnavailableError(partialRetrievalFailure);
        if (context.attempt === 0) {
          await recordAiFailureSafely(dependencies.logs, partialRetrievalFailure, context);
        }
      }

      try {
        const providerAnswer = await dependencies.answers.answer({
          prompt: query,
          sources: retrieval.sources,
        });
        const answer = materializeProviderAnswer(providerAnswer, query, retrieval.sources);
        if (answer.kind === 'unsupported') {
          return { summary: answer.content, evidenceRefs: [] };
        }
        return {
          summary: answer.content,
          evidenceRefs: selectAnswerSources(retrieval.sources, answer.citationSegments).map(
            (source) => source.id,
          ),
        };
      } catch (error) {
        const failure = normalizeAiPipelineError(error, {
          errorName: 'AiProviderRequestError',
          stage: 'provider_request',
          retryable: true,
          sanitizedMessage: 'The assistant provider request failed.',
        }).failure;
        throw assistantUnavailableError(failure);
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
      const map = await dependencies.knowledgeMaps.getPublished(context.accessScopes);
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

function assistantUnavailableError(failure: AiFailure): WorkflowToolError {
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

async function recordAiFailureSafely(
  logs: LogService,
  failure: AiFailure,
  context: AuthorizedToolContext,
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
