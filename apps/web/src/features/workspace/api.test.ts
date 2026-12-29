import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  ChatRequest,
  ChatResponse,
  OnboardingSession,
  TransitionOnboardingTaskResponse,
  WorkspaceOnboardingState,
} from '@onboarding/shared';
import { decodeEventStream } from '../../../../../packages/assistant-sdk';
import {
  acknowledgeRoadmapNotice,
  getOnboardingState,
  sendChat,
  transitionOnboardingTask,
  WorkspaceApiError,
} from './api';

const request: ChatRequest = {
  sessionId: 'chat/a',
  message: 'Where?',
  referencedNodeId: 'handbook',
  webSearchEnabled: false,
};
const createdAt = '2026-12-24T10:00:00.000Z';
const previousSession: OnboardingSession = {
  id: request.sessionId,
  title: 'Chat',
  createdAt,
  updatedAt: createdAt,
  settings: { webSearchEnabled: false },
  guide: { rootNodeIds: [], nodes: {}, expandedNodeIds: [] },
  chatHistory: [],
};
const reply: ChatResponse = {
  message: { id: 'a', role: 'assistant', content: '手册 📚', createdAt },
  sources: [],
};
const saved: OnboardingSession = {
  ...previousSession,
  chatHistory: [
    {
      id: 'u',
      role: 'user',
      content: 'Where?',
      createdAt,
      roadmapReferences: [{ nodeId: 'handbook', title: 'Handbook' }],
    },
    reply.message,
  ],
};

void test('chat sends one authenticated POST to the existing JSON route', async (t) => {
  const calls: Array<[string, RequestInit | undefined]> = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    calls.push([path, init]);
    return jsonResponse({ ...reply, session: saved });
  });
  assert.deepEqual(await sendChat(request), { ...reply, session: saved });
  assert.equal(calls.length, 1);
  const [path, init] = calls[0]!;
  assert.equal(path, '/api/sessions/chat%2Fa/chat');
  assert.equal(init?.method, 'POST');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.redirect, 'error');
  const headers = new Headers(init.headers);
  assert.equal(headers.get('Accept'), 'text/event-stream');
  assert.equal(headers.get('Content-Type'), 'application/json');
  assert.deepEqual(JSON.parse(String(init.body)), {
    message: 'Where?',
    webSearchEnabled: false,
    referencedNodeId: 'handbook',
  });
});

void test('a message-only JSON reply requires a matching session read and the same message ID', async () => {
  for (const id of ['a', 'other']) {
    const methods: string[] = [];
    const result = sendChat(request, {
      previousSession,
      fetch: async (_path, init) => {
        methods.push(init!.method!);
        if (init?.method === 'POST') return Response.json(reply);
        return Response.json({
          ...saved,
          chatHistory: [saved.chatHistory[0], { ...reply.message, id }],
        });
      },
    });
    if (id === 'a') assert.deepEqual((await result).session, saved);
    else await assert.rejects(result);
    assert.deepEqual(methods, ['POST', 'GET']);
  }
  await assert.rejects(sendChat(request, { fetch: async () => Response.json(reply) }));
});

void test('rejects a mismatched previous session before posting', async () => {
  const methods: string[] = [];
  await assert.rejects(
    sendChat(request, {
      previousSession: { ...previousSession, id: 'unrelated' },
      fetch: async (_path, init) => {
        methods.push(init!.method!);
        return Response.json(reply);
      },
    }),
  );
  assert.deepEqual(methods, []);
});

void test('a framed ChatResponse is read across byte, CRLF and UTF-8 boundaries', async (t) => {
  const response = { ...reply, session: saved };
  const bytes = new TextEncoder().encode(
    'event: status\r\ndata: {"status":"processing"}\r\n\r\n' +
      ': keepalive\r\n\r\nevent: message\r\ndata: ' +
      JSON.stringify(response) +
      '\r\n\r\n',
  );
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.enqueue(new TextEncoder().encode('data: {bad duplicate}\n\n'));
    },
    pull(controller) {
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }),
  );
  assert.deepEqual(await sendChat(request), response);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

void test('SSE joins data lines, handles lone CR and keeps the last valid id across complete records', async () => {
  const stream = new Response(
    '\uFEFF: ignored\rid: 12\revent: note\rdata:  first\rdata: second\r\r' +
      'id: invalid\0id\ndata\n\nid:\nunknown: ignore\ndata: third\n\ndata: incomplete\n',
  ).body!;
  const events = [];
  for await (const event of decodeEventStream(stream)) events.push(event);
  assert.deepEqual(events, [
    { event: 'note', data: ' first\nsecond', id: '12' },
    { event: 'message', data: '', id: '12' },
    { event: 'message', data: 'third', id: '' },
  ]);
  assert.equal(stream.locked, false);
});

void test('a truncated UTF-8 character at EOF fails the decoder and releases its reader', async () => {
  const stream = new Response(Uint8Array.of(0xe6, 0x89)).body!;
  await assert.rejects(decodeEventStream(stream).next(), TypeError);
  assert.equal(stream.locked, false);
});

void test('a stale framed turn cannot complete a second identical question', async () => {
  const methods: string[] = [];
  const fetch: typeof globalThis.fetch = async (_path, init) => {
    methods.push(init!.method!);
    if (init?.method === 'GET') return Response.json(saved);
    return new Response('data: ' + JSON.stringify({ ...reply, session: saved }) + '\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  };
  await assert.rejects(sendChat(request, { fetch, previousSession: saved }));
  assert.deepEqual(methods, ['POST', 'GET']);
});

void test('the next successful POST can include a previous turn saved after recovery finished', async () => {
  const session = {
    ...saved,
    chatHistory: [
      { ...saved.chatHistory[0]!, id: 'earlier-user', content: 'Earlier?' },
      { ...reply.message, id: 'earlier-reply' },
      ...saved.chatHistory,
    ],
  };
  const expected = { ...reply, session };
  const methods: string[] = [];
  const result = await sendChat(request, {
    previousSession,
    fetch: async (_path, init) => {
      methods.push(init!.method!);
      if (init?.method === 'GET') return Response.json(session);
      return new Response('event: message\ndata: ' + JSON.stringify(expected) + '\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  assert.deepEqual(methods, ['POST']);
  assert.deepEqual(result, expected);
});

void test('a truncated SSE frame can only recover through an uncached GET of the same session', async (t) => {
  const calls: Array<[string, RequestInit | undefined]> = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    calls.push([path, init]);
    if (calls.length === 1) {
      return new Response('data: ' + JSON.stringify(reply) + '\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return jsonResponse(saved);
  });
  const response = await sendChat(request, { previousSession });
  assert.deepEqual(response.session, saved);
  assert.deepEqual(response.message, reply.message);
  assert.deepEqual(
    calls.map(([path, init]) => [path, init?.method]),
    [
      ['/api/sessions/chat%2Fa/chat', 'POST'],
      ['/api/sessions/chat%2Fa', 'GET'],
    ],
  );
  const recovery = calls[1]![1]!;
  assert.equal(recovery.credentials, 'same-origin');
  assert.equal(recovery.cache, 'no-store');
  assert.equal(recovery.body, undefined);
  assert.notEqual(new Headers(recovery.headers).get('Accept'), 'text/event-stream');
});

void test('HTTP failures remain workspace errors without any recovery request', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    jsonResponse({ error: 'Denied' }, 403),
  );
  await assert.rejects(
    sendChat(request, { previousSession }),
    (error) =>
      error instanceof WorkspaceApiError && error.status === 403 && error.message === 'Denied',
  );
  assert.equal(fetch.mock.callCount(), 1);
});

void test('an explicit stream error ends the request without displaying its payload or reconnecting', async () => {
  const methods: string[] = [];
  const fetch: typeof globalThis.fetch = async (_path, init) => {
    methods.push(init!.method!);
    if (init?.method === 'GET') return Response.json(saved);
    return new Response(
      'event: status\ndata: {"status":"processing"}\n\nevent: error\ndata: {"code":"CHAT_FAILED"}\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  };
  await assert.rejects(
    sendChat(request, { fetch, previousSession }),
    (error) => error instanceof Error && !error.message.includes('CHAT_FAILED'),
  );
  assert.deepEqual(methods, ['POST']);
});

void test('aborting before sending or during recovery prevents subsequent requests', async () => {
  for (const beforeSend of [true, false]) {
    const controller = new AbortController();
    if (beforeSend) controller.abort();
    const methods: string[] = [];
    await assert.rejects(
      sendChat(request, {
        previousSession,
        signal: controller.signal,
        fetch: async (_path, init) => {
          methods.push(init!.method!);
          throw new TypeError('lost connection');
        },
        onRecovering: () => controller.abort(),
      }),
      { name: 'AbortError' },
    );
    assert.deepEqual(methods, beforeSend ? [] : ['POST']);
  }
});

void test('cancellation interrupts a pending stream read without reconnecting', async (t) => {
  const controller = new AbortController();
  const stream = new ReadableStream<Uint8Array>(
    {
      pull() {
        controller.abort();
      },
    },
    {
      highWaterMark: 0,
    },
  );
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
  );
  await assert.rejects(sendChat(request, { signal: controller.signal, previousSession }), {
    name: 'AbortError',
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(stream.locked, false);
});

void test('interrupted JSON never restores stale, ambiguous or unrelated turns', async (t) => {
  const [user, assistant] = saved.chatHistory;
  const next = [
    { ...user!, id: 'u2' },
    { ...assistant!, id: 'a2' },
  ];
  const candidates = [
    saved,
    { ...saved, revision: 3, chatHistory: [...saved.chatHistory, ...next] },
    { ...saved, revision: 'unknown', chatHistory: [...saved.chatHistory, ...next] },
    { id: saved.id, chatHistory: [...saved.chatHistory, ...next] },
    { ...saved, chatHistory: [{ ...user, content: 'Changed?' }, assistant, ...next] },
    { ...saved, id: 'other', chatHistory: [...saved.chatHistory, ...next] },
    { ...saved, chatHistory: [...next, ...saved.chatHistory] },
    { ...saved, chatHistory: [...saved.chatHistory, ...saved.chatHistory] },
    { ...saved, chatHistory: [...saved.chatHistory, next[0]] },
    { ...saved, chatHistory: [...saved.chatHistory, { ...next[0], content: 'Other?' }, next[1]] },
    {
      ...saved,
      chatHistory: [...saved.chatHistory, { ...next[0], roadmapReferences: [] }, next[1]],
    },
    { ...saved, chatHistory: [...saved.chatHistory, ...next, { ...user, id: 'u3' }] },
    {
      ...saved,
      chatHistory: [
        ...saved.chatHistory,
        ...next,
        { ...user, id: 'u3' },
        { ...assistant, id: 'a3' },
      ],
    },
  ];
  const methods: string[] = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (_path: string, init: RequestInit) => {
    methods.push(init.method!);
    if (init.method === 'POST') return new Response('{"message":');
    return jsonResponse(candidates.shift());
  });
  const count = candidates.length;
  for (let i = 0; i < count; i++) {
    await assert.rejects(sendChat(request, { previousSession: { ...saved, revision: 4 } }));
  }
  assert.equal(fetch.mock.callCount(), count * 2);
  assert.deepEqual(methods, Array.from({ length: count }, () => ['POST', 'GET']).flat());
});

void test('onboarding browser calls are user-scoped and send strict task/notice bodies', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ body: unknown; method: string; path: string }> = [];
  const empty: WorkspaceOnboardingState = {
    status: 'empty',
    message: 'Roadmap is being prepared from the latest knowledge base.',
    newestUnreadNotice: null,
    unreadNoticeCount: 0,
  };
  const transition: TransitionOnboardingTaskResponse = {
    task: {
      taskInstanceId: 'task-1',
      canonicalItemId: 'canonical-task-1',
      stableKey: 'meet-team',
      status: 'completed',
      taskRevision: 3,
    },
    taskRevision: 3,
    stateRevision: 8,
  };

  globalThis.fetch = (async (input, init) => {
    const path = input instanceof Request ? new URL(input.url).pathname : String(input);
    const method = init?.method ?? 'GET';
    requests.push({
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      method,
      path,
    });
    if (path === '/api/onboarding') return jsonResponse(empty);
    if (path === '/api/onboarding/tasks/task-1') return jsonResponse(transition);
    if (path === '/api/onboarding/notices/notice-1') return new Response(null, { status: 204 });
    return jsonResponse({ error: 'not found' }, 404);
  }) as typeof fetch;

  try {
    assert.deepEqual(await getOnboardingState(), empty);
    assert.deepEqual(
      await transitionOnboardingTask('task-1', {
        status: 'completed',
        expectedTaskRevision: 2,
        expectedStateRevision: 7,
        clientRequestId: 'request-1',
      }),
      transition,
    );
    await acknowledgeRoadmapNotice('notice-1');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(requests, [
    { body: null, method: 'GET', path: '/api/onboarding' },
    {
      body: {
        status: 'completed',
        expectedTaskRevision: 2,
        expectedStateRevision: 7,
        clientRequestId: 'request-1',
      },
      method: 'PATCH',
      path: '/api/onboarding/tasks/task-1',
    },
    {
      body: { read: true },
      method: 'PATCH',
      path: '/api/onboarding/notices/notice-1',
    },
  ]);
});

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
