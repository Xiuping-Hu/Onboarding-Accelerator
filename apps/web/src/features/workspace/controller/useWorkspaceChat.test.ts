import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import React from 'react';
import { JSDOM } from 'jsdom';
import type { OnboardingSession } from '@onboarding/shared';
import { ASSISTANT_FAILURE_RESPONSE } from '@/lib/assistantResponsePolicy';
import {
  initialWorkspaceSessionState,
  workspaceSessionReducer,
  type WorkspaceSessionAction,
  type WorkspaceSessionState,
} from './workspaceSessionReducer';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://onboarding.test/workspace',
});
installDomGlobals(dom.window);

const { act, cleanup, renderHook } = await import('@testing-library/react');
const { useWorkspaceChat } = await import('./useWorkspaceChat');
const originalFetch = globalThis.fetch;

after(() => dom.window.close());

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

const now = '2026-12-24T10:00:00.000Z';
const session: OnboardingSession = {
  id: 'session-1',
  title: 'Chat 1',
  settings: { webSearchEnabled: false },
  chatHistory: [],
  createdAt: now,
  updatedAt: now,
  guide: { rootNodeIds: [], nodes: {}, expandedNodeIds: [] },
};

function renderChat(initialSession = session) {
  const effects: unknown[] = [];
  const rendered = renderHook(() => {
    const [state, dispatch] = React.useReducer(
      workspaceSessionReducer,
      initialWorkspaceSessionState,
      (initial) =>
        workspaceSessionReducer(initial, { type: 'bootstrapped', sessions: [initialSession] }),
    );
    const chat = useWorkspaceChat({
      state,
      dispatch,
      clearApiError() {},
      clearReference() {},
      focusFromChat: (ids, sessionId) => effects.push([ids, sessionId]),
      referencedStep: null,
    });
    return { ...chat, state, dispatch, messages: state.messagesBySessionId[session.id] };
  });
  return { ...rendered, effects };
}

function delayedReads() {
  const calls: string[] = [];
  const reads: { resolve: (response: Response) => void; signal?: AbortSignal | null }[] = [];
  globalThis.fetch = async (_path, init) => {
    calls.push(init!.method!);
    if (init?.method === 'POST') throw new TypeError('Stream interrupted');
    // A response may already be in transit when its abort signal is raised.
    return new Promise<Response>((resolve) => reads.push({ resolve, signal: init?.signal }));
  };
  return { calls, reads };
}

function savedTurn(question: string, answer: string, revision = 1): OnboardingSession {
  return {
    ...session,
    revision,
    chatHistory: [
      { role: 'user', id: 'user-' + revision, content: question, createdAt: now },
      {
        role: 'assistant',
        id: 'answer-' + revision,
        content: answer,
        createdAt: now,
        sources: [],
        focusStepIds: ['old-step'],
      },
    ],
  };
}

for (const status of [200, 404]) {
  void test(
    'a superseded GET (' + status + ') cannot undo a newer snapshot with the same session ID',
    async () => {
      const { calls, reads } = delayedReads();
      const { result, effects } = renderChat(session);
      let old!: Promise<void>;
      await act(async () => {
        old = result.current.sendWorkspaceMessage('Old?');
      });
      const newer =
        status === 200 ? { ...session, revision: 2 } : savedTurn('New?', 'New visible reply', 2);
      act(() => result.current.dispatch({ type: 'session-updated', session: newer }));
      await act(async () => {
        reads[0]!.resolve(
          status === 200
            ? Response.json(savedTurn('Old?', 'Previously private'))
            : Response.json({}, { status }),
        );
        await old;
      });
      assert.deepEqual(result.current.state.sessions, [newer]);
      assert.deepEqual(result.current.messages, newer.chatHistory);
      assert.deepEqual(result.current.state.runningSessionIds, []);
      assert.deepEqual(calls, ['POST', 'GET']);
      assert.deepEqual(effects, []);
      assert.equal(reads[0]?.signal?.aborted, true);
    },
  );
}

void test('a reused chat ID can send before the deleted chat’s delayed GET settles', async () => {
  const { calls, reads } = delayedReads();
  const { result } = renderChat();
  const dispatch = result.current.dispatch;
  act(() => dispatch({ type: 'bootstrapped', sessions: [session, { ...session, id: 'second' }] }));
  let old!: Promise<void>;
  await act(async () => {
    old = result.current.sendWorkspaceMessage('Old?');
  });
  const replacement = { ...session, title: 'New chat' };
  act(() => {
    dispatch({ type: 'delete-finished', sessionId: session.id });
    dispatch({ type: 'session-created', session: replacement });
  });
  let next!: Promise<void>;
  await act(async () => {
    next = result.current.sendWorkspaceMessage('Current?');
  });
  assert.deepEqual(calls, ['POST', 'GET', 'POST', 'GET']);
  await act(async () => {
    reads[0]!.resolve(Response.json(savedTurn('Old?', 'Previously private')));
    await old;
  });
  assert.deepEqual(result.current.state.runningSessionIds, [session.id]);
  assert.doesNotMatch(JSON.stringify(result.current.state), /Previously private/);
  await act(async () => {
    void result.current.sendWorkspaceMessage('Duplicate');
  });
  assert.deepEqual(calls, ['POST', 'GET', 'POST', 'GET']);
  const confirmed = { ...savedTurn('Current?', 'Current answer'), title: replacement.title };
  await act(async () => {
    reads[1]!.resolve(Response.json(confirmed));
    await next;
  });
  assert.deepEqual(result.current.messages, confirmed.chatHistory);
  assert.deepEqual(result.current.state.runningSessionIds, []);
});

void test('a batched update supersedes a GET even if both finish before the next render', async () => {
  const { reads } = delayedReads();
  const { result, effects } = renderChat();
  let old!: Promise<void>;
  await act(async () => {
    old = result.current.sendWorkspaceMessage('Old?');
  });
  const clean = { ...session };
  await act(async () => {
    result.current.dispatch({ type: 'bootstrapped', sessions: [clean] });
    reads[0]!.resolve(Response.json(savedTurn('Old?', 'Previously private')));
    await old;
  });
  assert.deepEqual(result.current.state.sessions, [clean]);
  assert.deepEqual(result.current.messages, []);
  assert.deepEqual(result.current.state.runningSessionIds, []);
  assert.deepEqual(effects, []);
});

void test('a lost POST reply shows recovery, then replaces the optimistic turn exactly once', async () => {
  const sources = [{ id: 'kb', title: 'Guide', excerpt: 'Start here' }];
  const confirmed: OnboardingSession = {
    ...session,
    chatHistory: [
      { id: 'question', role: 'user', content: 'Where?', createdAt: now },
      {
        id: 'answer',
        role: 'assistant',
        content: 'In the guide.',
        sources,
        citationSegments: [{ markdown: 'In the guide.', sourceIds: ['kb'] }],
        focusStepIds: ['step'],
        createdAt: now,
      },
    ],
  };
  const methods: string[] = [];
  let resolveGet!: (response: Response) => void;
  const pendingGet = new Promise<Response>((resolve) => {
    resolveGet = resolve;
  });
  globalThis.fetch = async (_path, init) => {
    methods.push(init!.method!);
    if (init?.method === 'POST') throw new TypeError('private network details');
    return pendingGet;
  };
  const { result, effects } = renderChat();
  let send!: Promise<unknown>;
  await act(async () => {
    send = Promise.all([
      result.current.sendWorkspaceMessage(' Where? '),
      result.current.sendWorkspaceMessage('Where?'),
    ]);
  });
  assert.deepEqual(methods, ['POST', 'GET']);
  assert.deepEqual(result.current.state.runningSessionIds, [session.id]);
  assert.match(result.current.messages?.at(-1)?.content ?? '', /checking.*saved reply/i);
  assert.doesNotMatch(JSON.stringify(result.current.messages), /private network/);
  assert.deepEqual(effects, []);
  await act(async () => {
    resolveGet(Response.json(confirmed));
    await send;
  });
  assert.deepEqual(result.current.messages, confirmed.chatHistory);
  assert.deepEqual(result.current.state.sessions, [confirmed]);
  assert.deepEqual(result.current.state.runningSessionIds, []);
  assert.deepEqual(result.current.messages?.[1]?.sources, sources);
  assert.deepEqual(effects, [[['step'], session.id]]);
  assert.deepEqual(methods, ['POST', 'GET']);
});

void test('an unconfirmed turn still removes prior revoked text, evidence and links from display and session state', async () => {
  const before: OnboardingSession = {
    ...session,
    revision: 1,
    chatHistory: [
      { id: 'u1', role: 'user', createdAt: now, content: 'Where?' },
      {
        id: 'a1',
        role: 'assistant',
        createdAt: now,
        content: 'Restricted answer',
        sources: [
          { id: 'kb', title: 'Restricted', excerpt: 'Restricted excerpt', href: '/api/sources/kb' },
        ],
        citationSegments: [{ markdown: 'Restricted answer', sourceIds: ['kb'] }],
      },
    ],
  };
  const refreshed = {
    ...before,
    chatHistory: [
      before.chatHistory[0],
      {
        id: 'a1',
        role: 'assistant',
        createdAt: now,
        content: 'This earlier answer is unavailable.',
        sources: [],
        sourceLinkStatus: 'unavailable',
      },
    ],
  };
  const methods: string[] = [];
  globalThis.fetch = async (_path, init) => {
    methods.push(init!.method!);
    if (init?.method === 'POST') throw new TypeError('connection lost');
    return Response.json(refreshed);
  };
  const { result, effects } = renderChat(before);
  await act(async () => result.current.sendWorkspaceMessage('Next?'));
  assert.deepEqual(methods, ['POST', 'GET']);
  assert.deepEqual(result.current.state.sessions, [refreshed]);
  assert.doesNotMatch(JSON.stringify(result.current.state), /Restricted|\/api\/sources/u);
  assert.deepEqual(result.current.messages?.slice(0, 2), refreshed.chatHistory);
  assert.equal(result.current.messages?.at(-1)?.content, ASSISTANT_FAILURE_RESPONSE);
  assert.deepEqual(effects, []);
});

void test('an unconfirmed reply removes the temporary status and shows only safe retry copy', async () => {
  const methods: string[] = [];
  globalThis.fetch = async (_path, init) => {
    methods.push(init!.method!);
    if (init?.method === 'POST') {
      return new Response('data: {"content":"private fragment"}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return Response.json(session);
  };
  const { result, effects } = renderChat();
  await act(async () => result.current.sendWorkspaceMessage('Where?'));
  assert.deepEqual(methods, ['POST', 'GET']);
  assert.deepEqual(
    result.current.messages?.map(({ content }) => content),
    ['Where?', ASSISTANT_FAILURE_RESPONSE],
  );
  assert.deepEqual(result.current.state.sessions, [session]);
  assert.deepEqual(result.current.state.runningSessionIds, []);
  assert.deepEqual(effects, []);
});

void test('unmount cancels an in-flight chat without reading history or applying late effects', async () => {
  let signal: AbortSignal | null | undefined;
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const methods: string[] = [];
  globalThis.fetch = async (_path, init) => {
    methods.push(init!.method!);
    signal = init?.signal;
    return pending;
  };
  const { result, effects, unmount } = renderChat();
  let sent!: Promise<void>;
  act(() => {
    sent = result.current.sendWorkspaceMessage('Where?');
  });
  unmount();
  finish(
    Response.json({
      message: { id: 'a', role: 'assistant', content: 'Late', createdAt: now },
      sources: [],
    }),
  );
  await sent;
  assert.equal(signal?.aborted, true);
  assert.deepEqual(methods, ['POST']);
  assert.deepEqual(effects, []);
});

void test('renders only the fixed safe response when chat transport fails', async () => {
  const actions: WorkspaceSessionAction[] = [];
  const state: WorkspaceSessionState = {
    sessions: [],
    activeSessionId: 'session-1',
    guideSessionId: 'session-1',
    messagesBySessionId: { 'session-1': [] },
    runningSessionIds: [],
    deletingSessionId: null,
    deleteError: null,
  };

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        error: 'OpenAI provider rejected secret credential sk-private',
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

  const rendered = renderHook(() =>
    useWorkspaceChat({
      clearApiError: () => undefined,
      clearReference: () => undefined,
      dispatch: (action) => actions.push(action),
      focusFromChat: () => undefined,
      referencedStep: null,
      state,
    }),
  );

  await act(async () => rendered.result.current.sendWorkspaceMessage('Where is the handbook?'));

  const appended = actions.filter(
    (action): action is Extract<WorkspaceSessionAction, { type: 'message-appended' }> =>
      action.type === 'message-appended',
  );
  const assistantMessage = appended.find(({ message }) => message.role === 'assistant')?.message;

  assert.equal(assistantMessage?.content, ASSISTANT_FAILURE_RESPONSE);
  assert.doesNotMatch(assistantMessage?.content ?? '', /OpenAI|credential|sk-private/u);
  assert.deepEqual(assistantMessage?.sources ?? [], []);
  assert.equal(actions.at(-1)?.type, 'run-finished');
});

function installDomGlobals(window: JSDOM['window']): void {
  const globalObject = globalThis as typeof globalThis & Record<string, unknown>;
  for (const key of [
    'document',
    'navigator',
    'Node',
    'Element',
    'HTMLElement',
    'MutationObserver',
    'Event',
  ]) {
    Object.defineProperty(globalObject, key, {
      configurable: true,
      value: window[key as keyof typeof window],
      writable: true,
    });
  }
  Object.defineProperty(globalObject, 'window', {
    configurable: true,
    value: window,
    writable: true,
  });
  globalObject.IS_REACT_ACT_ENVIRONMENT = true;
  globalObject.React = React;
}
