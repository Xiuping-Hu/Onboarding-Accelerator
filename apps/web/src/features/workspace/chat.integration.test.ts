import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { NextRequest } from 'next/server';
import { useReducer } from 'react';
import { POST } from '@/app/api/sessions/[sessionId]/chat/route';
import { GET } from '@/app/api/sessions/[sessionId]/route';
import { ASSISTANT_FAILURE_RESPONSE } from '@/lib/assistantResponsePolicy';
import { getAppContainer, resetAppContainerForTests } from '@/server/bootstrap/appContainer';
import { createChatController } from '@/server/modules/chat/chat.controller';
import { ChatService } from '@/server/modules/chat/chat.service';
import { createSessionController } from '@/server/modules/sessions/session.controller';
import { SessionService } from '@/server/modules/sessions/session.service';
import { InMemorySessionRepository } from '@/server/sessionRepository';
import { hashSessionToken } from '@/server/sessionTokens';
import { SourceLinkService } from '@/server/sourceLinkService';
import { sendChat, WorkspaceApiError } from './api';
import { useWorkspaceChat } from './controller/useWorkspaceChat';
import {
  initialWorkspaceSessionState,
  workspaceSessionReducer,
} from './controller/workspaceSessionReducer';

const { window } = new JSDOM('<!doctype html><body></body>');
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
const { act, cleanup, renderHook } = await import('@testing-library/react');
afterEach(cleanup);
after(() => window.close());

const answer = '请查看员工手册 📚';
const usage = { model: 'fixture', inputTokens: 4, outputTokens: 2, totalTokens: 6 };
const restricted = /员工手册|Restricted paragraph|Private handbook|\/api\/sources\/handbook/;
const source = {
  id: 'handbook',
  title: 'Private handbook',
  excerpt: 'Restricted paragraph',
  metadata: { accessScope: 'all_users' },
};
const question = 'Where is the policy?';
const owner = 'fixture-owner';

async function setup(t: TestContext) {
  // Build without configured services, then enable normal cookie authentication
  // with two synthetic identities. All requests stay inside these route handlers.
  const env = process.env;
  process.env = { NODE_ENV: 'test', AUTH_DISABLED: 'true' };
  t.after(() => {
    resetAppContainerForTests();
    process.env = env;
  });
  const app = getAppContainer();
  app.config.authDisabled = false;
  Object.assign(app, {
    authSessions: {
      async findActiveByTokenHash(hash: string) {
        const userId = [owner, 'other'].find((id) => hashSessionToken(id) === hash);
        return userId ? { id: userId, userId } : undefined;
      },
      async touch() {},
    },
    users: {
      async findById(id: string) {
        return { id, isActive: true, role: 'user' };
      },
    },
  });
  t.mock.method(app.logs, 'recordRequest', async () => {});
  t.mock.method(app.logs, 'recordError', async () => {});
  const sessions = new InMemorySessionRepository();
  const initial = await sessions.create({}, owner);
  const sessionId = initial.id;
  const context = { params: Promise.resolve({ sessionId }) };
  const transport = {
    drop: false,
    writer: owner,
    reader: owner,
    canRead: true,
    revokeAfterDrop: false,
    substituteReplyAfterDrop: false,
  };
  const wire = { dropped: '', recovery: '', deniedStream: '' };
  const links = new SourceLinkService(
    {
      resolveSource: async (id) => (transport.canRead && id === source.id ? source : null),
    },
    async () => ['all_users'],
  );
  const service = new ChatService(
    sessions,
    {
      retrieve: async (query) => ({
        query,
        sources: [source],
        knowledgeBaseSources: [source],
        webSources: [],
      }),
    },
    {
      answer: async () => ({
        kind: 'answered',
        content: answer,
        usage,
        citationSegments: [{ markdown: answer, sourceIds: [source.id] }],
      }),
    },
    undefined,
    undefined,
    links,
  );
  const chat = t.mock.method(service, 'chat');
  app.controllers.chat = createChatController(service);
  app.controllers.sessions = createSessionController(new SessionService(sessions, links));

  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: RequestInfo | URL, init?: RequestInit) => {
    const read = init?.method === 'GET';
    assert.equal(path, '/api/sessions/' + sessionId + (read ? '' : '/chat'));
    assert.equal(init?.credentials, 'same-origin');
    const headers = new Headers(init?.headers);
    const actor = read ? transport.reader : transport.writer;
    if (actor) headers.set('cookie', app.config.authCookieName + '=' + actor);
    const request = new NextRequest(
      new Request('https://workspace.test' + path, { ...init, headers }),
    );
    const response = await (read ? GET : POST)(request, context);
    calls.push(request.method + ' ' + response.status);
    if (read) {
      wire.recovery = await response.clone().text();
      if (response.ok && transport.substituteReplyAfterDrop) {
        const other = await response.json();
        other.chatHistory.at(-1).id = 'bc9cc249-ca50-43cd-b6db-f42c2f471be6';
        return Response.json(other);
      }
      return response;
    }
    if (!response.ok) return response;
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    if (actor !== owner) wire.deniedStream = await response.clone().text();
    if (!transport.drop) return response;
    // Lose only the last frame after the real controller has committed it.
    const reader = response.body!.getReader();
    const status = await reader.read();
    wire.dropped = new TextDecoder().decode((await reader.read()).value);
    if (transport.revokeAfterDrop) transport.canRead = false;
    await reader.cancel();
    return new Response(status.value, { headers: response.headers });
  });

  const { result } = renderHook(() => {
    const [state, dispatch] = useReducer(
      workspaceSessionReducer,
      initialWorkspaceSessionState,
      (empty) => workspaceSessionReducer(empty, { type: 'bootstrapped', sessions: [initial] }),
    );
    const { sendWorkspaceMessage } = useWorkspaceChat({
      state,
      dispatch,
      referencedStep: null,
      clearReference() {},
      clearApiError() {},
      focusFromChat() {},
    });
    return {
      state,
      sendWorkspaceMessage,
      snapshot: state.sessions[0]!,
      messages: state.messagesBySessionId[sessionId]!,
    };
  });
  const submit = async (text = question) => {
    await act(async () => result.current.sendWorkspaceMessage(text));
  };
  return { calls, chat, initial, result, sessions, sessionId, submit, transport, wire };
}

void test('authenticated workspace consumes one cited SSE turn while a concurrent SDK caller gets 409', async (t) => {
  const { calls, chat, initial, result, sessions, sessionId, submit } = await setup(t);
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const saving = new Promise<void>((resolve) => {
    started = resolve;
  });
  const save = sessions.save.bind(sessions);
  const writes = t.mock.method(sessions, 'save', async (...args: Parameters<typeof save>) => {
    started();
    await pending;
    return save(...args);
  });
  const run = submit();
  try {
    await saving;
    assert.equal((await sessions.get(sessionId, owner)).revision, 0);
    await assert.rejects(
      sendChat(
        { sessionId, message: question, webSearchEnabled: false },
        { previousSession: initial },
      ),
      (error) => error instanceof WorkspaceApiError && error.status === 409,
    );
  } finally {
    release();
    await run;
  }
  assert.deepEqual(calls, ['POST 200', 'POST 409']);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(chat.mock.callCount(), 1);
  const committed = await sessions.get(sessionId, owner);
  const { snapshot, messages } = result.current;
  assert.equal(snapshot.revision, 1);
  assert.deepEqual(
    messages.map((item) => item.id),
    committed.chatHistory.map((item) => item.id),
  );
  assert.deepEqual(
    messages.map((item) => item.content),
    [question, answer],
  );
  assert.deepEqual(messages[1]?.citationSegments, [{ markdown: answer, sourceIds: [source.id] }]);
  assert.equal(messages[1]?.sources?.[0]?.href, '/api/sources/handbook');
});

void test('a lost frame cannot be replaced by another turn for the same question', async (t) => {
  const { calls, result, submit, transport, wire } = await setup(t);
  transport.drop = true;
  transport.substituteReplyAfterDrop = true;
  await submit();
  assert.match(wire.dropped, /员工手册/);
  assert.deepEqual(calls, ['POST 200', 'GET 200']);
  assert.equal(result.current.messages.at(-1)?.content, ASSISTANT_FAILURE_RESPONSE);
  assert.doesNotMatch(JSON.stringify(result.current.state), restricted);
});

void test('one GET after a lost frame replaces revoked evidence with the server-approved history', async (t) => {
  const { calls, chat, result, submit, transport, wire } = await setup(t);
  await submit();
  assert.equal(result.current.messages[1]?.content, answer);
  transport.drop = true;
  transport.revokeAfterDrop = true;
  await submit('What else?');
  assert.match(wire.dropped, /^event: message\ndata: .*员工手册/);
  assert.doesNotMatch(wire.recovery, restricted);
  assert.deepEqual(calls, ['POST 200', 'POST 200', 'GET 200']);
  assert.equal(chat.mock.callCount(), 2);
  assert.equal(result.current.snapshot.revision, 2);
  assert.equal(result.current.messages.length, 4);
  assert.equal(result.current.messages[1]?.sourceLinkStatus, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result.current.state), restricted);
});

void test('the workspace accepts the committed safe SSE reply when delivery access is lost', async (t) => {
  const { calls, sessionId, sessions, result, submit, transport } = await setup(t);
  transport.canRead = false;
  await submit();
  assert.deepEqual(calls, ['POST 200']);
  const stored = await sessions.get(sessionId, owner);
  const { snapshot, messages } = result.current;
  assert.equal(stored.revision, 1);
  assert.equal(snapshot.revision, stored.revision);
  assert.equal(messages[1]?.id, stored.chatHistory[1]?.id);
  assert.equal(messages[1]?.content, ASSISTANT_FAILURE_RESPONSE);
  assert.equal(messages[1]?.sourceLinkStatus, 'unavailable');
  assert.deepEqual(messages[1]?.usage, usage);
  assert.doesNotMatch(JSON.stringify(result.current.state), restricted);
});

for (const [reader, status] of [
  ['', 401],
  ['other', 404],
] as const) {
  void test(
    'lost reply with recovery denied (' + status + ') cannot expose a previously loaded answer',
    async (t) => {
      const { calls, result, submit, transport, wire } = await setup(t);
      await submit();
      assert.equal(result.current.messages[1]?.content, answer);
      transport.drop = true;
      transport.reader = reader;
      await submit('What else?');
      assert.match(wire.dropped, /^event: message\ndata: .*员工手册/);
      assert.doesNotMatch(wire.recovery, restricted);
      assert.deepEqual(calls, ['POST 200', 'POST 200', 'GET ' + status]);
      assert.equal(result.current.messages.at(-1)?.content, ASSISTANT_FAILURE_RESPONSE);
      assert.doesNotMatch(JSON.stringify(result.current.state), restricted);
    },
  );
}

void test('a different authenticated user cannot retain the prior chat after a SESSION_NOT_FOUND stream', async (t) => {
  const { calls, result, submit, transport, sessions, sessionId, wire } = await setup(t);
  await submit();
  assert.equal(result.current.messages[1]?.content, answer);
  transport.writer = 'other';
  await submit('Can I read this?');
  assert.deepEqual(calls, ['POST 200', 'POST 200']);
  assert.match(wire.deniedStream, /event: error\ndata: {"code":"SESSION_NOT_FOUND"}/);
  assert.doesNotMatch(wire.deniedStream, restricted);
  assert.equal((await sessions.get(sessionId, owner)).revision, 1);
  assert.equal(result.current.messages.at(-1)?.content, ASSISTANT_FAILURE_RESPONSE);
  assert.doesNotMatch(JSON.stringify(result.current.state), restricted);
});
