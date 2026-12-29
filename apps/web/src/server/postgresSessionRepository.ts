import { randomUUID } from 'node:crypto';
import type {
  Prisma,
  OnboardingSession as PrismaOnboardingSession,
} from '@/generated/prisma/client';
import type {
  CreateSessionRequest,
  GuideGraphState,
  OnboardingSession,
  SessionSummary,
  UpdateSessionRequest,
  UserSettings,
} from '@onboarding/shared';
import type { PrismaDatabase } from './infrastructure/prisma/prismaTypes';
import {
  MAX_COMMAND_CHARS,
  MAX_PREFERENCE_MESSAGES,
  MAX_QUESTION_CHARS,
  PREFERENCE_LIFETIME,
  QUESTION_LIFETIME,
  RECENT_MESSAGES,
} from './modules/memory/memoryLimits';
import {
  SessionNotFoundError,
  type SessionMemoryQuery,
  type SessionMemoryWindow,
  type SessionRepository,
  touchSession,
} from './sessionRepository';

interface MemoryRow {
  limited: boolean;
  slot: number | null;
  edges: string | null;
  content: string | null;
  createdAt: string | null;
}

export class PrismaSessionRepository implements SessionRepository {
  constructor(private readonly db: PrismaDatabase) {}

  async readMemoryWindow({
    ownerId,
    sessionId,
    now,
    includeRecent,
  }: SessionMemoryQuery): Promise<SessionMemoryWindow | undefined> {
    const target = sessionId ?? null;
    const through = new Date(now).toISOString();
    const preferenceSince = new Date(now - PREFERENCE_LIFETIME).toISOString();
    const questionSince = new Date(now - QUESTION_LIFETIME).toISOString();
    // One statement gives the count, revocations and local tail the same snapshot.
    // Every nonempty session costs at least one turn, so 4097 such rows already
    // prove overflow. Only expand histories when the entire preference scan fits.
    const rows = await this.db.$queryRaw<MemoryRow[]>`
      WITH active AS MATERIALIZED (
        SELECT chat_history FROM onboarding_sessions
        WHERE owner_id = ${ownerId} AND id::text = ${target}
      ), sizes AS MATERIALIZED (
        SELECT id, jsonb_array_length(chat_history) AS turns
        FROM onboarding_sessions
        WHERE owner_id = ${ownerId} AND chat_history <> '[]'::jsonb
          AND (${target}::text IS NULL OR EXISTS (SELECT 1 FROM active))
        LIMIT ${MAX_PREFERENCE_MESSAGES + 1}
      ), budget AS MATERIALIZED (
        SELECT coalesce(sum(turns), 0) > ${MAX_PREFERENCE_MESSAGES} AS limited
        FROM sizes
        HAVING ${target}::text IS NULL OR EXISTS (SELECT 1 FROM active)
      ), candidates AS (
        SELECT NULL::int AS slot, item AS msg
        FROM budget b JOIN sizes ON NOT b.limited
        JOIN onboarding_sessions s ON s.id = sizes.id AND s.owner_id = ${ownerId}
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN b.limited THEN '[]'::jsonb ELSE s.chat_history END
        ) AS item
        UNION ALL
        SELECT slot, chat_history -> slot FROM active
        CROSS JOIN generate_series(${-RECENT_MESSAGES}::int, -1) AS slot
        WHERE ${includeRecent}
      )
      SELECT b.limited, c.slot, left(c.msg->>'id', 1) || right(c.msg->>'id', 1) AS edges,
        c.msg->>'createdAt' AS "createdAt", c.msg->>'content' AS content
      FROM budget b LEFT JOIN candidates c
        ON c.msg->>'role' = 'user'
        AND jsonb_typeof(c.msg->'id') = 'string'
        AND jsonb_typeof(c.msg->'content') = 'string'
        AND jsonb_typeof(c.msg->'createdAt') = 'string'
        AND length(c.msg->>'createdAt') = 24
        AND (c.msg->>'createdAt') COLLATE "C" BETWEEN
          (CASE WHEN c.slot IS NULL THEN ${preferenceSince} ELSE ${questionSince} END)
          AND ${through}
        AND CASE WHEN c.slot IS NULL THEN
          length(c.msg->>'content') <= ${MAX_COMMAND_CHARS}
          AND (c.msg->>'content') COLLATE "C" ~* '(remember|save|forget|记住|忘记)'
        ELSE length(c.msg->>'content') <= ${MAX_QUESTION_CHARS} END
      ORDER BY c.slot
    `;
    const first = rows[0];
    if (!first) return;
    const window: SessionMemoryWindow = {
      preferenceCandidates: first.limited ? null : [],
      recent: [],
    };
    for (const { slot, edges, content, createdAt } of rows) {
      // A nonempty ID with no edge whitespace is valid. Never copy the ID.
      if (!edges || edges.trim() !== edges || content === null || createdAt === null) continue;
      const messages = slot === null ? window.preferenceCandidates : window.recent;
      messages?.push({ id: 'memory-candidate', role: 'user', content, createdAt });
    }
    return window;
  }

  async list(ownerId: string): Promise<SessionSummary[]> {
    const rows = await this.db.onboardingSession.findMany({
      where: { ownerId },
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map((row) => {
      const session = toPublicSession(row);
      return {
        ...session,
        chatMessageCount: session.chatHistory.length,
        guideNodeCount: Object.keys(session.guide.nodes).length,
      };
    });
  }

  async create(request: CreateSessionRequest, ownerId: string): Promise<OnboardingSession> {
    const now = new Date().toISOString();
    const session: OnboardingSession = {
      id: randomUUID(),
      revision: 0,
      title: request.title?.trim() || 'Untitled onboarding plan',
      createdAt: now,
      updatedAt: now,
      settings: {
        webSearchEnabled: request.settings?.webSearchEnabled ?? false,
      },
      chatHistory: [],
      guide: createEmptyGuide(),
    };

    return toPublicSession(
      await this.db.onboardingSession.create({
        data: {
          id: session.id,
          ownerId,
          title: session.title,
          createdAt: new Date(session.createdAt),
          updatedAt: new Date(session.updatedAt),
          settings: toJson(session.settings),
          chatHistory: toJson(session.chatHistory),
          guide: toJson(session.guide),
        },
      }),
    );
  }

  async get(sessionId: string, ownerId: string): Promise<OnboardingSession> {
    const row = await this.getRow(sessionId, ownerId);
    return toPublicSession(row);
  }

  async update(
    sessionId: string,
    request: UpdateSessionRequest,
    ownerId: string,
  ): Promise<OnboardingSession> {
    const session = await this.get(sessionId, ownerId);

    if (request.title !== undefined) {
      session.title = request.title.trim() || session.title;
    }

    if (request.settings) {
      session.settings = {
        ...session.settings,
        ...request.settings,
      };
    }

    if (request.selectedNodeId !== undefined) {
      session.guide.selectedNodeId = request.selectedNodeId ?? undefined;
    }

    if (request.expandedNodeIds) {
      session.guide.expandedNodeIds = request.expandedNodeIds;
    }

    return this.save(touchSession(session), ownerId);
  }

  async save(session: OnboardingSession, ownerId: string): Promise<OnboardingSession> {
    const updated = await this.db.onboardingSession.updateMany({
      where: { id: session.id, ownerId, revision: BigInt(session.revision ?? 0) },
      data: {
        title: session.title,
        updatedAt: new Date(session.updatedAt),
        settings: toJson(session.settings),
        chatHistory: toJson(session.chatHistory),
        guide: toJson(session.guide),
        revision: { increment: 1 },
      },
    });
    if (updated.count !== 1) throw new SessionNotFoundError(session.id);
    return this.get(session.id, ownerId);
  }

  async delete(sessionId: string, ownerId: string): Promise<void> {
    const result = await this.db.onboardingSession.deleteMany({
      where: { id: sessionId, ownerId },
    });
    if (result.count === 0) {
      throw new SessionNotFoundError(sessionId);
    }
  }

  private async getRow(sessionId: string, ownerId: string): Promise<PrismaOnboardingSession> {
    const row = await this.db.onboardingSession.findFirst({ where: { id: sessionId, ownerId } });
    return requireRow(row, sessionId);
  }
}

function requireRow(
  row: PrismaOnboardingSession | null | undefined,
  sessionId: string,
): PrismaOnboardingSession {
  if (!row) {
    throw new SessionNotFoundError(sessionId);
  }

  return row;
}

function toPublicSession(row: PrismaOnboardingSession): OnboardingSession {
  return {
    id: row.id,
    revision: Number(row.revision),
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    settings: parseJson<UserSettings>(row.settings),
    chatHistory: parseJson<OnboardingSession['chatHistory']>(row.chatHistory),
    guide: parseJson(row.guide),
  };
}

function parseJson<T>(value: Prisma.JsonValue): T {
  return structuredClone(value) as T;
}

function toJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function createEmptyGuide(): GuideGraphState {
  return {
    rootNodeIds: [],
    nodes: {},
    expandedNodeIds: [],
  };
}
