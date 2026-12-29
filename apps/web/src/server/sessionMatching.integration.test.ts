import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { OnboardingSession } from '@onboarding/shared';
import { getRouteMatcher } from 'next/dist/shared/lib/router/utils/route-matcher.js';
import { getRouteRegex } from 'next/dist/shared/lib/router/utils/route-regex.js';
import { NextRequest } from 'next/server';
import { sendAssistantChat } from '../../../../packages/assistant-sdk';
import {
  deleteSession,
  getRootGuide,
  isChatSessionUnavailable,
  sendChat,
} from '../features/workspace/api';
import { createChatController } from './modules/chat/chat.controller';
import { ChatParamsSchema } from './modules/chat/chat.dto';
import { ChatService } from './modules/chat/chat.service';
import { createGuideController } from './modules/guide/guide.controller';
import { GuideNodeParamsSchema, GuideSessionParamsSchema } from './modules/guide/guide.dto';
import { GuideService } from './modules/guide/guide.service';
import { createSessionController } from './modules/sessions/session.controller';
import { SessionIdParamsSchema } from './modules/sessions/session.dto';
import { SessionService } from './modules/sessions/session.service';
import {
  FileSessionRepository,
  InMemorySessionRepository,
  SessionNotFoundError,
} from './sessionRepository';

const owner = 'fixture-owner';
const question = { message: 'How do I start?', webSearchEnabled: false };
const opaqueId = ' 资料 / +?&#=%2F 📎 ';
const template = '/api/sessions/[sessionId]';
const invalidIds = ['', ' \t　', '.', '..', '\ud800'];

// Use the installed router's dynamic segment decoder instead of supplying the expected ID.
function context(path: string, init: RequestInit, suffix = '') {
  const request = new NextRequest(new Request(new URL(path, 'https://fixture.invalid'), init));
  const params = getRouteMatcher(getRouteRegex(template + suffix))(request.nextUrl.pathname);
  assert.ok(params && typeof params.sessionId === 'string');
  assert.equal(request.nextUrl.search + request.nextUrl.hash, '');
  return {
    request,
    params: { sessionId: params.sessionId },
    user: { id: owner },
    requestId: 'fixture',
  };
}

async function fixture() {
  const rows = new Map<string, OnboardingSession & { ownerId: string }>();
  const sessions = new InMemorySessionRepository(rows);
  const created = await sessions.create({ title: 'First' }, owner);
  const other = await sessions.create({ title: 'Other' }, owner);
  rows.set(opaqueId, { ...created, id: opaqueId, ownerId: owner });
  const detail = createSessionController(new SessionService(sessions));
  const chat = createChatController(
    new ChatService(
      sessions,
      {
        retrieve: async (query) => ({
          query,
          sources: [],
          knowledgeBaseSources: [],
          webSources: [],
        }),
      },
      { answer: async () => ({ kind: 'unsupported', subject: 'information' }) },
    ),
  );
  return { rows, sessions, created, other, detail, chat };
}

void test('workspace routes a generated ID and opaque text unchanged through guide and delete paths', async (t) => {
  const { sessions, created, detail } = await fixture();
  const guideController = createGuideController(new GuideService(sessions));
  for (const id of [created.id, opaqueId]) {
    const calls: string[] = [];
    const transport = t.mock.method(
      globalThis,
      'fetch',
      async (path: string, init: RequestInit) => {
        const suffix = init.method === 'DELETE' ? '' : '/guide/root';
        const ctx = context(path, init, suffix);
        assert.equal(ctx.params.sessionId, id);
        calls.push(init.method!);
        if (!suffix) {
          assert.equal((await detail.remove(ctx)).kind, 'empty');
          return new Response(null, { status: 204 });
        }
        const root = await guideController.generateRoot(ctx);
        assert.equal(root.kind, 'json');
        return Response.json(root.body);
      },
    );
    const guide = await getRootGuide({ sessionId: id, webSearchEnabled: false });
    assert.equal(guide.graph.rootId, id + '-guide-root');
    await deleteSession(id);
    await assert.rejects(sessions.get(id, owner), SessionNotFoundError);
    assert.deepEqual(calls, ['POST', 'DELETE']);
    transport.mock.restore();
  }
});

void test('a dropped stream recovers only the same stored session and reserved reply without resending', async () => {
  const { sessions, created, other, detail, chat } = await fixture();
  for (const sessionId of [created.id, opaqueId]) {
    const previousSession = (await sessions.list(owner)).find((item) => item.id === sessionId)!;
    const calls: string[] = [];
    let reserved: string | undefined;
    let terminal = '';
    const result = await sendChat(
      { ...question, sessionId },
      {
        previousSession,
        fetch: async (path, init) => {
          const post = init?.method === 'POST';
          const ctx = context(String(path), init!, post ? '/chat' : '');
          calls.push(ctx.request.method + ' ' + ctx.params.sessionId);
          if (post) {
            assert.deepEqual(await ctx.request.clone().json(), question);
            const stream = await chat.send(ctx);
            assert.equal(stream.kind, 'stream');
            reserved = stream.headers?.['x-assistant-message-id'];
            assert.ok(reserved);
            const reader = stream.body.getReader();
            const status = await reader.read();
            // Commit the real turn but deliver only the status record to the client.
            terminal = new TextDecoder().decode((await reader.read()).value);
            await reader.cancel();
            return new Response(new TextDecoder().decode(status.value), {
              headers: stream.headers,
            });
          }
          assert.equal(init?.cache, 'no-store');
          const snapshot = await detail.get(ctx);
          assert.equal(snapshot.kind, 'json');
          return Response.json(snapshot.body);
        },
      },
    );
    assert.deepEqual(calls, ['POST ' + sessionId, 'GET ' + sessionId]);
    assert.ok(terminal.endsWith('id: ' + reserved + '\n\n'));
    assert.equal(result.session?.id, sessionId);
    assert.equal(result.message.id, reserved);
    const saved = await sessions.get(sessionId, owner);
    assert.equal(saved.revision, 1);
    assert.equal(saved.chatHistory.length, 2);
    assert.equal(saved.chatHistory.at(-1)?.id, reserved);
    assert.deepEqual(await sessions.get(other.id, owner), other);
  }
});

void test('a missing or foreign session ends the stream without recovery or an owner fallback', async () => {
  const { sessions, chat, created } = await fixture();
  const foreign = await sessions.create({}, 'different-owner');
  await sessions.delete(created.id, owner);
  for (const previousSession of [created, foreign]) {
    const methods: string[] = [];
    await assert.rejects(
      sendChat(
        { ...question, sessionId: previousSession.id },
        {
          previousSession,
          fetch: async (path, init) => {
            methods.push(init!.method!);
            const result = await chat.send(context(String(path), init!, '/chat'));
            assert.equal(result.kind, 'stream');
            return new Response(result.body, { headers: result.headers });
          },
        },
      ),
      isChatSessionUnavailable,
    );
    assert.deepEqual(methods, ['POST']);
  }
  assert.deepEqual(await sessions.get(foreign.id, 'different-owner'), foreign);
});

void test('matching message IDs cannot authorize a different session in a reply or recovery read', async () => {
  const { created, other } = await fixture();
  const id = 'c5ee03b9-b2c1-4884-9729-5297b53331b3';
  const message = { id, role: 'assistant', content: 'Reply', createdAt: created.createdAt };
  const session = {
    ...created,
    id: other.id,
    revision: 1,
    chatHistory: [
      { id: 'u', role: 'user', content: question.message, createdAt: created.createdAt },
      message,
    ],
  };
  for (const interrupted of [false, true]) {
    const methods: string[] = [];
    const reply = JSON.stringify({ message, sources: [], session });
    await assert.rejects(
      sendAssistantChat(
        { ...question, sessionId: created.id },
        {
          previousSession: created,
          fetch: async (_path, init) => {
            methods.push(init!.method!);
            if (init!.method === 'GET') return Response.json(session);
            return new Response(
              interrupted ? '' : 'event: message\ndata: ' + reply + '\nid: ' + id + '\n\n',
              {
                headers: { 'content-type': 'text/event-stream', 'x-assistant-message-id': id },
              },
            );
          },
        },
      ),
      interrupted ? /No confirmed reply/ : /Invalid chat response/,
    );
    assert.deepEqual(methods, interrupted ? ['POST', 'GET'] : ['POST']);
  }
});

void test('unroutable IDs cannot cause any chat, guide or delete request', async (t) => {
  const transport = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({}, { status: 404 }),
  );
  for (const sessionId of [...invalidIds, null, 123] as string[]) {
    await assert.rejects(sendAssistantChat({ ...question, sessionId }), TypeError);
    await assert.rejects(getRootGuide({ sessionId, webSearchEnabled: false }), TypeError);
    await assert.rejects(deleteSession(sessionId), TypeError);
  }
  assert.equal(transport.mock.callCount(), 0);
});

void test('direct route parameters reject invalid IDs before any storage lookup without rewriting valid text', () => {
  for (const schema of [
    SessionIdParamsSchema,
    ChatParamsSchema,
    GuideSessionParamsSchema,
    GuideNodeParamsSchema,
  ]) {
    for (const sessionId of [...invalidIds, null, 123]) {
      assert.equal(schema.safeParse({ sessionId, nodeId: 'n1' }).success, false);
    }
    assert.equal(schema.parse({ sessionId: opaqueId, nodeId: 'n1' }).sessionId, opaqueId);
  }
});

void test('the workspace refuses a guide belonging to a different session', async (t) => {
  const { created, other } = await fixture();
  t.mock.method(globalThis, 'fetch', async () => Response.json({ session: other, sources: [] }));
  await assert.rejects(
    getRootGuide({ sessionId: created.id, webSearchEnabled: false }),
    /session/i,
  );
});

void test('a stored ID inconsistent with its lookup key cannot be returned or overwrite another session', async () => {
  const { sessions, rows, created, other } = await fixture();
  rows.set(created.id, { ...created, id: other.id, ownerId: owner });
  await assert.rejects(sessions.get(created.id, owner), SessionNotFoundError);
  await assert.rejects(
    sessions.update(created.id, { title: 'Changed' }, owner),
    SessionNotFoundError,
  );
  await assert.rejects(sessions.save(created, owner), SessionNotFoundError);
  await assert.rejects(sessions.delete(created.id, owner), SessionNotFoundError);
  assert.deepEqual(await sessions.get(other.id, owner), other);
  assert.equal((await sessions.list(owner)).filter(({ id }) => id === other.id).length, 1);
});

void test('a file reload keeps routable IDs exact and leaves unreadable records untouched', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'oa-session-match-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'sessions.json');
  const { created } = await fixture();
  const ids = [created.id, opaqueId, opaqueId.trim(), '%2F', '/'];
  const records = [...ids, ...invalidIds].map((id) => ({ ...created, id, ownerId: owner }));
  await writeFile(path, JSON.stringify({ sessions: records }));
  const sessions = new FileSessionRepository(path);
  assert.deepEqual(
    (await sessions.list(owner)).map(({ id }) => id),
    ids,
  );
  for (const id of invalidIds) await assert.rejects(sessions.get(id, owner), SessionNotFoundError);
  await sessions.update(opaqueId, { title: 'Updated' }, owner);
  const restored = new FileSessionRepository(path);
  for (const id of ids) {
    const session = await restored.get(id, owner);
    assert.equal(session.id, id);
    assert.equal(session.title, id === opaqueId ? 'Updated' : created.title);
  }
  const stored = JSON.parse(await readFile(path, 'utf8')) as { sessions: OnboardingSession[] };
  assert.deepEqual(stored.sessions.slice(ids.length), records.slice(ids.length));
});
