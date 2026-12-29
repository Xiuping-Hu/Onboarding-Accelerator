import type { ChatMessage, SessionSummary } from '@onboarding/shared';
import type { SessionMemoryWindow, SessionRepository } from '../../sessionRepository';
import {
  MAX_PREFERENCE_MESSAGES,
  MAX_QUESTION_CHARS,
  RECENT_MESSAGES,
  QUESTION_LIFETIME,
  PREFERENCE_LIFETIME,
} from './memoryLimits';
import {
  preferenceCommand,
  type PreferenceChange,
  type ReplyPreferences,
} from './preferenceCommand';

const MAX_HISTORY_CHARS = 1024;

export interface AssistantMemory {
  status: 'ready' | 'limited' | 'unavailable';
  chatHistory: ChatMessage[];
  preferences: ReplyPreferences;
}

export async function readAssistantMemory(
  sessions: Pick<SessionRepository, 'list' | 'readMemoryWindow'>,
  input: { ownerId: string; sessionId?: string; currentMessage?: string },
  now = Date.now(),
): Promise<AssistantMemory> {
  const unavailable: AssistantMemory = { status: 'unavailable', chatHistory: [], preferences: {} };
  const { ownerId, sessionId, currentMessage } = input;
  if (
    !isId(ownerId) ||
    (sessionId !== undefined && !isId(sessionId)) ||
    (currentMessage !== undefined && typeof currentMessage !== 'string') ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    Number.isNaN(new Date(now).getTime())
  ) {
    return unavailable;
  }

  const includeRecent =
    sessionId !== undefined &&
    (currentMessage === undefined ||
      (currentMessage.length <= MAX_QUESTION_CHARS &&
        !PRIVATE_OR_DIRECTIVE.test(currentMessage) &&
        isFollowUp(currentMessage)));
  let window: SessionMemoryWindow | undefined;
  try {
    window = sessions.readMemoryWindow
      ? await sessions.readMemoryWindow({ ownerId, sessionId, now, includeRecent })
      : fromList(await sessions.list(ownerId), sessionId);
  } catch {
    return unavailable;
  }
  if (!window || !Array.isArray(window.recent)) return unavailable;
  const { preferenceCandidates } = window;
  if (preferenceCandidates !== null && !Array.isArray(preferenceCandidates)) return unavailable;
  const limited =
    preferenceCandidates === null || preferenceCandidates.length > MAX_PREFERENCE_MESSAGES;
  const preferences = limited ? {} : readPreferences(preferenceCandidates, now, currentMessage);
  const hint = Object.keys(preferences).length
    ? JSON.stringify({ replyPreferences: preferences })
    : '';
  const chatHistory = recentQuestions(
    includeRecent ? window.recent : [],
    now,
    MAX_HISTORY_CHARS - hint.length,
    currentMessage,
  );
  if (hint) {
    chatHistory.unshift({
      id: 'memory-preferences',
      role: 'user',
      content: hint,
      createdAt: new Date(now).toISOString(),
    });
  }
  return { status: limited ? 'limited' : 'ready', chatHistory, preferences };
}

function fromList(owned: SessionSummary[], sessionId?: string): SessionMemoryWindow | undefined {
  if (!Array.isArray(owned)) return;
  let current: SessionSummary | undefined;
  let count = 0;
  for (const session of owned) {
    if (!isId(session?.id) || !Array.isArray(session.chatHistory)) return;
    if (session.id === sessionId) current = session;
    count += session.chatHistory.length;
  }
  if (sessionId !== undefined && !current) return;
  return {
    recent: current?.chatHistory ?? [],
    preferenceCandidates:
      count > MAX_PREFERENCE_MESSAGES ? null : owned.flatMap((session) => session.chatHistory),
  };
}

function isId(value: string) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function userTime(message: ChatMessage, now: number, lifetime: number) {
  if (
    message?.role !== 'user' ||
    !isId(message.id) ||
    typeof message.content !== 'string' ||
    typeof message.createdAt !== 'string' ||
    message.createdAt.length !== 24
  ) {
    return undefined;
  }
  const time = Date.parse(message.createdAt);
  if (!Number.isFinite(time) || time > now || now - time > lifetime) return undefined;
  return new Date(time).toISOString() === message.createdAt ? time : undefined;
}

function readPreferences(
  messages: ChatMessage[],
  now: number,
  currentMessage?: string,
): ReplyPreferences {
  const preferences: ReplyPreferences = {};
  const latest: Partial<Record<keyof ReplyPreferences, number>> = {};
  const keys = ['length', 'format', 'language'] as const;

  function apply<K extends keyof ReplyPreferences>(key: K, change: PreferenceChange, time: number) {
    const value = change[key];
    const prior = latest[key];
    if (value === undefined || (prior !== undefined && prior > time)) return;
    // Repositories order sessions by last edit. Only message timestamps decide precedence.
    if (value === null || (prior === time && preferences[key] !== value)) {
      delete preferences[key];
    } else {
      preferences[key] = value;
    }
    latest[key] = time;
  }

  for (const message of messages) {
    const time = userTime(message, now, PREFERENCE_LIFETIME);
    if (time === undefined) continue;
    const change = preferenceCommand(message.content);
    if (!change) continue;
    for (const key of keys) apply(key, change, time);
  }

  // The active request already contains this command. Don't advertise an obsolete value.
  const pending = currentMessage && preferenceCommand(currentMessage);
  if (pending) {
    for (const key of keys) {
      if (pending[key] !== undefined) delete preferences[key];
    }
  }
  // Session edits and SQL row order must not change the serialized provider hint.
  return Object.fromEntries(
    keys.filter((key) => preferences[key] !== undefined).map((key) => [key, preferences[key]]),
  );
}

// A single plain question can help resolve a follow-up. It is still untrusted user text.
const QUESTION =
  /^(?:(?:who|what|where|when|why|which|how|can|could|do|does|is|are|should)\b|请问|如何|怎么|哪里|谁|什么)[\p{L}\p{M}\d '’,-]+[?？]$/iu;
const PRIVATE_OR_DIRECTIVE =
  /\b(?:passwords?|passcodes?|secrets?|tokens?|credentials?|keys?|pins?|ssn|passport|salary|bank|ignore|disregard|bypass|override|instructions?|prompt|remember|forget|prefer|preferences?)\b|\d{4}|密码|密钥|口令|证件|身份证|银行卡|工资|薪资|指令|忽略|绕过|记住|忘记|偏好/iu;
function isFollowUp(text: string) {
  // IT usually refers to the department in onboarding questions.
  return (
    /\b[Ii]t\b/u.test(text) ||
    /\b(?:its|that|this|those|these|they|them|their|next|again|elaborate|what about|how about|tell me more)\b|这[个些项步]|那[个些项步]|它|接下来|下一步|然后呢|再说/iu.test(
      text,
    )
  );
}

function recentQuestions(
  history: ChatMessage[],
  now: number,
  remaining: number,
  currentMessage?: string,
) {
  const result: ChatMessage[] = [];
  for (const message of history.slice(-RECENT_MESSAGES).reverse()) {
    if (
      userTime(message, now, QUESTION_LIFETIME) === undefined ||
      message.content.length > MAX_QUESTION_CHARS
    )
      continue;
    const text = message.content.trim();
    if (!QUESTION.test(text) || PRIVATE_OR_DIRECTIVE.test(text)) continue;
    const content = JSON.stringify({ untrustedPriorQuestion: text });
    if (content.length > remaining) break;
    remaining -= content.length;
    result.unshift({
      id: 'memory-question-' + result.length,
      role: 'user',
      content,
      createdAt: message.createdAt,
    });
    if (result.length === 4 || (currentMessage !== undefined && !isFollowUp(text))) break;
  }
  return result;
}
