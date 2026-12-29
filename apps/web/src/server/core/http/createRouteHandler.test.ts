import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { ChatResponse, OnboardingSession } from '@onboarding/shared';
import { NextRequest } from 'next/server';
import { tsImport } from 'tsx/esm/api';
import { sendAssistantChat } from '../../../../../../packages/assistant-sdk';
import { POST } from '../../../app/api/sessions/[sessionId]/chat/route';
import { GET } from '../../../app/api/sessions/[sessionId]/route';
import { getAppContainer, resetAppContainerForTests } from '../../bootstrap/appContainer';
import { createChatController } from '../../modules/chat/chat.controller';
import { ChatService } from '../../modules/chat/chat.service';
import { createSessionController } from '../../modules/sessions/session.controller';
import { SessionService } from '../../modules/sessions/session.service';
import { InMemorySessionRepository } from '../../sessionRepository';
import type * as RouteModule from './createRouteHandler';

async function setup(t: TestContext) {
  const env = process.env;
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected outbound request');
  });
  process.env = { AUTH_DISABLED: 'true', NODE_ENV: 'test' };
  t.after(() => {
    resetAppContainerForTests();
    process.env = env;
    assert.equal(network.mock.callCount(), 0);
  });
  const app = getAppContainer();
  const logs = t.mock.method(app.logs, 'recordRequest', async () => {});
  const sessions = new InMemorySessionRepository();
  const previousSession = await sessions.create({}, 'local-dev-user');
  const service = new ChatService(
    sessions,
    {
      retrieve: async (query) => ({ query, sources: [], knowledgeBaseSources: [], webSources: [] }),
    },
    { answer: async () => ({ kind: 'unsupported', subject: 'information' }) },
  );
  const chat = t.mock.method(service, 'chat');
  app.controllers.chat = createChatController(service);
  app.controllers.sessions = createSessionController(new SessionService(sessions));
  const sessionId = previousSession.id;
  const sessionUrl = 'http://localhost/api/sessions/' + sessionId;
  const url = sessionUrl + '/chat';
  const params = Promise.resolve({ sessionId });
  const post = (signal?: AbortSignal, accept = 'text/event-stream') =>
    POST(
      new NextRequest(url, {
        method: 'POST',
        headers: { accept, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Private question' }),
        signal,
      }),
      { params },
    );
  const readSession = async () => {
    const response = await GET(new NextRequest(sessionUrl), { params });
    assert.equal(response.status, 200);
    return (await response.json()) as OnboardingSession;
  };
  return { app, chat, logs, url, params, previousSession, sessions, post, readSession };
}

void test('Hobby rejects expensive writes without a shared budget, leaving session reads usable', async (t) => {
  const { post, readSession } = await setup(t);
  process.env.DEPLOYMENT_PROFILE = 'hobby';
  const blocked = await post();
  assert.equal(blocked.status, 503);
  assert.equal(blocked.headers.get('cache-control'), 'no-store');
  assert.ok((await readSession()).id);
});

void test('the team usage override stops chat before starting a stream or reading the database', async (t) => {
  const { post } = await setup(t);
  process.env.DEPLOYMENT_PROFILE = 'hobby';
  process.env.HOBBY_USAGE_PERCENT = '95';
  const blocked = await post();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('x-hobby-budget'), 'paused');
  assert.match(blocked.headers.get('retry-after') ?? '', /^[1-9]\d*$/);
});

void test('separate route bundles preserve controller errors from the shared container', async (t) => {
  const { app } = await setup(t);
  const errors = t.mock.method(app.logs, 'recordError', async () => {});
  t.mock.method(console, 'error', () => {});
  // Next can load another copy of the route modules after creating the shared controllers.
  const { createRouteHandler } = (await tsImport(
    './createRouteHandler.ts',
    import.meta.url,
  )) as typeof RouteModule;
  const request = new NextRequest('http://localhost/api/sources/first-week?version=expired');
  const open = createRouteHandler('authenticated', (controllers) => controllers.sources.open);
  const read = createRouteHandler('authenticated', (controllers) => controllers.sessions.get);
  const absent = await open(request, { params: Promise.resolve({ sourceId: 'first-week' }) });
  const missing = await read(request, { params: Promise.resolve({ sessionId: 'missing' }) });
  const invalid = await read(request, { params: Promise.resolve({ sessionId: '' }) });
  assert.deepEqual([absent.status, missing.status, invalid.status], [404, 404, 400]);
  assert.equal((await absent.json()).error, 'Source is unavailable');
  assert.equal(errors.mock.callCount(), 0);

  const unknown = createRouteHandler('authenticated', () => () => {
    throw Object.assign(new Error('internal details'), {
      name: 'AppError',
      status: 404,
      code: 'NOT_FOUND',
    });
  });
  const rejected = await unknown(request);
  assert.equal(rejected.status, 500);
  assert.equal((await rejected.json()).error, 'Unexpected server error');
  assert.equal(errors.mock.callCount(), 1);
});

void test('the route returns stream headers and body without waiting for logging', async (t) => {
  const { logs, url, params } = await setup(t);
  let release!: () => void;
  const pendingLog = new Promise<void>((resolve) => {
    release = resolve;
  });
  logs.mock.mockImplementation(() => pendingLog);
  const request = new NextRequest(url, {
    method: 'POST',
    headers: { accept: 'text/event-stream', 'x-request-id': 'stream-id' },
    body: JSON.stringify({ message: 'Where?' }),
  });
  const response = await Promise.race([POST(request, { params }), setImmediate(undefined)]);
  release();
  assert.ok(response, 'the route waited for the request log');
  assert.equal(logs.mock.callCount(), 1);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-request-id'), 'stream-id');
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.match(response.headers.get('cache-control') ?? '', /no-store/);
  assert.match(response.headers.get('cache-control') ?? '', /no-transform/);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  const reserved = response.headers.get('x-assistant-message-id');
  assert.ok(reserved && reserved !== 'stream-id');
  const events = await response.text();
  assert.match(events, /^event: status\n[^]*\n\nevent: message\n/u);
  assert.equal(
    events.split('\n').find((line) => line.startsWith('id: ')),
    'id: ' + reserved,
  );
});

void test('auth, origin and validation failures still return JSON before streaming', async (t) => {
  const { app, chat, url, params } = await setup(t);
  for (const status of [400, 403, 401]) {
    app.config.authDisabled = status !== 401;
    const request = new NextRequest(url, {
      method: 'POST',
      headers: {
        accept: 'text/event-stream',
        'x-user-id': 'local-dev-user',
        ...(status === 403 && { origin: 'https://other.example' }),
      },
      body: JSON.stringify({ message: status === 400 ? '' : 'Where?' }),
    });
    const response = await POST(request, { params });
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
    if (status === 401) {
      assert.deepEqual(await response.json(), {
        error: 'Authentication required',
        requestId: response.headers.get('x-request-id'),
      });
    }
  }
  assert.equal(chat.mock.callCount(), 0);
});

void test('a local browser can send only from the exact loopback origin it opened', async (t) => {
  const { url, params, chat } = await setup(t);
  const path = new URL(url).pathname;
  for (const [host, origin, status] of [
    ['127.0.0.1:4000', 'http://127.0.0.1:4000', 200],
    ['[::1]:4000', 'http://[::1]:4000', 200],
    ['localhost:4000', 'http://localhost:4000', 200],
    ['127.0.0.1:4000', 'http://localhost:4000', 403],
    ['localhost:4000', 'http://127.0.0.1:4000', 403],
    ['127.0.0.1:4000', 'http://127.0.0.1:4001', 403],
    ['127.0.0.1:4000', 'https://127.0.0.1:4000', 403],
    ['127.0.0.1:4000', 'http://localhost.example:4000', 403],
  ] as const) {
    const request = new NextRequest('http://' + host + path, {
      method: 'POST',
      headers: { host, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Where?' }),
    });
    const result = await POST(request, { params });
    assert.equal(result.status, status, host + ' from ' + origin);
  }
  assert.equal(chat.mock.callCount(), 3);
});

void test('an explicit zero stream weight returns the saved JSON turn', async (t) => {
  const { post, readSession, chat } = await setup(t);
  const response = await post(undefined, 'text/event-stream;q=0');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  const reply = (await response.json()) as ChatResponse;
  const saved = await readSession();
  assert.equal(saved.revision, 1);
  assert.deepEqual(reply.session, saved);
  assert.equal(reply.message.id, saved.chatHistory.at(-1)?.id);
  assert.equal(chat.mock.callCount(), 1);
});

void test('a failed save only sends a sanitized stream error and leaves no partial turn', async (t) => {
  const { post, sessions, readSession, previousSession, chat } = await setup(t);
  const save = t.mock.method(sessions, 'save', async () => {
    throw new Error('Private question, internal details, ' + previousSession.id);
  });
  const response = await post();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
  assert.equal(
    await response.text(),
    'event: status\ndata: {"status":"processing"}\n\nevent: error\ndata: {"code":"CHAT_FAILED"}\n\n',
  );
  assert.deepEqual(await readSession(), previousSession);
  assert.equal(chat.mock.callCount(), 1);
  save.mock.restore();
  assert.match(await (await post()).text(), /event: message\n/);
});

void test('a replay while the disconnected turn is saving cannot run or persist it twice', async (t) => {
  const { post, sessions, readSession, chat } = await setup(t);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(release);
  const save = sessions.save.bind(sessions);
  const writes = t.mock.method(sessions, 'save', async (...args: Parameters<typeof save>) => {
    await pending;
    return save(...args);
  });
  const abort = new AbortController();
  const response = await post(abort.signal);
  const reader = response.body!.getReader();
  assert.equal(
    new TextDecoder().decode((await reader.read()).value),
    'event: status\ndata: {"status":"processing"}\n\n',
  );
  await setImmediate();
  assert.equal(writes.mock.callCount(), 1);
  abort.abort();
  assert.equal((await reader.read()).done, true);
  await reader.cancel();
  const [replay, early] = await Promise.all([post(), readSession()]);
  assert.equal(early.revision, 0);
  release();
  await Promise.all(chat.mock.calls.map((call) => call.result));
  assert.equal(chat.mock.callCount(), 1);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(replay.status, 409);
  assert.doesNotMatch(await replay.text(), /Private question/);
  const saved = await readSession();
  assert.equal(saved.revision, 1);
  assert.deepEqual(
    saved.chatHistory.map((message) => message.role),
    ['user', 'assistant'],
  );
  assert.equal(saved.chatHistory[0]?.content, 'Private question');
  // A later intentional question, even with identical text, is a new turn.
  assert.match(await (await post()).text(), /event: message\n/);
  assert.equal((await readSession()).revision, 2);
});

void test('the SDK reads a streamed turn or verifies a lost reply with one GET and no resend', async (t) => {
  const { chat, params, previousSession } = await setup(t);
  const methods: string[] = [];
  const fetch: typeof globalThis.fetch = async (path, init) => {
    const request = new NextRequest(new Request('http://localhost' + path, init));
    methods.push(request.method);
    if (request.method === 'GET') return GET(request, { params });
    const response = await POST(request, { params });
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    if (methods.length === 1) return response;
    // Simulate losing the final frame after the second turn has been committed.
    const reader = response.body!.getReader();
    const status = await reader.read();
    await reader.read();
    await reader.cancel();
    return new Response(status.value, { headers: response.headers });
  };
  const sessionId = previousSession.id;
  const first = await sendAssistantChat(
    { sessionId, message: 'Where?', webSearchEnabled: false },
    { fetch, previousSession },
  );
  assert.deepEqual(methods, ['POST']);
  const next = await sendAssistantChat(
    { sessionId, message: 'When?', webSearchEnabled: false },
    { fetch, previousSession: first.session },
  );
  assert.equal(next.session?.revision, 2);
  assert.equal(next.session?.chatHistory.at(-2)?.content, 'When?');
  assert.deepEqual(methods, ['POST', 'POST', 'GET']);
  assert.equal(chat.mock.callCount(), 2);
});
