import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import React from 'react';
import { JSDOM } from 'jsdom';
import { ASSISTANT_FAILURE_RESPONSE } from '@/lib/assistantResponsePolicy';
import type { WorkspaceSessionAction, WorkspaceSessionState } from './workspaceSessionReducer';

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
      mergeChatSources: () => undefined,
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
