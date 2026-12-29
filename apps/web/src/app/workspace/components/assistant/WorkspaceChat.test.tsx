import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import type { OnboardingSession } from '@onboarding/shared';
import { ASSISTANT_FAILURE_RESPONSE } from '@/lib/assistantResponsePolicy';
import React from 'react';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body></body>', {
  url: 'https://workspace.test/workspace',
  pretendToBeVisual: true,
});
const browser = dom.window;
for (const key of [
  'window',
  'self',
  'document',
  'navigator',
  'Node',
  'NodeFilter',
  'Element',
  'HTMLElement',
  'HTMLAnchorElement',
  'HTMLButtonElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'MutationObserver',
  'DOMRect',
  'Event',
  'CustomEvent',
  'FocusEvent',
  'KeyboardEvent',
  'MouseEvent',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: browser[key],
  });
}
Object.assign(globalThis, {
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  MessageChannel: class {
    port1 = { onmessage: () => {} };
    port2 = { postMessage: () => queueMicrotask(() => this.port1.onmessage()) };
  },
});
Object.assign(browser.HTMLElement.prototype, {
  scrollIntoView() {},
  scrollTo() {},
  hasPointerCapture() {
    return false;
  },
  setPointerCapture() {},
  releasePointerCapture() {},
});
browser.matchMedia = (media) => ({
  media,
  matches: media.includes('reduced-motion'),
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {
    return false;
  },
});

const { act, cleanup, render, renderHook, screen, waitFor } =
  await import('@testing-library/react');
const userEvent = (await import('@testing-library/user-event')).default;
const { PathnameContext } =
  await import('next/dist/shared/lib/hooks-client-context.shared-runtime.js');
const { AppRouterContext } =
  await import('next/dist/shared/lib/app-router-context.shared-runtime.js');
const { WorkspaceShell } = await import('../WorkspaceShell');
const { useWorkspaceRoute } = await import('../WorkspaceRouteContext');
const { useAssistantTypingMessage } = await import('./useAssistantTypingMessage');

function RouteSources() {
  return (
    <output data-testid="route-sources" hidden>
      {JSON.stringify(useWorkspaceRoute().sources)}
    </output>
  );
}
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  browser.history.replaceState(null, '', '/workspace');
});
after(() => browser.close());

const createdAt = '2026-12-26T10:00:00.000Z';

void test('replacing a rendered message with a redaction discards the old preview in the same turn', () => {
  const reply = {
    id: 'same-turn',
    role: 'assistant' as const,
    createdAt,
    content: 'A private passage',
    sources: [{ id: 'source-x', title: 'Employee guide', excerpt: 'Private excerpt' }],
    focusStepIds: ['restricted-node'],
  };
  const { result, rerender } = renderHook(
    (history: OnboardingSession['chatHistory']) => useAssistantTypingMessage(history, false),
    { initialProps: [reply] as OnboardingSession['chatHistory'] },
  );
  assert.equal(result.current.messageById.get(reply.id)?.content, reply.content);
  rerender([{ ...reply, sourceLinkStatus: 'unavailable' }]);
  const cleared = result.current.messageById.get(reply.id);
  assert.equal(cleared?.sourceLinkStatus, 'unavailable');
  assert.doesNotMatch(JSON.stringify(cleared), /Private|passage|Employee guide|restricted-node/);
});

const first: OnboardingSession = {
  id: 'first',
  title: 'First chat',
  createdAt,
  updatedAt: createdAt,
  chatHistory: [],
  settings: { webSearchEnabled: false },
  guide: {
    rootNodeIds: ['tools'],
    expandedNodeIds: [],
    nodes: {
      tools: {
        id: 'tools',
        title: 'Access tools',
        summary: 'Request access',
        createdAt,
        updatedAt: createdAt,
        depth: 0,
        status: 'generated',
        children: [],
        sources: [],
        canExpand: false,
        maxDepth: 1,
      },
    },
  },
};
const second: OnboardingSession = {
  ...first,
  id: 'second',
  title: 'Second chat',
  guide: { rootNodeIds: [], expandedNodeIds: [], nodes: {} },
};
const input = () =>
  screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message the onboarding assistant' });
const selectTab = (name: string) => screen.getByRole('tab', { name });

async function openChat(...recovery: Promise<Response>[]) {
  const posts: { path: string; body: unknown }[] = [];
  const reads: string[] = [];
  globalThis.fetch = async (path, init) => {
    const url = String(path);
    if (url === '/api/sessions') return Response.json({ sessions: [first, second] });
    if (url === '/api/onboarding')
      return Response.json({
        status: 'empty',
        message: 'Empty',
        newestUnreadNotice: null,
        unreadNoticeCount: 0,
      });
    if (url === '/api/sessions/first/guide/root')
      return Response.json({ session: first, sources: [], knowledgeMapEnabled: true });
    if (url.endsWith('/chat') && init?.method === 'POST') {
      posts.push({ path: url, body: JSON.parse(String(init.body)) });
      return new Response('event: status\ndata: {"status":"processing"}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    reads.push(url);
    if ((url === '/api/sessions/first' || url === '/api/sessions/second') && recovery.length)
      return recovery.shift()!;
    return Response.json({}, { status: 404 });
  };
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
  const user = userEvent.setup({ document: browser.document });
  render(
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/workspace">
        <WorkspaceShell
          account={{ userId: 'fixture' }}
          isSigningOut={false}
          logoutError={null}
          onLogout={() => {}}
        >
          <RouteSources />
        </WorkspaceShell>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>,
  );
  await screen.findByRole('tab', { name: 'First chat' });
  return { user, posts, reads };
}

void test('reduced motion never collapses a new reply into an empty typing frame', (t) => {
  const reply = { role: 'assistant' as const, id: 'a1', content: 'Checklist complete.', createdAt };
  const { result, rerender } = renderHook(
    ({ messages, running }) => useAssistantTypingMessage(messages, running),
    { initialProps: { messages: first.chatHistory, running: true } },
  );
  rerender({ messages: [reply], running: false });
  assert.equal(result.current.typingMessageId, null);
  assert.equal(result.current.messageById.get(reply.id)?.content, reply.content);

  const matchMedia = browser.matchMedia;
  t.mock.method(browser, 'matchMedia', (query: string) => ({
    ...matchMedia(query),
    matches: false,
  }));
  rerender({ messages: [reply], running: true });
  rerender({ messages: [reply, { ...reply, id: 'a2' }], running: false });
  assert.equal(result.current.typingMessageId, 'a2');
});

void test('pasted multiline text is editable, isolated from other chats and submitted once as text', async () => {
  const { user, posts } = await openChat();
  const text = 'First line\n中文 **draft** <b>literal</b>';
  await user.click(input());
  await user.paste(text);
  input().select();
  const clipboard = await user.cut();
  assert.ok(clipboard);
  clipboard.setData('text/html', '<b>HTML from clipboard</b>');
  await user.paste(clipboard);
  assert.equal(input().value, text);
  assert.equal(posts.length, 0);
  await user.click(selectTab('Second chat'));
  assert.equal(input().value, '');
  await user.click(input());
  await user.paste('Second private draft');
  await user.click(selectTab('First chat'));
  assert.equal(input().value, text);
  await user.click(input());
  await user.keyboard('{Enter}');
  await waitFor(() => assert.equal(posts.length, 1));
  await user.click(selectTab('Second chat'));
  assert.equal(input().value, 'Second private draft');
  await user.click(selectTab('First chat'));
  assert.equal(input().value, '');
  assert.deepEqual(posts, [
    { path: '/api/sessions/first/chat', body: { message: text, webSearchEnabled: false } },
  ]);
});

void test('an imported preview belongs only to the chat in which it was received', async () => {
  browser.history.replaceState(null, '', '/workspace#onboarding-draft=Private%20draft');
  const { user, posts } = await openChat();
  await screen.findByRole('region', { name: 'Imported draft' });
  await user.click(selectTab('Second chat'));
  assert.equal(document.body.textContent?.includes('Private draft'), false);
  assert.equal(input().value, '');
  await user.click(selectTab('First chat'));
  await user.click(screen.getByRole('button', { name: 'Use draft' }));
  assert.equal(input().value, 'Private draft');
  await user.click(selectTab('Second chat'));
  assert.equal(input().value, '');
  await user.click(selectTab('First chat'));
  assert.equal(input().value, 'Private draft');
  assert.equal(screen.queryByRole('region', { name: 'Imported draft' }), null);
  assert.deepEqual(posts, []);
});

const suggestion = 'What should I focus on next?';
const saved: OnboardingSession = {
  ...first,
  chatHistory: [
    { role: 'user', id: 'u', content: suggestion, createdAt },
    {
      role: 'assistant',
      id: 'a',
      content: '**Recovered**',
      createdAt,
      sources: [],
      focusStepIds: ['tools'],
    },
  ],
};

void test('a recovered answer and its selected reference never leak into the next chat', async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const { user, posts, reads } = await openChat(pending);
  const button = screen.getByRole<HTMLButtonElement>('button', { name: suggestion });
  await user.dblClick(button);
  assert.equal(button.disabled, true);
  assert.equal(posts.length, 1);
  assert.deepEqual(reads, ['/api/sessions/first']);
  finish(Response.json(saved));
  assert.equal((await screen.findByText('Recovered')).tagName, 'STRONG');
  await user.click(
    await screen.findByRole('button', { name: /Reference selected node: Access tools/ }),
  );
  assert.ok(screen.getByRole('button', { name: 'Remove Access tools reference' }));
  await user.click(selectTab('Second chat'));
  assert.equal(document.body.textContent?.includes('Recovered'), false);
  const showsReference = document.body.textContent?.includes('Access tools');
  await user.click(screen.getByRole('button', { name: suggestion }));
  await waitFor(() => assert.equal(posts.length, 2));
  assert.deepEqual(posts[1], {
    path: '/api/sessions/second/chat',
    body: { message: suggestion, webSearchEnabled: false },
  });
  assert.equal(showsReference, false);
});

void test('a new confirmed answer without a roadmap focus clears the prior reference suggestion', async () => {
  const next = 'Which resources can help me?';
  const { user, posts } = await openChat(
    Promise.resolve(Response.json(saved)),
    Promise.resolve(
      Response.json({
        ...saved,
        chatHistory: [
          ...saved.chatHistory,
          { role: 'user', id: 'u2', content: next, createdAt },
          { role: 'assistant', id: 'a2', content: 'Next answer', createdAt, sources: [] },
        ],
      }),
    ),
  );
  await user.click(screen.getByRole('button', { name: suggestion }));
  await screen.findByRole('button', { name: /Reference selected node: Access tools/ });
  await user.click(screen.getByRole('button', { name: next }));
  await screen.findByText('Next answer');
  assert.equal(posts.length, 2);
  assert.equal(document.body.textContent?.includes('Access tools'), false);
});

void test('removing and reattaching a step includes it only in the chosen turn', async () => {
  const { user, posts } = await openChat(Promise.resolve(Response.json(saved)));
  const next = 'Which resources can help me?';
  const add = { name: /Reference selected node: Access tools/ };
  await user.click(screen.getByRole('button', { name: suggestion }));
  await user.click(await screen.findByRole('button', add));
  await user.click(screen.getByRole('button', { name: 'Remove Access tools reference' }));
  await user.click(screen.getByRole('button', add));
  await user.click(screen.getByRole('button', { name: next }));
  await screen.findByText(ASSISTANT_FAILURE_RESPONSE);
  assert.equal(screen.queryByRole('button', add), null);
  await user.click(screen.getByRole('button', { name: suggestion }));
  assert.deepEqual(
    posts.map((post) => post.body),
    [
      { message: suggestion, webSearchEnabled: false },
      { message: next, webSearchEnabled: false, referencedNodeId: 'tools' },
      { message: suggestion, webSearchEnabled: false },
    ],
  );
});

void test('an unconfirmed later turn cannot keep offering the previous reference', async () => {
  const { user, posts, reads } = await openChat(Promise.resolve(Response.json(saved)));
  await user.click(screen.getByRole('button', { name: suggestion }));
  await screen.findByRole('button', { name: /Reference selected node: Access tools/ });
  await user.click(screen.getByRole('button', { name: 'Which resources can help me?' }));
  await screen.findByText(ASSISTANT_FAILURE_RESPONSE);
  assert.equal(posts.length, 2);
  assert.deepEqual(reads, ['/api/sessions/first', '/api/sessions/first']);
  assert.equal(document.body.textContent?.includes('Access tools'), false);
});

void test('a background recovery leaves the active draft and controls alone', async () => {
  let finish!: (response: Response) => void;
  const { user, posts, reads } = await openChat(
    new Promise<Response>((resolve) => {
      finish = resolve;
    }),
  );
  await user.click(screen.getByRole('button', { name: suggestion }));
  await user.click(selectTab('Second chat'));
  await user.click(input());
  await user.paste('Editing here');
  await act(async () => finish(Response.json(saved)));
  assert.equal(input().value, 'Editing here');
  assert.equal(document.body.textContent?.includes('Recovered'), false);
  assert.equal(document.body.textContent?.includes('Access tools'), false);
  await user.click(selectTab('First chat'));
  await screen.findByText('Recovered');
  assert.equal(posts.length, 1);
  assert.deepEqual(reads, ['/api/sessions/first']);
});

void test('a background denial removes only that chat’s cached messages and citations', async () => {
  function confirmed(chat: OnboardingSession, label: string) {
    const source = {
      id: label,
      title: label,
      excerpt: label + ' excerpt',
      href: '/api/sources/' + label,
    };
    return Response.json({
      ...chat,
      chatHistory: [
        { id: 'u-' + label, role: 'user', content: suggestion, createdAt },
        {
          id: 'a-' + label,
          role: 'assistant',
          content: label + ' answer',
          createdAt,
          sources: [source],
          citationSegments: [{ markdown: label + ' answer', sourceIds: [label] }],
          focusStepIds: ['tools'],
        },
      ],
    });
  }
  let deny!: (response: Response) => void;
  const { user, posts, reads } = await openChat(
    Promise.resolve(confirmed(first, 'PrivateA')),
    new Promise<Response>((resolve) => {
      deny = resolve;
    }),
    Promise.resolve(confirmed(second, 'VisibleB')),
  );
  const choose = () => user.click(screen.getByRole('button', { name: suggestion }));
  const cached = () => screen.getByTestId('route-sources').textContent ?? '';
  await choose();
  await screen.findByText('PrivateA answer');
  assert.match(cached(), /PrivateA excerpt/);
  await choose();
  await user.click(selectTab('Second chat'));
  await choose();
  await screen.findByText('VisibleB answer');
  await user.click(screen.getByRole('button', { name: /Reference selected node: Access tools/ }));
  await user.click(input());
  await user.paste('B draft');
  await act(async () => deny(Response.json({ error: 'Denied' }, { status: 403 })));
  assert.ok(screen.getByText('VisibleB answer'));
  assert.ok(screen.getByRole('button', { name: 'Remove Access tools reference' }));
  assert.equal(input().value, 'B draft');
  assert.match(cached(), /VisibleB excerpt/);
  const bSources = cached();
  await user.click(selectTab('First chat'));
  assert.ok(screen.getByText(ASSISTANT_FAILURE_RESPONSE));
  assert.equal(screen.queryByText('PrivateA answer'), null);
  assert.doesNotMatch(cached(), /PrivateA|VisibleB/);
  assert.doesNotMatch(bSources, /PrivateA/);
  await user.click(selectTab('Second chat'));
  assert.ok(screen.getByText('VisibleB answer'));
  assert.equal(input().value, 'B draft');
  assert.equal(posts.length, 3);
  assert.deepEqual(reads, ['/api/sessions/first', '/api/sessions/first', '/api/sessions/second']);
});
