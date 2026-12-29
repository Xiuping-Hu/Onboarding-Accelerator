import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { NextRequest } from 'next/server';
import { NoopLogService } from '../../apps/web/src/server/logService.ts';
import { createAskController } from '../../apps/web/src/server/modules/ask/ask.controller.ts';
import { AskService } from '../../apps/web/src/server/modules/ask/ask.service.ts';
import * as sdk from './dist/index.js';

const { AbortController, Request, Response, URL } = globalThis;
const question = 'Where do I request access?';
const source = { id: 'it', title: 'IT handbook', excerpt: 'Use the portal.' };
const answer = 'Use the portal.';
const segment = { markdown: answer, sourceIds: ['it'] };
const valid = { answer, sources: [source], citationSegments: [segment] };

test('the built SDK round trips the current ask controller and returns only cited evidence', async () => {
  const steps = [];
  const usage = { model: 'fixture', inputTokens: 6, outputTokens: 2, totalTokens: 8 };
  const service = new AskService(
    {
      async retrieve(query, options) {
        steps.push([query, options]);
        const sources = [source, { ...source, id: 'unused' }];
        return { query, sources, knowledgeBaseSources: sources, webSources: [] };
      },
    },
    {
      async answer() {
        steps.push('answer');
        return { kind: 'answered', content: answer, citationSegments: [segment], usage };
      },
    },
    new NoopLogService(),
    async (id) => [id],
  );
  const { ask } = createAskController(service);
  const seen = [];
  const fetch = async (path, init) => {
    const request = new NextRequest(new Request(new URL(path, 'https://sdk.test'), init));
    seen.push({
      path,
      method: request.method,
      credentials: request.credentials,
      redirect: request.redirect,
      accept: request.headers.get('accept'),
      contentType: request.headers.get('content-type'),
      authorization: request.headers.get('authorization'),
      body: await request.clone().json(),
    });
    const result = await ask({
      request,
      user: { id: 'fixture-owner' },
      params: {},
      requestId: 'local',
    });
    return Response.json(result.body, { status: result.status });
  };
  const result = await sdk.askAssistant(
    { question, conversationId: 'c1', webSearchEnabled: false, userId: 'forged', apiKey: 'ignore' },
    { fetch },
  );
  assert.deepEqual(seen, [
    {
      path: '/api/ask',
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      accept: 'application/json',
      contentType: 'application/json',
      authorization: null,
      body: { question, conversationId: 'c1', webSearchEnabled: false },
    },
  ]);
  assert.deepEqual(steps, [
    [question, { webSearchEnabled: false, allowedAccessScopes: ['fixture-owner'] }],
    'answer',
  ]);
  assert.deepEqual(result, { ...valid, sources: [{ ...source, href: '/api/sources/it' }], usage });
  assert.deepEqual(sdk.matchAssistantComponents({ kind: 'ask', response: result }), [
    'text',
    'sources',
    'citations',
  ]);
});

test('accepts a plain safe answer, an uncited paragraph and repeated evidence across paragraphs', async () => {
  const more = { markdown: 'Select Access.', sourceIds: ['it'] };
  for (const body of [
    { answer, sources: [] },
    { answer, sources: [], citationSegments: [] },
    { answer, sources: [], citationSegments: [{ markdown: answer, sourceIds: [] }] },
    { ...valid, answer: 'Use the portal.\n\nSelect Access.', citationSegments: [segment, more] },
  ]) {
    assert.deepEqual(
      await sdk.askAssistant({ question }, { fetch: async () => Response.json(body) }),
      body,
    );
  }
});

test('rejects invalid questions before sending and never replays failures', async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    throw new Error('private network message');
  };
  for (const request of [
    { question: '  ' },
    { question, webSearchEnabled: 'false' },
    { question, conversationId: 42 },
  ]) {
    await assert.rejects(sdk.askAssistant(request, { fetch }), TypeError);
  }
  assert.equal(calls, 0);
  await assert.rejects(
    sdk.askAssistant({ question }, { fetch }),
    (error) => error instanceof sdk.AskError && !error.message.includes('private'),
  );
  assert.equal(calls, 1);
});

test('HTTP failures retain status without exposing the response body or starting login', async () => {
  for (const status of [401, 403, 429, 503]) {
    let calls = 0;
    const fetch = async () => {
      calls++;
      return Response.json({ error: 'private failure' }, { status });
    };
    await assert.rejects(
      sdk.askAssistant({ question }, { fetch }),
      (error) =>
        error instanceof sdk.AskError &&
        error.status === status &&
        !String(error).includes('private'),
    );
    assert.equal(calls, 1);
  }
});

test('rejects malformed or inconsistent answers and citations without retrying', async () => {
  for (const body of [
    null,
    { ...valid, answer: ' ' },
    { ...valid, sources: [null] },
    { ...valid, sources: [source, source] },
    { ...valid, sources: [source, { ...source, id: 'uncited' }] },
    { ...valid, sources: [{ ...source, href: 'javascript:void(0)' }] },
    { ...valid, sources: [{ ...source, href: '//outside.test/' }] },
    { ...valid, sources: [{ ...source, title: 0 }] },
    { ...valid, citationSegments: [] },
    { ...valid, citationSegments: [null] },
    { ...valid, citationSegments: [{ ...segment, sourceIds: ['unknown'] }] },
    { ...valid, citationSegments: [{ ...segment, sourceIds: ['it', 'it'] }] },
    { ...valid, citationSegments: [{ ...segment, markdown: 'private text' }] },
    { ...valid, usage: { model: 'm', inputTokens: -1, outputTokens: 0, totalTokens: 1 } },
  ]) {
    let calls = 0;
    const fetch = async () => {
      calls++;
      return Response.json(body);
    };
    await assert.rejects(sdk.askAssistant({ question }, { fetch }), sdk.AskError);
    assert.equal(calls, 1);
  }
});

test('rejects truncated JSON and non-JSON bodies without leaking content', async () => {
  for (const response of [
    new Response('{"private":', { headers: { 'Content-Type': 'application/json' } }),
    new Response(JSON.stringify(valid), { headers: { 'Content-Type': 'text/event-stream' } }),
  ]) {
    await assert.rejects(
      sdk.askAssistant({ question }, { fetch: async () => response }),
      (error) => error instanceof sdk.AskError && !String(error).includes('private'),
    );
  }
});

test('abort cancels before send and discards a late answer', async () => {
  for (const preAborted of [true, false]) {
    const controller = new AbortController();
    if (preAborted) controller.abort();
    const signals = [];
    const fetch = async (_path, init) => {
      signals.push(init.signal);
      controller.abort();
      return Response.json(valid);
    };
    await assert.rejects(sdk.askAssistant({ question }, { signal: controller.signal, fetch }), {
      name: 'AbortError',
    });
    assert.deepEqual(signals, preAborted ? [] : [controller.signal]);
  }
});

const createdAt = '2026-12-24T10:00:00Z';
const session = {
  id: 'c1',
  title: 'Chat',
  createdAt,
  updatedAt: createdAt,
  revision: 0,
  settings: { webSearchEnabled: false },
  guide: { rootNodeIds: [], nodes: {}, expandedNodeIds: [] },
  chatHistory: [],
};
const request = { sessionId: session.id, message: question, webSearchEnabled: false };
const user = { id: 'u1', createdAt, role: 'user', content: question };
const message = {
  id: 'a1',
  createdAt,
  role: 'assistant',
  content: answer,
  sources: [source],
  citationSegments: [segment],
};
const prior = { ...session, revision: 1, chatHistory: [user, message] };
const reply = { ...message, id: 'a2' };
const redacted = {
  id: 'a1',
  createdAt,
  role: 'assistant',
  content: 'This earlier answer is unavailable.',
  sources: [],
  sourceLinkStatus: 'unavailable',
};
const saved = {
  ...session,
  revision: 2,
  chatHistory: [user, redacted, { ...user, id: 'u2' }, reply],
};

test('component tags follow validated chat evidence, revoked history and local suggestions', async () => {
  const result = await sdk.sendAssistantChat(request, {
    previousSession: prior,
    fetch: postResult('SSE', { message: reply, session: saved, sources: [source] }, []),
  });
  const match = (message) => sdk.matchAssistantComponents({ kind: 'chat', message });
  assert.deepEqual(match(result.message), ['text', 'sources', 'citations']);
  assert.deepEqual(match(result.session.chatHistory[1]), ['unavailable']);
  assert.deepEqual(match({ ...reply, focusStepIds: ['tools'] }), [
    'text',
    'sources',
    'citations',
    'roadmap-focus',
  ]);
  assert.deepEqual(match({ ...reply, citationSegments: undefined }), ['text', 'sources']);
  assert.deepEqual(match({ ...user, roadmapReferences: [{ nodeId: 'tools', title: 'Tools' }] }), [
    'text',
    'roadmap-reference',
  ]);
  assert.deepEqual(match({ ...user, roadmapReferences: [] }), ['text']);
  assert.deepEqual(
    sdk.matchAssistantComponents({
      kind: 'suggestions',
      questions: ['What should I focus on next?', 'Which resources can help me?'],
    }),
    ['suggestions'],
  );
  assert.deepEqual(sdk.matchAssistantComponents({ kind: 'suggestions', questions: [] }), []);
});

test('unavailable and inconsistent evidence never enables source or navigation components', () => {
  for (const value of [
    { ...message, sourceLinkStatus: 'unavailable', focusStepIds: ['private'] },
    { ...message, citationSegments: [{ ...segment, sourceIds: ['missing'] }] },
    { ...message, sources: [{ ...source, href: 'javascript:alert(1)' }] },
    { ...message, sources: [source, source], citationSegments: undefined },
  ]) {
    assert.deepEqual(sdk.matchAssistantComponents({ kind: 'chat', message: value }), [
      'unavailable',
    ]);
  }
  assert.deepEqual(
    sdk.matchAssistantComponents({ kind: 'ask', response: { ...valid, sources: [] } }),
    ['unavailable'],
  );
  assert.deepEqual(sdk.matchAssistantComponents({ kind: 'unknown', html: '<img>' }), [
    'unavailable',
  ]);
});

test('component matching is pure and the ledger retains only per-path counts for registered tags', () => {
  const ledger = sdk.createAssistantComponentLedger([]);
  const ask = { kind: 'ask', response: valid };
  const chat = { kind: 'chat', message };
  assert.deepEqual(ledger.match(chat), ['text']);
  const registration = { tag: 'sources', version: 1 };
  ledger.register([registration]);
  registration.tag = 'unavailable';
  assert.deepEqual(ledger.match(ask), ['text', 'sources']);
  const before = ledger.snapshot();
  assert.deepEqual(before, [{ tag: 'sources', version: 1, askUses: 0, chatUses: 0 }]);
  assert.throws(() => {
    before[0].chatUses = 99;
  }, TypeError);
  assert.throws(() => before.pop(), TypeError);
  ledger.record(ask);
  ledger.record(chat);
  ledger.record({ kind: 'chat', message: redacted });
  assert.deepEqual(ledger.snapshot(), [{ tag: 'sources', version: 1, askUses: 1, chatUses: 1 }]);
  assert.equal(before[0].chatUses, 0);
  ledger.clear();
  assert.deepEqual(ledger.snapshot(), []);
  assert.deepEqual(ledger.match({ kind: 'chat', message: redacted }), ['unavailable']);
  assert.deepEqual(ledger.match({ kind: 'suggestions', questions: ['Welcome'] }), []);
});

test('registration rejects duplicate or conflicting tags atomically and never executes payloads', () => {
  const text = { tag: 'text', version: 1 };
  const ledger = sdk.createAssistantComponentLedger([text]);
  const initial = ledger.snapshot();
  const item = { tag: 'sources', version: 1 };
  let executed = false;
  const run = () => {
    executed = true;
  };
  for (const batch of [
    [item, item],
    [item, text],
    [item, { ...text, version: 2 }],
    [{ ...item, version: 2 }],
    [{ tag: 'dynamic-import', version: 1 }],
    [{ ...item, render: run }],
  ]) {
    assert.throws(() => ledger.register(batch), TypeError);
    assert.deepEqual(ledger.snapshot(), initial);
  }
  const untrusted = {
    ...user,
    content: '<script>private()</script>',
    tag: 'suggestions',
    command: run,
  };
  const standard = sdk.createAssistantComponentLedger();
  for (const unknown of [null, { kind: 'other', command: run }]) {
    assert.deepEqual(standard.match(unknown), ['unavailable']);
    standard.record(unknown);
  }
  assert.ok(standard.snapshot().every((row) => !row.askUses && !row.chatUses));
  const input = { kind: 'chat', message: untrusted };
  assert.deepEqual(standard.match(input), ['text']);
  standard.record(input);
  assert.equal(executed, false);
  assert.doesNotMatch(JSON.stringify(standard.snapshot()), /script|private|command|u1/);
  assert.deepEqual(ledger.snapshot(), initial);
});

function disconnectBeforeSave(read, options = {}) {
  const calls = [];
  const result = sdk.sendAssistantChat(request, {
    // A list entry can include counts omitted from the single-session endpoint.
    previousSession: { ...prior, chatMessageCount: 2, guideNodeCount: 0 },
    ...options,
    fetch: async (path, init) => {
      calls.push({ path, ...init });
      if (init.method === 'POST') {
        return new Response(
          'event: status\ndata: {"status":"processing"}\n\nevent: message\ndata: {',
          {
            headers: { 'Content-Type': 'text/event-stream' },
          },
        );
      }
      return read(calls.length - 1);
    },
  });
  return { calls, result };
}

function fastDelays(t) {
  const delays = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    delays.push(delay);
    return schedule(callback, 0);
  });
  return delays;
}

const turnId = '2bdec361-2f4f-4d72-a20b-39beb9cd50d9';
const otherTurnId = 'a9466f3e-262d-42b2-93a5-9eb2597c7a86';
const statusEvent = 'event: status\ndata: {"status":"processing"}\n\n';

function turn(id) {
  const message = { ...reply, id };
  const session = { ...saved, chatHistory: [...saved.chatHistory.slice(0, -1), message] };
  return { message, sources: message.sources, session };
}

function stream(body, header = turnId) {
  return new Response(body, {
    headers: { 'Content-Type': 'text/event-stream', 'x-assistant-message-id': header },
  });
}

function terminal(body, id = turnId) {
  return `event: message\r\ndata: ${JSON.stringify(body)}\r\nid: ${id}\r\n\r\n`;
}

function receive(response, read = () => turn(turnId).session) {
  const methods = [];
  const updates = [];
  const recovering = [];
  const result = sdk.sendAssistantChat(request, {
    previousSession: prior,
    onHistoryRedacted: (snapshot) => updates.push(snapshot.chatHistory),
    onRecovering: () => recovering.push(true),
    fetch: async (_, init) => {
      methods.push(init.method);
      return init.method === 'POST' ? response : Response.json(read(methods.length - 1));
    },
  });
  return { result, methods, updates, recovering };
}

test('a matching UUID binds the terminal SSE reply while legacy SSE and JSON remain readable', async () => {
  const body = turn(turnId);
  for (const response of [
    stream(statusEvent + terminal(body)),
    new Response('data: ' + JSON.stringify(body) + '\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }),
    Response.json(body),
  ]) {
    const { result, methods, recovering } = receive(response);
    assert.deepEqual(await result, body);
    assert.deepEqual(methods, ['POST']);
    assert.deepEqual(recovering, []);
  }
});

test('a received UUID survives an incomplete frame and all four reads until the matching commit', async (t) => {
  const delays = fastDelays(t);
  const { result, methods, recovering } = receive(
    stream(statusEvent + terminal(turn(turnId)).trimEnd()),
    (read) => (read < 4 ? prior : turn(turnId).session),
  );
  assert.deepEqual((await result).session, turn(turnId).session);
  assert.deepEqual(methods, ['POST', 'GET', 'GET', 'GET', 'GET']);
  assert.deepEqual(delays, [250, 750, 1500]);
  assert.deepEqual(recovering, [true]);
});

test('only the legacy stream can accept a different tab’s identical question after disconnect', async (t) => {
  fastDelays(t);
  const other = turn(otherTurnId).session;
  for (const correlated of [true, false]) {
    const response = correlated
      ? stream(statusEvent)
      : new Response(statusEvent, { headers: { 'Content-Type': 'text/event-stream' } });
    const { result, methods, updates } = receive(response, (read) => (read === 1 ? prior : other));
    if (correlated) {
      await assert.rejects(result, /No confirmed reply/);
      assert.deepEqual(updates, [[user, redacted]]);
    } else {
      assert.deepEqual((await result).session, other);
    }
    assert.deepEqual(methods, ['POST', 'GET', 'GET']);
  }
});

test('invalid, duplicate and non-v4 correlation headers are terminal without recovery', async () => {
  for (const header of [
    '',
    'opaque',
    turnId.replace('-4d72', '-5d72'),
    turnId.replace('-a20b', '-020b'),
    turnId + ', ' + otherTurnId,
  ]) {
    const { result, methods, recovering } = receive(stream(statusEvent, header));
    await assert.rejects(result);
    assert.deepEqual(methods, ['POST']);
    assert.deepEqual(recovering, []);
  }
});

test('conflicting terminal IDs reject without recovery and still apply verified redactions', async () => {
  const body = turn(turnId);
  const other = turn(otherTurnId);
  for (const frame of [
    terminal(body, otherTurnId),
    terminal(other),
    terminal({ ...body, session: other.session }),
    terminal(body).replace(`id: ${turnId}\r\n`, ''),
    `id: ${turnId}\n` + statusEvent + 'event: message\ndata: ' + JSON.stringify(body) + '\n\n',
    `id: ${otherTurnId}\n` + terminal(body),
    terminal({ session: body.session }),
  ]) {
    const { result, methods, recovering, updates } = receive(stream(frame));
    await assert.rejects(result);
    assert.deepEqual(methods, ['POST']);
    assert.deepEqual(recovering, []);
    assert.deepEqual(updates, [[user, redacted]]);
  }
});

test('a complete malformed correlated frame cannot masquerade as a disconnect', async () => {
  for (const frame of [
    `id: ${turnId}\nevent: message\ndata: {\n\n`,
    `event: message\nid: ${otherTurnId}\n\n`,
    'event: error\ndata: {"code":"SESSION_NOT_FOUND"}\n\n',
  ]) {
    const { result, methods, recovering } = receive(stream(statusEvent + frame));
    await assert.rejects(result);
    assert.deepEqual(methods, ['POST']);
    assert.deepEqual(recovering, []);
  }
});

test('a correlation ID cannot be reused from an earlier turn', async () => {
  const previousSession = turn(turnId).session;
  const methods = [];
  await assert.rejects(
    sdk.sendAssistantChat(request, {
      previousSession,
      fetch: async (_, init) => {
        methods.push(init.method);
        return init.method === 'POST' ? stream(statusEvent) : Response.json(previousSession);
      },
    }),
  );
  assert.deepEqual(methods, ['POST']);
});

test('an early SSE disconnect waits for persistence, then returns exactly one authorized turn', async (t) => {
  const delays = fastDelays(t);
  let recovering = 0;
  const { calls, result } = disconnectBeforeSave(
    (read) => Response.json(read < 3 ? prior : saved),
    { onRecovering: () => recovering++ },
  );
  const confirmed = await result;
  assert.equal(recovering, 1);
  assert.deepEqual(confirmed.session, saved);
  assert.deepEqual(confirmed.message, reply);
  assert.deepEqual(confirmed.sources, [source]);
  assert.deepEqual(delays, [250, 750]);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['POST', 'GET', 'GET', 'GET'],
  );
  for (const read of calls.slice(1)) {
    assert.equal(read.path, '/api/sessions/c1');
    assert.equal(read.cache, 'no-store');
    assert.equal(read.credentials, 'same-origin');
    assert.equal(read.redirect, 'error');
    assert.equal(read.body, undefined);
  }
});

test('unchanged history exhausts a finite read budget without replaying the POST', async (t) => {
  const delays = fastDelays(t);
  const { calls, result } = disconnectBeforeSave(() => Response.json(prior));
  await assert.rejects(result, /No confirmed reply/);
  assert.deepEqual(delays, [250, 750, 1500]);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['POST', 'GET', 'GET', 'GET', 'GET'],
  );
});

test('a session list without revisions can pin the first unchanged read before a late save', async (t) => {
  fastDelays(t);
  const previousSession = { ...prior, revision: undefined, chatMessageCount: 2, guideNodeCount: 0 };
  for (const revision of [prior.revision, saved.revision, undefined]) {
    const { calls, result } = disconnectBeforeSave(
      (read) => Response.json(read === 1 ? prior : { ...saved, revision }),
      { previousSession },
    );
    if (revision === saved.revision) assert.deepEqual((await result).session, saved);
    else await assert.rejects(result, /No confirmed reply/);
    assert.deepEqual(
      calls.map((call) => call.method),
      ['POST', 'GET', 'GET'],
    );
  }
  const changed = { ...prior, updatedAt: '2026-12-24T10:01:00Z' };
  const { calls, result } = disconnectBeforeSave(() => Response.json(changed), { previousSession });
  await assert.rejects(result, /No confirmed reply/);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['POST', 'GET'],
  );
});

test('a denied follow-up read stops immediately without revealing the response body', async (t) => {
  fastDelays(t);
  for (const status of [401, 403, 404]) {
    const { calls, result } = disconnectBeforeSave((read) => {
      if (read === 1) return Response.json(prior);
      if (read === 2) return Response.json({ error: 'private text' }, { status });
      return Response.json(saved);
    });
    await assert.rejects(
      result,
      (error) =>
        error instanceof sdk.ChatHttpError &&
        error.response.status === status &&
        !String(error).includes('private text'),
    );
    assert.deepEqual(
      calls.map((call) => call.method),
      ['POST', 'GET', 'GET'],
    );
  }
});

test('changed or revoked history ends recovery before another read can reintroduce it', async (t) => {
  const delays = fastDelays(t);
  for (const changed of [
    { ...prior, chatHistory: [user, redacted] },
    { ...prior, revision: 0 },
    { ...prior, id: 'another-chat' },
    { ...prior, createdAt: '2026-01-01T00:00:00Z' },
    { ...prior, chatHistory: [...prior.chatHistory, { ...user, id: 'u2' }] },
    {
      ...saved,
      chatHistory: [...saved.chatHistory, { ...user, id: 'u3' }, { ...reply, id: 'a3' }],
    },
  ]) {
    const updates = [];
    const { calls, result } = disconnectBeforeSave(
      (read) => Response.json(read === 1 ? changed : saved),
      {
        onHistoryRedacted: (snapshot) => updates.push(snapshot.chatHistory),
      },
    );
    await assert.rejects(result, /No confirmed reply/);
    assert.deepEqual(
      calls.map((call) => call.method),
      ['POST', 'GET'],
    );
    assert.deepEqual(updates, changed.chatHistory[1] === redacted ? [[user, redacted]] : []);
  }
  assert.deepEqual(delays, []);
});

test('aborting during the wait cancels the timer and prevents another session read', async (t) => {
  const controller = new AbortController();
  const timer = t.mock.method(globalThis, 'setTimeout');
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const { calls, result } = disconnectBeforeSave(() => Response.json(prior), {
    signal: controller.signal,
  });
  await Promise.all([
    assert.rejects(result, { name: 'AbortError' }),
    setImmediate().then(() => controller.abort()),
  ]);
  assert.equal(timer.mock.callCount(), 1);
  assert.ok(clear.mock.calls.some((call) => call.arguments[0] === timer.mock.calls[0].result));
  assert.deepEqual(
    calls.map((call) => call.method),
    ['POST', 'GET'],
  );
});

test('a delayed read cannot adopt a replacement session with the same ID and question', async (t) => {
  fastDelays(t);
  const replacement = { ...saved, createdAt: '2026-12-25T00:00:00Z' };
  const updates = [];
  const { calls, result } = disconnectBeforeSave(
    (read) => Response.json(read === 1 ? prior : replacement),
    { onHistoryRedacted: (snapshot) => updates.push(snapshot) },
  );
  await assert.rejects(result, /No confirmed reply/);
  assert.deepEqual(updates, []);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['POST', 'GET', 'GET'],
  );
});

test('a follow-up response arriving after cancellation is discarded', async (t) => {
  fastDelays(t);
  const controller = new AbortController();
  const { calls, result } = disconnectBeforeSave(
    (read) => {
      if (read === 1) return Response.json(prior);
      controller.abort();
      return Response.json(saved);
    },
    { signal: controller.signal },
  );
  await assert.rejects(result, { name: 'AbortError' });
  assert.deepEqual(
    calls.map((call) => call.method),
    ['POST', 'GET', 'GET'],
  );
  assert.ok(calls.every((call) => call.signal === controller.signal));
});

function postResult(mode, body, methods) {
  return async (_path, init) => {
    methods.push(init.method);
    if (init.method === 'GET') return Response.json(body.session);
    if (mode === 'recovery') throw new TypeError('fixture disconnect');
    if (mode === 'JSON') return Response.json(body);
    return new Response('event: message\ndata: ' + JSON.stringify(body) + '\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  };
}

test('a terminal reply for the same question cannot replace a recreated session', async () => {
  for (const mode of ['SSE', 'JSON']) {
    const methods = [];
    const replacement = { ...saved, createdAt: '2026-12-23T00:00:00Z' };
    const body = { message: reply, session: replacement, sources: [source] };
    await assert.rejects(
      sdk.sendAssistantChat(request, {
        previousSession: prior,
        fetch: postResult(mode, body, methods),
      }),
    );
    assert.deepEqual(methods, ['POST']);
  }
});

test('an unconfirmed read drops revoked roadmap labels even when the answer is unchanged', async () => {
  const previousSession = {
    ...prior,
    chatHistory: [
      { ...user, roadmapReferences: [{ nodeId: 'step', title: 'Restricted step' }] },
      { ...message, guideNodeIds: ['step'], focusStepIds: ['step'] },
    ],
  };
  const filtered = {
    ...prior,
    chatHistory: [
      { ...user, roadmapReferences: [] },
      { ...message, guideNodeIds: [], focusStepIds: [] },
    ],
  };
  const updates = [];
  const { calls, result } = disconnectBeforeSave(() => Response.json(filtered), {
    previousSession,
    onHistoryRedacted: (snapshot) => updates.push(snapshot),
  });
  await assert.rejects(result, /No confirmed reply/);
  assert.deepEqual(updates, [filtered]);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['POST', 'GET'],
  );
});

test('one reinstated answer cannot mask another revocation during failed recovery', async () => {
  const nextUser = saved.chatHistory[2];
  const nextRedacted = { ...redacted, id: reply.id };
  const refreshed = { ...saved, chatHistory: [user, message, nextUser, nextRedacted] };
  const updates = [];
  const { calls, result } = disconnectBeforeSave(() => Response.json(refreshed), {
    previousSession: saved,
    onHistoryRedacted: (snapshot) => updates.push(snapshot.chatHistory),
  });
  await assert.rejects(result, /No confirmed reply/);
  assert.deepEqual(updates, [[user, redacted, nextUser, nextRedacted]]);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['POST', 'GET'],
  );
});

for (const mode of ['SSE', 'JSON', 'recovery']) {
  test(
    mode + ' synchronizes a confirmed turn when the server redacts an earlier answer',
    async () => {
      const methods = [];
      const result = await sdk.sendAssistantChat(request, {
        previousSession: prior,
        fetch: postResult(mode, { message: reply, session: saved, sources: [source] }, methods),
      });
      assert.deepEqual(result.session, saved);
      assert.deepEqual(methods, mode === 'recovery' ? ['POST', 'GET'] : ['POST']);
    },
  );
  test(mode + ' rejects inconsistent citations, identity changes and fake redactions', async () => {
    const invalid = [
      { ...reply, citationSegments: [{ markdown: answer, sourceIds: ['absent'] }] },
      { ...reply, citationSegments: [{ markdown: 'Other text', sourceIds: ['it'] }] },
      { ...reply, sources: [{ ...source, href: 'javascript:void(0)' }] },
      { ...reply, sources: [source, source] },
      { ...reply, id: 'a1' },
    ];
    const cases = invalid.map((item) => ({
      message: item,
      session: { ...saved, chatHistory: [user, message, { ...user, id: 'u2' }, item] },
      sources: item.sources,
    }));
    for (const changed of [
      { ...redacted, content: 'Private body' },
      { ...redacted, sources: [source] },
      { ...redacted, citationSegments: [segment] },
      { ...redacted, id: 'other' },
      { ...redacted, createdAt: '2026-05-03T00:00:00Z' },
      {
        ...message,
        content: 'Changed',
        citationSegments: [{ markdown: 'Changed', sourceIds: ['it'] }],
      },
    ])
      cases.push({
        message: reply,
        session: { ...saved, chatHistory: [user, changed, ...saved.chatHistory.slice(2)] },
        sources: [source],
      });
    cases.push({ message: reply, session: { ...saved, id: 'other' }, sources: [source] });
    cases.push({
      message: reply,
      session: {
        ...saved,
        chatHistory: [user, message, { ...user, id: 'u2', content: 'Another?' }, reply],
      },
      sources: [source],
    });
    for (const body of cases) {
      const methods = [];
      await assert.rejects(
        sdk.sendAssistantChat(request, {
          previousSession: prior,
          fetch: postResult(mode, body, methods),
        }),
      );
      assert.equal(methods.filter((method) => method === 'POST').length, 1);
    }
  });
}
test('the reply envelope cannot substitute a different message or source for the saved answer', async () => {
  for (const mode of ['SSE', 'JSON']) {
    for (const body of [
      { message: { ...reply, id: 'unknown' }, session: saved, sources: [source] },
      { message: reply, session: saved, sources: [{ ...source, title: 'Other' }] },
      {
        message: { ...reply, sources: [{ ...source, title: 'Other' }] },
        session: saved,
        sources: [{ ...source, title: 'Other' }],
      },
    ]) {
      await assert.rejects(
        sdk.sendAssistantChat(request, {
          previousSession: prior,
          fetch: postResult(mode, body, []),
        }),
      );
    }
  }
});

test('a conflicting POST cannot restore revoked content through a second, stale snapshot', async () => {
  const methods = [];
  const updates = [];
  const fetch = async (_path, init) => {
    methods.push(init.method);
    if (init.method === 'GET')
      return Response.json({
        ...saved,
        chatHistory: [user, message, ...saved.chatHistory.slice(2)],
      });
    return Response.json({
      message: reply,
      sources: [source],
      session: {
        ...saved,
        chatHistory: [
          user,
          redacted,
          { ...user, id: 'u2', content: 'A different question' },
          reply,
        ],
      },
    });
  };
  await assert.rejects(
    sdk.sendAssistantChat(request, {
      previousSession: prior,
      fetch,
      onHistoryRedacted: (session) => updates.push(session.chatHistory),
    }),
  );
  assert.deepEqual(methods, ['POST']);
  assert.deepEqual(updates, [[user, redacted]]);
});

test('the browser bundle keeps chat and the streaming decoder usable', async () => {
  const chat = await sdk.sendAssistantChat(request, {
    fetch: async () => Response.json({ message, session: prior, sources: [source] }),
  });
  assert.deepEqual(chat.message, message);
  const events = [];
  for await (const event of sdk.decodeEventStream(new Response('data: 📖\r\n\r\n').body)) {
    events.push(event.data);
  }
  assert.deepEqual(events, ['📖']);
});
