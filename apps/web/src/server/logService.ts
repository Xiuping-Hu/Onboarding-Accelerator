import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type {
  AiUsageOperation,
  AiUsageModelSummary,
  AiUsageStats,
  LogEventRecord,
  LogEventsResponse,
  LogSummaryResponse,
} from '@onboarding/shared';
import type { AiFailure } from './core/errors/aiFailure';
import type { RetrievalMetric } from './modules/rag/rag.service';
import type { AnswerCacheMetric } from './modules/assistant/answerCache';

export interface RequestLogInput {
  requestId?: string;
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
  userId?: string;
}

export interface AiUsageLogInput {
  operation: 'ask' | 'chat';
  usage: AiUsageStats;
  userId?: string;
  sessionId?: string;
}

export interface ErrorLogInput {
  requestId?: string;
  method?: string;
  path?: string;
  message: string;
  userId?: string;
}

export interface AiFailureLogInput extends AiFailure {
  userId: string;
  operation: AiUsageOperation;
  requestId?: string;
  sessionId?: string;
}

export interface AiFailureRecord extends AiFailureLogInput {
  id: string;
  occurredAt: string;
}

export interface LogService {
  recordRequest(input: RequestLogInput): Promise<void>;
  recordAiUsage(input: AiUsageLogInput): Promise<void>;
  recordError(input: ErrorLogInput): Promise<void>;
  recordAiFailure(input: AiFailureLogInput): Promise<void>;
  recordRetrieval(input: RetrievalMetric): Promise<void>;
  recordAnswerCache(input: AnswerCacheMetric): Promise<void>;
  summarize(): Promise<LogSummaryResponse>;
  listRecent(limit?: number): Promise<LogEventsResponse>;
}

type PublicLogEvent = RequestLogEvent | AiUsageLogEvent | ErrorLogEvent;
type LogEvent =
  | PublicLogEvent
  | AiFailureLogEvent
  | ReturnType<typeof createRetrievalLogEvent>
  | NonNullable<ReturnType<typeof createAnswerCacheEvent>>;

type BaseLogEvent = Pick<LogEventRecord, 'id' | 'timestamp' | 'level'>;

interface RequestLogEvent extends BaseLogEvent, RequestLogInput {
  type: 'request';
  level: 'info';
}

interface AiUsageLogEvent extends BaseLogEvent, AiUsageLogInput {
  type: 'ai_usage';
  level: 'info';
}

interface ErrorLogEvent extends BaseLogEvent, ErrorLogInput {
  type: 'error';
  level: 'error';
}

interface AiFailureLogEvent extends BaseLogEvent, AiFailureRecord {
  type: 'ai_failure';
  level: 'error';
}

export class FileLogService implements LogService {
  private readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = resolve(filePath);
  }

  async recordRequest(input: RequestLogInput): Promise<void> {
    await this.append({
      ...createBaseEvent('info'),
      type: 'request',
      ...input,
    });
  }

  async recordAiUsage(input: AiUsageLogInput): Promise<void> {
    await this.append({
      ...createBaseEvent('info'),
      type: 'ai_usage',
      ...input,
    });
  }

  async recordError(input: ErrorLogInput): Promise<void> {
    await this.append({
      ...createBaseEvent('error'),
      type: 'error',
      ...input,
    });
  }

  async recordAiFailure(input: AiFailureLogInput): Promise<void> {
    // TODO(admin): Replace the server-only AI failure sink with the protected admin repository
    // and admin issue view when the admin backend is implemented.
    await this.append(createAiFailureLogEvent(input));
  }

  async recordRetrieval(input: RetrievalMetric): Promise<void> {
    await this.append(createRetrievalLogEvent(input));
  }

  async recordAnswerCache(input: AnswerCacheMetric): Promise<void> {
    const event = createAnswerCacheEvent(input);
    if (event) await this.append(event);
  }

  async summarize(): Promise<LogSummaryResponse> {
    const summary = createEmptySummary();
    const events = await this.readEvents();

    for (const event of events) {
      summary.eventsTotal += 1;
      summary.lastEventAt =
        !summary.lastEventAt || event.timestamp > summary.lastEventAt
          ? event.timestamp
          : summary.lastEventAt;

      if (event.type === 'request') {
        summary.requestsTotal += 1;
      }

      if (event.type === 'error' || event.type === 'ai_failure') {
        summary.errorsTotal += 1;
      }

      if (event.type === 'ai_usage') {
        addUsage(summary.aiUsage, event.usage);
      }
    }

    return summary;
  }

  async listRecent(limit = 25): Promise<LogEventsResponse> {
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100);
    const events = (await this.readEvents()).filter(isPublicLogEvent);

    return {
      events: events.slice(-safeLimit).reverse().map(toPublicLogEvent),
    };
  }

  private async append(event: LogEvent): Promise<void> {
    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.filePath), { recursive: true });
        await appendFile(this.filePath, `${JSON.stringify(event)}\n`, 'utf8');
      });

    await this.writeQueue;
  }

  private async readEvents(): Promise<LogEvent[]> {
    let content: string;

    try {
      content = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isNotFoundError(error)) {
        return [];
      }
      throw error;
    }

    return content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as LogEvent];
        } catch {
          return [];
        }
      });
  }
}

export class NoopLogService implements LogService {
  async recordRequest(_input: RequestLogInput): Promise<void> {}

  async recordAiUsage(_input: AiUsageLogInput): Promise<void> {}

  async recordError(_input: ErrorLogInput): Promise<void> {}

  async recordAiFailure(_input: AiFailureLogInput): Promise<void> {}

  async recordRetrieval(_input: RetrievalMetric): Promise<void> {}

  async recordAnswerCache(_input: AnswerCacheMetric): Promise<void> {}

  async summarize(): Promise<LogSummaryResponse> {
    return createEmptySummary();
  }

  async listRecent(): Promise<LogEventsResponse> {
    return { events: [] };
  }
}

export class ConsoleLogService implements LogService {
  async recordRequest(input: RequestLogInput): Promise<void> {
    console.info(JSON.stringify({ ...createBaseEvent('info'), type: 'request', ...input }));
  }

  async recordAiUsage(input: AiUsageLogInput): Promise<void> {
    console.info(JSON.stringify({ ...createBaseEvent('info'), type: 'ai_usage', ...input }));
  }

  async recordError(input: ErrorLogInput): Promise<void> {
    console.error(JSON.stringify({ ...createBaseEvent('error'), type: 'error', ...input }));
  }

  async recordAiFailure(input: AiFailureLogInput): Promise<void> {
    console.error(JSON.stringify(createAiFailureLogEvent(input)));
  }

  async recordRetrieval(input: RetrievalMetric): Promise<void> {
    console.info(JSON.stringify(createRetrievalLogEvent(input)));
  }

  async recordAnswerCache(input: AnswerCacheMetric): Promise<void> {
    const event = createAnswerCacheEvent(input);
    if (event) console.info(JSON.stringify(event));
  }

  async summarize(): Promise<LogSummaryResponse> {
    return createEmptySummary();
  }

  async listRecent(): Promise<LogEventsResponse> {
    return { events: [] };
  }
}

function createBaseEvent<TLevel extends BaseLogEvent['level']>(
  level: TLevel,
): BaseLogEvent & { level: TLevel } {
  return {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    level,
  };
}

// Project only operational measurements. Query, scope, source and user details stay private.
function createAnswerCacheEvent(input: AnswerCacheMetric) {
  const { operation, cacheStatus, status, durationMs, retrieval } = input;
  const decisions = ['hit', 'miss', 'coalesced', 'bypass'];
  if (!['ask', 'chat'].includes(operation) || !decisions.includes(cacheStatus)) return;
  if (status !== undefined || retrieval !== undefined) {
    if (
      (status !== 'completed' && status !== 'failed') ||
      durationMs === undefined ||
      !Number.isSafeInteger(durationMs) ||
      durationMs < 0
    )
      return;
    if (
      retrieval !== undefined &&
      (!retrieval ||
        !Number.isSafeInteger(retrieval.durationMs) ||
        retrieval.durationMs < 0 ||
        ![...decisions, 'failed', 'mixed', 'none', 'unknown'].includes(retrieval.vectorCacheStatus))
    )
      return;
  }
  return {
    ...createBaseEvent('info'),
    type: 'answer_cache' as const,
    operation,
    cacheStatus,
    status,
    durationMs: status === undefined ? undefined : durationMs,
    retrieval: retrieval && {
      durationMs: retrieval.durationMs,
      vectorCacheStatus: retrieval.vectorCacheStatus,
    },
  };
}

function createRetrievalLogEvent(input: RetrievalMetric) {
  return {
    ...createBaseEvent('info'),
    type: 'retrieval' as const,
    tool: input.tool,
    status: input.status,
    cacheStatus: input.cacheStatus,
    cacheHit: input.cacheHit,
    sourceCount: input.sourceCount,
    similarityScores: input.similarityScores.filter(Number.isFinite),
    durationMs: input.durationMs,
  };
}

function createAiFailureLogEvent(input: AiFailureLogInput): AiFailureLogEvent {
  const base = createBaseEvent('error');

  return {
    ...base,
    type: 'ai_failure',
    occurredAt: base.timestamp,
    errorName: input.errorName,
    userId: input.userId,
    operation: input.operation,
    stage: input.stage,
    requestId: input.requestId,
    sessionId: input.sessionId,
    provider: input.provider,
    model: input.model,
    retryable: input.retryable,
    sanitizedMessage: input.sanitizedMessage,
  };
}

function createEmptySummary(): LogSummaryResponse {
  return {
    eventsTotal: 0,
    requestsTotal: 0,
    errorsTotal: 0,
    aiUsage: {
      model: 'all',
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      byModel: {},
    },
  };
}

function addUsage(summary: LogSummaryResponse['aiUsage'], usage: AiUsageStats): void {
  summary.requests += 1;
  summary.inputTokens += usage.inputTokens;
  summary.outputTokens += usage.outputTokens;
  summary.totalTokens += usage.totalTokens;

  const modelSummary = (summary.byModel[usage.model] ??= createModelSummary(usage.model));
  modelSummary.requests += 1;
  modelSummary.inputTokens += usage.inputTokens;
  modelSummary.outputTokens += usage.outputTokens;
  modelSummary.totalTokens += usage.totalTokens;
}

function createModelSummary(model: string): AiUsageModelSummary {
  return {
    model,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
}

function toPublicLogEvent(event: PublicLogEvent): LogEventRecord {
  return event;
}

function isPublicLogEvent(event: LogEvent): event is PublicLogEvent {
  return event.type === 'request' || event.type === 'ai_usage' || event.type === 'error';
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
