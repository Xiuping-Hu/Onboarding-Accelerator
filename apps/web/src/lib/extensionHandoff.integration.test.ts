import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import type { waitFor as waitForDom } from '@testing-library/react';
import { JSDOM } from 'jsdom';
import React, { createElement } from 'react';

const extension = new URL('../../../../extension/src/', import.meta.url);

// Exercise the popup itself, starting from a DOM Range. No prebuilt hash or draft argument.
void test('a selected UTF-8 passage survives popup reopen and reaches chat once, only after approval', async (t) => {
  const { WORKSPACE } = (await import(new URL('draft.js', extension).href)) as {
    WORKSPACE: string;
  };
  const site = new JSDOM('<body></body>', { url: WORKSPACE, pretendToBeVisual: true }).window;
  const article = new JSDOM('<p></p>', { url: 'https://fixture.invalid/guide' }).window;
  const template = new JSDOM(await readFile(new URL('popup.html', extension), 'utf8')).window;
  const originalFetch = globalThis.fetch;
  installDom(site);
  const { input, user, posts, unexpected, screen, waitFor, cleanup } = await renderWorkspace();
  const { reopen, button, select } = popupBridge(site, article, template, waitFor);
  t.after(() => {
    cleanup();
    Reflect.deleteProperty(globalThis, 'chrome');
    globalThis.fetch = originalFetch;
    for (const page of [article, template, site]) page.close();
  });
  await reopen(1);
  button('pair').click();
  await waitFor(() => assert.equal(button('pair').textContent, 'Disconnect'));
  const text = '中'.repeat(995) + '📎#%?';
  assert.equal(text.length, 1000);
  assert.equal(Buffer.byteLength(text, 'utf8'), 2992);
  const draft = await reopen();
  select(text + '文');
  await waitFor(() => assert.ok(!button('read').disabled));
  assert.equal(draft.value, '');
  assert.ok(button('open').disabled);
  const hashes: string[][] = [];
  site.addEventListener('hashchange', (event) =>
    hashes.push([new URL(event.newURL).hash, site.location.hash]),
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    const preview = await reopen();
    select(text);
    await waitFor(() => assert.equal(preview.value, text));
    assert.ok(button('open').disabled);
    button('confirm').click();
    assert.equal(button('open').disabled, false);
    button('open').click();
    button('open').click();
    await waitFor(() => assert.equal(preview.readOnly, false));
    const review = await screen.findByRole('region', { name: 'Imported draft' });
    assert.equal(review.querySelector('p')?.textContent, text);
    assert.equal(site.location.href, WORKSPACE);
    assert.equal(input.value, '');
    assert.equal(preview.value, attempt === 0 ? '' : text);
    assert.deepEqual(posts, []);
  }

  await user.click(screen.getByRole('button', { name: 'Use draft' }));
  assert.equal(input.value, text);
  assert.deepEqual(posts, []);
  const send = screen.getByRole('button', { name: 'Send message' });
  await user.dblClick(send);
  await screen.findByText('Received');
  await waitFor(() => assert.equal(input.value, ''));
  assert.deepEqual(posts, [['POST', { message: text, webSearchEnabled: false }]]);
  assert.deepEqual(hashes, [['#onboarding-draft=' + encodeURIComponent(text), '']]);
  assert.deepEqual(unexpected, []);
});

function installDom(site: JSDOM['window']) {
  for (const name of [
    'window',
    'self',
    'document',
    'navigator',
    'Node',
    'NodeFilter',
    'Element',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'MutationObserver',
    'DOMRect',
    'Event',
    'CustomEvent',
    'FocusEvent',
    'MouseEvent',
    'KeyboardEvent',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ] as const) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: site[name],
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
  Object.assign(site.HTMLElement.prototype, {
    scrollIntoView() {},
    scrollTo() {},
    hasPointerCapture: () => false,
  });
  Object.assign(site, {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
}

async function renderWorkspace() {
  const { render, screen, waitFor, cleanup } = await import('@testing-library/react');
  const user = (await import('@testing-library/user-event')).default.setup({ document });
  const { AppRouterContext } =
    await import('next/dist/shared/lib/app-router-context.shared-runtime.js');
  const { PathnameContext } =
    await import('next/dist/shared/lib/hooks-client-context.shared-runtime.js');
  const { WorkspaceShell } = await import('../app/workspace/components/WorkspaceShell');
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
  const session = {
    id: 'synthetic',
    title: 'Review',
    chatHistory: [],
    settings: { webSearchEnabled: false },
    guide: { nodes: {}, rootNodeIds: [], expandedNodeIds: [] },
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  };
  const posts: unknown[] = [];
  const unexpected: string[] = [];
  globalThis.fetch = async (path, init) => {
    switch (String(path)) {
      case '/api/sessions':
        return Response.json({ sessions: [session] });
      case '/api/onboarding':
        return Response.json({
          status: 'empty',
          message: 'Empty',
          unreadNoticeCount: 0,
          newestUnreadNotice: null,
        });
      case '/api/sessions/synthetic/guide/root':
        return Response.json({ session, sources: [], knowledgeMapEnabled: false });
      case '/api/sessions/synthetic/chat': {
        const body = JSON.parse(String(init?.body));
        posts.push([init?.method, body]);
        const question = {
          id: 'q',
          role: 'user',
          content: body.message,
          createdAt: session.createdAt,
        };
        const message = {
          id: 'a',
          role: 'assistant',
          content: 'Received',
          createdAt: session.createdAt,
          sources: [],
        };
        return Response.json({
          message,
          sources: [],
          session: { ...session, chatHistory: [question, message] },
        });
      }
      default:
        unexpected.push(String(path));
        return new Response(null, { status: 404 });
    }
  };
  render(
    createElement(
      AppRouterContext.Provider,
      { value: router },
      createElement(
        PathnameContext.Provider,
        { value: '/workspace' },
        createElement(WorkspaceShell, {
          account: { userId: 'fixture' },
          children: null,
          isSigningOut: false,
          logoutError: null,
          onLogout() {},
        }),
      ),
    ),
  );
  const input = await screen.findByRole<HTMLTextAreaElement>('textbox', {
    name: 'Message the onboarding assistant',
  });
  await waitFor(() =>
    assert.equal(document.querySelector('main')?.getAttribute('aria-busy'), 'false'),
  );

  return { input, user, posts, unexpected, screen, waitFor, cleanup };
}

function popupBridge(
  site: JSDOM['window'],
  article: JSDOM['window'],
  template: JSDOM['window'],
  waitFor: typeof waitForDom,
) {
  // Browser APIs are the only bridge. The real injected functions see separate documents.
  const storage: Record<string, unknown> = {};
  let active = 1;
  const tab = (id: number) => ({ id, windowId: 1, url: (id === 1 ? site : article).location.href });
  type Injection = {
    target: { tabId: number; documentIds?: string[] };
    func: (...args: unknown[]) => unknown;
    args: unknown[];
  };
  const chrome = {
    tabs: {
      query: async () => [tab(active)],
      get: async (id: number) => tab(id),
      update: async (id: number) => tab(id),
    },
    storage: {
      session: {
        get: async () => storage,
        set: async (data: object) => Object.assign(storage, data),
      },
    },
    scripting: {
      executeScript: async ({ target, func, args }: Injection) => {
        const { document, location } = target.tabId === 1 ? site : article;
        if (target.documentIds && !target.documentIds.includes(String(target.tabId)))
          throw new Error('Document changed');
        const inject = runInNewContext('(' + func.toString() + ')', { document, location }) as (
          ...args: unknown[]
        ) => unknown;
        return [{ frameId: 0, documentId: String(target.tabId), result: inject(...args) }];
      },
    },
  };
  Object.assign(globalThis, { chrome });
  const popup = document.body.appendChild(document.createElement('div'));
  let instance = 0;
  const button = (id: string) => popup.querySelector<HTMLButtonElement>('#' + id)!;
  async function reopen(tabId = 2) {
    active = tabId;
    popup.replaceChildren(
      ...Array.from(template.document.body.children, (node) => node.cloneNode(true)),
    );
    await import(new URL('popup.js?instance=' + ++instance, extension).href);
    await waitFor(() => assert.ok(!button('read').disabled));
    return popup.querySelector('textarea')!;
  }
  function select(text: string) {
    const node = article.document.createTextNode(text);
    article.document.querySelector('p')!.replaceChildren(node);
    const range = article.document.createRange();
    range.selectNodeContents(node);
    article.getSelection()!.removeAllRanges();
    article.getSelection()!.addRange(range);
    button('read').click();
  }

  return { reopen, button, select };
}
