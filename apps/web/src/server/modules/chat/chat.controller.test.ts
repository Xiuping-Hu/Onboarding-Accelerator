import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { NextRequest } from 'next/server';
import type { ChatResponse } from '@onboarding/shared';
import { InMemorySessionRepository } from '../../sessionRepository';
import { createChatController } from './chat.controller';
import { ChatService } from './chat.service';

const owner = 'test-user';
const prompt = 'Private onboarding question';
const answer = 'Read the handbook. 📚\n\nevent: message\ndata: forged';
const source = { id: 's1', title: 'Handbook', excerpt: 'Private excerpt' };

async function setup() {
  const sessions = new InMemorySessionRepository();
  const session = await sessions.create({}, owner);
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
        citationSegments: [{ markdown: answer, sourceIds: ['s1'] }],
      }),
    },
  );
  const controller = createChatController(service);
  function context(accept?: string, signal?: AbortSignal) {
    return {
      request: new NextRequest('http://localhost/api/sessions/' + session.id + '/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(accept && { accept }) },
        body: JSON.stringify({ message: prompt }),
        signal,
      }),
      params: { sessionId: session.id },
      requestId: 'request-1',
      user: { id: owner },
    };
  }
  return { sessions, session, service, context, send: controller.send };
}

void test('chat keeps JSON unless an acceptable event stream is explicitly requested', async () => {
  for (const accept of [
    undefined,
    '*/*',
    'text/*',
    'application/json',
    'text/event-stream-extra',
    'application/json, text/event-stream; q=0.00',
    'application/json; profile="a,text/event-stream,b"',
  ]) {
    const { send, context } = await setup();
    const result = await send(context(accept));
    assert.equal(result.kind, 'json', accept);
    assert.equal(result.headers?.['x-assistant-message-id'], undefined);
    const reply = result.body as ChatResponse;
    assert.equal(reply.message.content, answer);
    assert.equal(reply.session?.revision, 1);
  }
});

void test('status and heartbeats precede save, then exactly one complete UTF-8 reply is sent', async (t) => {
  const { sessions, session, service, send, context } = await setup();
  const chat = t.mock.method(service, 'chat');
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const save = sessions.save.bind(sessions);
  t.mock.method(sessions, 'save', async (...args: Parameters<typeof save>) => {
    await pending;
    return save(...args);
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const ctx = context('application/json;q=0.5, TEXT/EVENT-STREAM; charset=utf-8; q=1');
  const result = await Promise.race([send(ctx), setImmediate(undefined)]);
  assert.ok(result, 'the controller blocked on the pending save');
  assert.equal(result.kind, 'stream');
  const messageId = result.headers?.['x-assistant-message-id'];
  assert.match(
    messageId ?? '',
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u,
  );
  const reader = result.body.getReader();
  const decoder = new TextDecoder();
  assert.equal(
    decoder.decode((await reader.read()).value),
    'event: status\ndata: {"status":"processing"}\n\n',
  );
  t.mock.timers.tick(60_000);
  assert.equal(decoder.decode((await reader.read()).value), ': keepalive\n\n');
  assert.equal((await sessions.get(session.id, owner)).revision, 0);
  release();
  const frame = decoder.decode((await reader.read()).value);
  assert.match(frame, /^event: message\ndata: [^\r\n]+\nid: [\da-f-]+\n\n$/u);
  const reply = JSON.parse(frame.split('\n')[1]!.slice(6)) as ChatResponse;
  assert.equal(frame.split('\n')[2], 'id: ' + messageId);
  assert.equal(reply.message.id, messageId);
  assert.equal(reply.message.content, answer);
  assert.equal(reply.sources[0]?.excerpt, source.excerpt);
  assert.deepEqual(reply.session?.chatHistory.at(-1), reply.message);
  assert.equal(reply.session?.revision, 1);
  assert.equal((await sessions.get(session.id, owner)).chatHistory.at(-1)?.id, reply.message.id);
  assert.equal((await reader.read()).done, true);
  assert.equal(getEventListeners(ctx.request.signal, 'abort').length, 0);
  assert.equal(chat.mock.callCount(), 1);
  assert.deepEqual(chat.mock.calls[0]?.arguments, [
    session.id,
    { sessionId: session.id, message: prompt, webSearchEnabled: false },
    owner,
    ctx.requestId,
    messageId,
  ]);
});

void test('each identical question reserves a different reply ID without trusting client IDs', async () => {
  const { sessions, session, send, context } = await setup();
  const ids = new Set<string>();
  const supplied = '130c08e7-006d-4071-9491-f5b40dd33093';
  for (let i = 0; i < 2; i++) {
    const ctx = context('text/event-stream');
    ctx.request.headers.set('x-assistant-message-id', supplied);
    ctx.request.headers.set('last-event-id', supplied);
    const result = await send(ctx);
    assert.equal(result.kind, 'stream');
    const id = result.headers?.['x-assistant-message-id'];
    assert.ok(id);
    assert.notEqual(id, supplied);
    assert.ok(!ids.has(id));
    ids.add(id);
    await new Response(result.body).text();
    assert.equal((await sessions.get(session.id, owner)).chatHistory.at(-1)?.id, id);
  }
});

void test('a missing session and a failed save produce distinct, content-free errors', async (t) => {
  for (const code of ['SESSION_NOT_FOUND', 'CHAT_FAILED']) {
    const { sessions, session, send, context } = await setup();
    if (code === 'SESSION_NOT_FOUND') {
      await sessions.delete(session.id, owner);
    } else {
      t.mock.method(sessions, 'save', async () => {
        throw new Error(prompt + source.excerpt);
      });
    }
    const result = await send(context('text/event-stream'));
    assert.equal(result.kind, 'stream');
    const text = await new Response(result.body).text();
    assert.equal(
      text,
      'event: status\ndata: {"status":"processing"}\n\n' +
        `event: error\ndata: {"code":"${code}"}\n\n`,
    );
  }
});

void test('abort and reader cancellation stop heartbeats and ignore late settlement', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const cleared = t.mock.method(globalThis, 'clearInterval');
  for (const abort of [true, false]) {
    const { service, send, context } = await setup();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chat = service.chat.bind(service);
    const calls = t.mock.method(service, 'chat', async (...args: Parameters<typeof chat>) => {
      await pending;
      if (abort) throw new Error('late failure');
      return chat(...args);
    });
    const client = new AbortController();
    const ctx = context('text/event-stream', client.signal);
    const result = await Promise.race([send(ctx), setImmediate(undefined)]);
    assert.ok(result, 'the controller blocked on the pending chat');
    assert.equal(result.kind, 'stream');
    const reader = result.body.getReader();
    assert.equal((await reader.read()).done, false);
    const before = cleared.mock.callCount();
    if (abort) client.abort();
    else await reader.cancel();
    assert.equal(cleared.mock.callCount(), before + 1);
    assert.equal(getEventListeners(ctx.request.signal, 'abort').length, 0);
    release();
    await setImmediate();
    t.mock.timers.tick(60_000);
    assert.equal((await reader.read()).done, true);
    assert.equal(calls.mock.callCount(), 1);
  }
});

void test('an already disconnected stream never starts a chat', async (t) => {
  const { service, send, context } = await setup();
  const chat = t.mock.method(service, 'chat');
  const result = await send(context('text/event-stream', AbortSignal.abort()));
  assert.equal(chat.mock.callCount(), 0);
  assert.equal(result.kind, 'stream');
  assert.equal(await new Response(result.body).text(), '');
  const next = await send(context('text/event-stream'));
  assert.equal(next.kind, 'stream');
  assert.match(await new Response(next.body).text(), /event: message\n/);
});

void test('a pending stream does not block a different session or bypass another owner check', async (t) => {
  const { sessions, session, send, context } = await setup();
  const other = await sessions.create({}, owner);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(release);
  const save = sessions.save.bind(sessions);
  t.mock.method(sessions, 'save', async (...args: Parameters<typeof save>) => {
    if (args[0].id === session.id) await pending;
    return save(...args);
  });
  const first = await send(context('text/event-stream'));
  assert.equal(first.kind, 'stream');
  const second = await send({ ...context('text/event-stream'), params: { sessionId: other.id } });
  assert.equal(second.kind, 'stream');
  assert.match(await new Response(second.body).text(), /event: message\n/);
  const foreign = await send({ ...context('text/event-stream'), user: { id: 'someone-else' } });
  assert.equal(foreign.kind, 'stream');
  assert.match(
    await new Response(foreign.body).text(),
    /event: error\ndata: {"code":"SESSION_NOT_FOUND"}/,
  );
  release();
  assert.match(await new Response(first.body).text(), /event: message\n/);
});
