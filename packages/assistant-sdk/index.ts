import type { ChatMessage, ChatRequest, ChatResponse, OnboardingSession } from '@onboarding/shared';
import { sessionPath } from '../shared/src/sessionPath';
import { isAnswer, type AssistantRequestOptions } from './ask';
import { decodeRecords } from './sse';

export {
  askAssistant,
  AskError,
  type AssistantQuestion,
  type AssistantRequestOptions,
} from './ask';
export { decodeEventStream, type ServerSentEvent } from './sse';
export {
  assistantComponentPatterns,
  createAssistantComponentLedger,
  matchAssistantComponents,
  type AssistantComponentInput,
  type AssistantComponentPattern,
  type AssistantComponentTag,
} from './components';
export type { AskResponse, ChatRequest, ChatResponse, OnboardingSession } from '@onboarding/shared';

export interface ChatOptions extends AssistantRequestOptions {
  /** Last server snapshot, before the optimistic user message. Omit to disable recovery. */
  previousSession?: OnboardingSession;
  onRecovering?: () => void;
  /** Replace previously displayed history even when the new turn cannot be confirmed. */
  onHistoryRedacted?: (session: OnboardingSession) => void;
}

export class ChatHttpError extends Error {
  constructor(readonly response: Response) {
    super(`Chat request failed with status ${response.status}`);
    this.name = 'ChatHttpError';
  }
}

export class ChatStreamError extends Error {
  readonly sessionUnavailable: boolean;

  constructor(data: string) {
    super('The server could not finish the chat.');
    this.name = 'ChatStreamError';
    try {
      this.sessionUnavailable = JSON.parse(data)?.code === 'SESSION_NOT_FOUND';
    } catch {
      // A malformed error frame is still terminal. Never retry or echo the payload.
      this.sessionUnavailable = false;
    }
  }
}

const messageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class InvalidChatResponse extends Error {
  constructor() {
    super('Invalid chat response.');
  }
}

/** Send once. An interrupted request can check the original session up to four times. */
export async function sendAssistantChat(
  request: ChatRequest,
  {
    fetch = globalThis.fetch,
    signal,
    previousSession,
    onRecovering,
    onHistoryRedacted,
  }: ChatOptions = {},
): Promise<ChatResponse> {
  signal?.throwIfAborted();
  const { sessionId, message, webSearchEnabled, referencedNodeId } = request;
  if (previousSession && previousSession.id !== sessionId) {
    throw new TypeError('The previous conversation does not match the request.');
  }
  const path = sessionPath(sessionId);
  const init: RequestInit = { credentials: 'same-origin', redirect: 'error', signal };
  let expectedId: string | undefined;
  let delivery: { value: unknown; frameId?: string } | undefined;
  let interrupted = false;
  try {
    const response = await fetch(`${path}/chat`, {
      ...init,
      method: 'POST',
      headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, webSearchEnabled, referencedNodeId }),
    });
    if (!response.ok) throw new ChatHttpError(response);
    const header = response.headers.get('x-assistant-message-id');
    if (header !== null) {
      if (
        !messageIdPattern.test(header) ||
        previousSession?.chatHistory.some(({ id }) => id === header)
      ) {
        void response.body?.cancel().catch(() => undefined);
        throw new InvalidChatResponse();
      }
      expectedId = header;
    }
    delivery = await readReply(response, signal, expectedId !== undefined);
    signal?.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    // Bad JSON in a complete, identified frame is a protocol failure, not a lost frame.
    if (expectedId !== undefined && error instanceof SyntaxError) throw new InvalidChatResponse();
    if (
      error instanceof ChatHttpError ||
      error instanceof ChatStreamError ||
      error instanceof InvalidChatResponse ||
      (error instanceof Error && error.name === 'AbortError') ||
      !previousSession
    ) {
      throw error;
    }
    interrupted = true;
  }

  const candidate = delivery?.value;
  if (
    (delivery && expectedId !== undefined) ||
    (candidate && typeof candidate === 'object' && 'message' in candidate)
  ) {
    if (
      !isReply(candidate, sessionId) ||
      (expectedId !== undefined &&
        (candidate.message.id !== expectedId ||
          (delivery?.frameId !== undefined && delivery.frameId !== expectedId)))
    ) {
      if (candidate && typeof candidate === 'object' && 'session' in candidate)
        syncRedactions(candidate.session, previousSession, onHistoryRedacted);
      throw new InvalidChatResponse();
    }
    if (candidate.session) {
      if (previousSession && candidate.session.createdAt !== previousSession.createdAt) {
        throw new Error('The saved session does not match this request.');
      }
      if (matchesTurn(candidate.session, previousSession, request)) return candidate;
      // Only an unchanged snapshot can mean the turn hasn't appeared yet.
      if (!sameJson(candidate.session.chatHistory, previousSession?.chatHistory)) {
        syncRedactions(candidate.session, previousSession, onHistoryRedacted);
        throw new Error('The saved turn does not match this request.');
      }
    }
    expectedId ??= candidate.message.id;
  }
  if (!previousSession) throw new Error('The chat ended without a confirmed reply.');

  onRecovering?.();
  // A disconnect can precede the commit. A complete frame gets just one verification read.
  let baseline = previousSession;
  for (const delay of interrupted ? [0, 250, 750, 1500] : [0]) {
    if (delay) await waitForCommit(delay, signal);
    signal?.throwIfAborted();
    const response = await fetch(path, { ...init, method: 'GET', cache: 'no-store' });
    signal?.throwIfAborted();
    if (!response.ok) throw new ChatHttpError(response);
    const session: unknown = await response.json();
    signal?.throwIfAborted();
    if (isSession(session, sessionId) && session.createdAt === previousSession.createdAt) {
      // A redaction must stop polling even if the revision did not advance.
      if (sameJson(session.chatHistory, baseline.chatHistory)) {
        if (session.revision === baseline.revision) continue;
        // Some session lists omit the revision present in the detail response.
        // Pin it only on the initial unchanged read, never after another edit.
        if (
          delay === 0 &&
          baseline.revision === undefined &&
          session.updatedAt === baseline.updatedAt
        ) {
          baseline = session;
          continue;
        }
      }
      // Only one new turn may be confirmed, even when its ID is known.
      if (
        session.chatHistory.length === previousSession.chatHistory.length + 2 &&
        (baseline.revision === undefined || session.revision !== undefined) &&
        (expectedId === undefined || session.chatHistory.at(-1)?.id === expectedId) &&
        matchesTurn(session, baseline, request)
      ) {
        const reply = session.chatHistory.at(-1)!;
        return {
          session,
          message: reply,
          sources: reply.sources ?? [],
          focusStepIds: reply.focusStepIds,
          guideNodeIds: reply.guideNodeIds,
          usage: reply.usage,
        };
      }
    }
    syncRedactions(session, baseline, onHistoryRedacted);
    break;
  }
  throw new Error('No confirmed reply in the saved chat.');
}

function waitForCommit(delay: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, delay);
    function cancel() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

function matchesTurn(
  session: OnboardingSession,
  previous: OnboardingSession | undefined,
  request: ChatRequest,
) {
  const history = session.chatHistory;
  if (previous) {
    const before = previous.chatHistory;
    if (previous.id !== session.id || history.length < before.length + 2) return false;
    if (
      previous.revision !== undefined &&
      session.revision !== undefined &&
      session.revision <= previous.revision
    ) {
      return false;
    }
    if (!matchesHistory(history, before)) return false;
  }
  const user = history.at(-2);
  return (
    user?.role === 'user' &&
    user.content === request.message &&
    user.roadmapReferences?.[0]?.nodeId === request.referencedNodeId &&
    history.at(-1)?.role === 'assistant'
  );
}

function matchesHistory(history: ChatMessage[], before: ChatMessage[]) {
  return before.every((prior, i) => {
    const current = history[i];
    return (
      current &&
      sameMessageIdentity(current, prior) &&
      (current.content === prior.content || isRedaction(current))
    );
  });
}

function sameMessageIdentity(current: ChatMessage, prior: ChatMessage) {
  return (
    current.id === prior.id && current.role === prior.role && current.createdAt === prior.createdAt
  );
}

function lostRoadmapLinks(current: ChatMessage, prior: ChatMessage) {
  return (['roadmapReferences', 'guideNodeIds', 'focusStepIds'] as const).some(
    (key) => (current[key]?.length ?? 0) < (prior[key]?.length ?? 0),
  );
}

// Permissions can change without a session revision. Never expose an unconfirmed tail.
function syncRedactions(
  value: unknown,
  previous: OnboardingSession | undefined,
  notify: ChatOptions['onHistoryRedacted'],
) {
  if (
    !previous ||
    !notify ||
    !value ||
    typeof value !== 'object' ||
    !('chatHistory' in value) ||
    !Array.isArray(value.chatHistory)
  )
    return;
  const chatHistory = value.chatHistory.slice(0, previous.chatHistory.length);
  const snapshot = { ...value, chatHistory };
  if (
    !isSession(snapshot, previous.id) ||
    snapshot.createdAt !== previous.createdAt ||
    (previous.revision !== undefined && (snapshot.revision ?? -1) < previous.revision) ||
    chatHistory.length !== previous.chatHistory.length
  )
    return;
  let changed = false;
  for (const [i, prior] of previous.chatHistory.entries()) {
    const current = snapshot.chatHistory[i]!;
    if (!sameMessageIdentity(current, prior)) return;
    // Never restore an unavailable answer through a failed turn. Other answers may
    // have lost access in the same read, independently of this one.
    if (isRedaction(prior)) snapshot.chatHistory[i] = prior;
    else if (isRedaction(current)) changed = true;
    else if (current.content !== prior.content) return;
    else if (lostRoadmapLinks(current, prior)) changed = true;
  }
  if (changed) notify(snapshot);
}

async function readReply(
  response: Response,
  signal: AbortSignal | undefined,
  requireFrameId: boolean,
) {
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (type !== 'text/event-stream') {
    return { value: await response.json() };
  } else if (response.body) {
    for await (const record of decodeRecords(response.body, signal, requireFrameId)) {
      if (record.event === 'error') throw new ChatStreamError(record.data);
      if (record.event === 'message') return { value: JSON.parse(record.data), frameId: record.id };
    }
  }
  throw new Error('The chat ended without a complete reply.');
}

function isRedaction(message: ChatMessage) {
  return (
    message.role === 'assistant' &&
    message.sourceLinkStatus === 'unavailable' &&
    message.content === 'This earlier answer is unavailable.' &&
    Array.isArray(message.sources) &&
    message.sources.length === 0 &&
    message.citationSegments === undefined &&
    Object.keys(message).every((key) =>
      ['id', 'role', 'createdAt', 'content', 'sources', 'sourceLinkStatus'].includes(key),
    )
  );
}

// During delivery the server can revoke a just-saved answer. Only its fixed,
// evidence-free failure message is valid here. Historical redactions stay stricter.
function isDeliveryFailure(message: ChatMessage) {
  if (
    message.usage &&
    Object.keys(message.usage).some(
      (key) => !['model', 'inputTokens', 'outputTokens', 'totalTokens'].includes(key),
    )
  )
    return false;
  return sameJson(message, {
    id: message.id,
    role: 'assistant',
    createdAt: message.createdAt,
    content: "Sorry, I couldn't answer that right now. Please try again.",
    sources: [],
    citationSegments: [],
    guideNodeIds: [],
    sourceLinkStatus: 'unavailable',
    ...(message.usage && { usage: message.usage }),
  });
}

function isMessage(value: unknown, delivery = false): value is ChatMessage {
  const message = value as Partial<ChatMessage> | null;
  return (
    typeof message?.id === 'string' &&
    message.id.trim().length > 0 &&
    (message.role === 'assistant' || message.role === 'user' || message.role === 'system') &&
    typeof message.content === 'string' &&
    message.content.trim().length > 0 &&
    typeof message.createdAt === 'string' &&
    (message.sourceLinkStatus === undefined ||
      isRedaction(message as ChatMessage) ||
      (delivery && isDeliveryFailure(message as ChatMessage))) &&
    isAnswer({
      answer: message.content,
      sources: message.sources === undefined ? [] : message.sources,
      citationSegments: message.citationSegments,
      usage: message.usage,
    })
  );
}

function isSession(
  value: unknown,
  sessionId: string,
  delivery = false,
): value is OnboardingSession {
  const session = value as Partial<OnboardingSession> | null;
  const history = session?.chatHistory;
  return (
    session?.id === sessionId &&
    typeof session.title === 'string' &&
    typeof session.createdAt === 'string' &&
    typeof session.updatedAt === 'string' &&
    typeof session.settings?.webSearchEnabled === 'boolean' &&
    Array.isArray(session.guide?.rootNodeIds) &&
    (session.revision === undefined || Number.isSafeInteger(session.revision)) &&
    Array.isArray(history) &&
    history.every((item, i) => isMessage(item, delivery && i === history.length - 1)) &&
    new Set(history.map(({ id }) => id)).size === history.length
  );
}

function isReply(value: unknown, sessionId: string): value is ChatResponse {
  const reply = value as Partial<ChatResponse> | null;
  if (
    !isMessage(reply?.message, true) ||
    reply.message.role !== 'assistant' ||
    !sameJson(reply.sources, reply.message.sources ?? []) ||
    (reply.usage !== undefined && !sameJson(reply.usage, reply.message.usage)) ||
    (reply.focusStepIds !== undefined &&
      !sameJson(reply.focusStepIds, reply.message.focusStepIds)) ||
    (reply.guideNodeIds !== undefined && !sameJson(reply.guideNodeIds, reply.message.guideNodeIds))
  ) {
    return false;
  }
  if (reply.session === undefined) return true;
  if (!isSession(reply.session, sessionId, true)) return false;
  const last = reply.session.chatHistory.at(-1);
  return last?.role === 'assistant' && sameJson(last, reply.message);
}

// Compare the repeated message and sources without depending on object key order.
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (
    !left ||
    !right ||
    typeof left !== 'object' ||
    typeof right !== 'object' ||
    Array.isArray(left) !== Array.isArray(right)
  )
    return false;
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(
      ([key, value]) =>
        Object.hasOwn(right, key) && sameJson(value, (right as Record<string, unknown>)[key]),
    )
  );
}
