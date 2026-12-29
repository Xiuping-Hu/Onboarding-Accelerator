import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { OnboardingSession, WorkspaceOnboardingState } from '@onboarding/shared';
import React, { type ReactNode } from 'react';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://onboarding.test/workspace',
});
let mobileViewport = false;
installDomGlobals(dom.window);

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import('@testing-library/react');
const userEvent = (await import('@testing-library/user-event')).default;
const { PathnameContext } =
  await import('next/dist/shared/lib/hooks-client-context.shared-runtime.js');
const { AppRouterContext } =
  await import('next/dist/shared/lib/app-router-context.shared-runtime.js');
const { WorkspaceExperience } = await import('./WorkspaceExperience');
const { WorkspaceShell } = await import('./WorkspaceShell');
const { ResourcesDashboard } = await import('../resources/components/ResourcesDashboard');

const originalFetch = globalThis.fetch;
let pushedPaths: string[] = [];
const account = {
  userId: 'employee-1',
  displayName: 'Alex Morgan',
  role: 'user',
} as const;

after(() => {
  dom.window.close();
});

afterEach(() => {
  cleanup();
  dom.reconfigure({ url: 'https://onboarding.test/workspace' });
  window.history.replaceState(null, '', '/workspace');
  mobileViewport = false;
  pushedPaths = [];
  globalThis.fetch = originalFetch;
});

void test('the assistant offers document questions instead of roadmap controls without an assignment', async () => {
  const onboardingState = createEmptyOnboardingState();
  assert.equal(onboardingState.status, 'empty');
  onboardingState.authorizedResources = [];
  const requests = installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')], {
    onboardingState,
  });
  const view = render(shellAt('/workspace', <p>Overview route body</p>));
  assert.ok(await screen.findByRole('button', { name: 'How do I set up my tools?' }));
  assert.ok(screen.getByRole('textbox', { name: 'Message the onboarding assistant' }));
  assert.doesNotMatch(
    view.container.textContent,
    /build your onboarding plan|choose a roadmap stage|current onboarding stage/i,
  );
  assert.equal(
    requests.some((path) => path.includes('/chat') || path.includes('/ask')),
    false,
  );
});

void test('assigned roadmap resources keep their external links and existing assistant suggestions', async () => {
  const onboardingState = createReadyOnboardingState('notice', 'v1', 1);
  assert.equal(onboardingState.status, 'ready');
  const policy = { id: 'policy', title: 'Policy', href: 'https://example.com/policy' };
  onboardingState.roadmap.sourceReferences = [{ ...policy, sourceType: 'web' }];
  installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')], { onboardingState });
  render(shellAt('/workspace/resources', <ResourcesDashboard />));
  const link = await screen.findByRole('link', { name: /Open resource/ });
  assert.equal(link.getAttribute('href'), policy.href);
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  assert.ok(!screen.queryByRole('searchbox', { name: 'Search published resources' }));
  assert.ok(await screen.findByRole('button', { name: 'Show me my current onboarding stage' }));
});

void test('clears an imported fragment before session loading and waits for review without sending it', async () => {
  // Escaped markup must remain literal text. Raw tags are rejected before preview.
  const text = 'Help #1? & + / %\n好 &lt;b&gt;notes&lt;/b&gt;';
  const route = { __NA: true, navigation: 'keep' };
  window.history.replaceState(
    route,
    '',
    '/workspace?view=overview#onboarding-draft=' + encodeURIComponent(text),
  );
  const historyLength = window.history.length;
  const requests = installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const requestBodies: string[] = [];
  const requestHashes: string[] = [];
  const workspaceFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    requestHashes.push(window.location.hash);
    requestBodies.push(String(init?.body ?? ''));
    return workspaceFetch(input, init);
  };
  const user = userEvent.setup({ document: dom.window.document });
  render(shellAt('/workspace', <p>Overview route body</p>));

  assert.equal(window.location.href, 'https://onboarding.test/workspace?view=overview');
  assert.deepEqual(window.history.state, route);
  assert.equal(window.history.length, historyLength);
  const preview = await screen.findByRole('region', { name: 'Imported draft' });
  const input = screen.getByRole<HTMLTextAreaElement>('textbox', {
    name: 'Message the onboarding assistant',
  });
  assert.ok(preview.textContent.includes(text));
  assert.equal(preview.querySelector('b'), null);
  assert.equal(input.value, '');
  await user.click(within(preview).getByRole('button', { name: 'Use draft' }));
  assert.equal(input.value, text);
  assert.equal(document.activeElement, input);
  assert.equal(screen.queryByRole('region', { name: 'Imported draft' }), null);
  assert.equal(
    requests.some((request) => request.includes('/chat')),
    false,
  );
  assert.doesNotMatch([...requests, ...requestBodies].join(' '), /Help|onboarding-draft|notes/);
  assert.ok(requestHashes.length > 0 && requestHashes.every((hash) => hash === ''));
});

void test('pairs the real extension bridge with a signed-in workspace and sends only after two review actions', async () => {
  const bridge = await extensionBridge();
  const text = '申请权限 #2：应去哪里？\nA + B & C / %20';
  dom.reconfigure({ url: new URL('/login', bridge.url).href });
  assert.equal(await (await bridge.popup()).connect(), false);
  assert.equal(await (await bridge.popup()).openDraft(text, text), false);
  assert.equal(window.location.hash, '');
  dom.reconfigure({ url: bridge.url });
  assert.equal(await (await bridge.popup()).connect(), false);

  const requests = installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const sent: string[] = [];
  const workspaceFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (String(input) === '/api/sessions/plan-1/chat') {
      sent.push(JSON.parse(String(init?.body)).message);
      return Promise.resolve(
        jsonResponse({
          message: {
            id: 'answer',
            role: 'assistant',
            content: 'Received.',
            createdAt: '2026-12-21T12:00:00Z',
          },
          sources: [],
        }),
      );
    }
    return workspaceFetch(input, init);
  };
  const user = userEvent.setup({ document: dom.window.document });
  render(shellAt('/workspace', <p>Overview</p>));
  const input = await screen.findByRole<HTMLTextAreaElement>('textbox');
  await waitFor(() =>
    assert.equal(document.querySelector('main')?.getAttribute('aria-busy'), 'false'),
  );
  assert.equal(await (await bridge.popup()).connect(), true);
  const popup = await bridge.popup(true);
  assert.equal(await popup.openDraft(text, null), false);
  assert.equal(await popup.openDraft(text, 'A different draft'), false);
  assert.equal(window.location.hash, '');
  assert.equal(await popup.openDraft(text, text), true);
  const preview = await screen.findByRole('region', { name: 'Imported draft' });
  assert.ok(preview.textContent.includes(text));
  assert.equal(window.location.href, bridge.url);
  assert.equal(await popup.openDraft('Other text', 'Other text'), false);
  assert.equal(input.value, '');
  assert.deepEqual(sent, []);
  await user.click(within(preview).getByRole('button', { name: 'Use draft' }));
  assert.equal(input.value, text);
  assert.deepEqual(sent, []);
  assert.doesNotMatch(
    JSON.stringify([bridge.storage, requests, window.localStorage, window.sessionStorage]),
    /申请权限|onboarding-draft/,
  );
  await user.click(screen.getByRole('button', { name: 'Send message' }));
  await waitFor(() => assert.deepEqual(sent, [text]));
});

void test('a reload cannot replay an imported draft or reuse the old document pairing', async () => {
  const bridge = await extensionBridge();
  dom.reconfigure({ url: bridge.url });
  const requests = installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const first = render(shellAt('/workspace', <p>Initial page</p>));
  await screen.findByRole('textbox');
  await waitFor(() =>
    assert.equal(document.querySelector('main')?.getAttribute('aria-busy'), 'false'),
  );
  assert.equal(await (await bridge.popup()).connect(), true);
  const popup = await bridge.popup(true);
  const text = '中'.repeat(1000);
  assert.equal(await popup.openDraft(text + '文', text + '文'), false);
  assert.equal(await popup.openDraft(text, text), true);
  const preview = await screen.findByRole('region', { name: 'Imported draft' });
  assert.ok(preview.textContent.includes(text));
  assert.equal(window.location.href, bridge.url);
  first.unmount();
  bridge.reload();
  render(shellAt('/workspace', <p>Reloaded page</p>));
  const input = await screen.findByRole<HTMLTextAreaElement>('textbox');
  await waitFor(() =>
    assert.equal(document.querySelector('main')?.getAttribute('aria-busy'), 'false'),
  );
  assert.equal(screen.queryByRole('region', { name: 'Imported draft' }), null);
  assert.equal(await popup.openDraft('Replayed', 'Replayed'), false);
  assert.equal(await (await bridge.popup()).connect(), true);
  assert.equal(window.location.href, bridge.url);
  assert.equal(input.value, '');
  assert.equal(
    requests.some((request) => request.includes('/chat')),
    false,
  );
});

void test('reviews a new fragment in a paired tab without replacing an existing message', async () => {
  const bridge = await extensionBridge();
  dom.reconfigure({ url: bridge.url });
  const requests = installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const user = userEvent.setup({ document: dom.window.document });
  render(shellAt('/workspace', <p>Overview route body</p>));
  const input = await screen.findByRole<HTMLTextAreaElement>('textbox', {
    name: 'Message the onboarding assistant',
  });
  await user.type(input, 'My own notes');
  assert.equal(await (await bridge.popup()).connect(), true);
  await user.click(screen.getByRole('button', { name: 'Minimize onboarding assistant' }));
  const text = 'Where is the guide?';
  assert.equal(await (await bridge.popup(true)).openDraft(text, text), true);

  const preview = await screen.findByRole('region', { name: 'Imported draft' });
  assert.equal(window.location.hash, '');
  assert.ok(within(preview).getByText('Where is the guide?'));
  const use = within(preview).getByRole('button', { name: 'Use draft' });
  assert.equal(use.hasAttribute('disabled'), true);
  await user.click(use);
  await user.click(within(preview).getByRole('button', { name: 'Discard draft' }));
  assert.equal(screen.queryByRole('region', { name: 'Imported draft' }), null);
  assert.equal(screen.getByRole<HTMLTextAreaElement>('textbox').value, 'My own notes');
  assert.equal(
    requests.some((request) => request.includes('/chat')),
    false,
  );
});

void test('leaves roadmap anchors alone and drops malformed, oversized or sensitive fragments without echoing them', async () => {
  window.history.replaceState(null, '', '/workspace#onboarding-roadmap');
  const requests = installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const user = userEvent.setup({ document: dom.window.document });
  render(shellAt('/workspace', <p>Overview route body</p>));
  const input = await screen.findByRole<HTMLTextAreaElement>('textbox', {
    name: 'Message the onboarding assistant',
  });
  assert.equal(window.location.hash, '#onboarding-roadmap');
  for (const encoded of [
    '',
    '%E0%A4%A',
    '%20%09',
    'a'.repeat(1001),
    encodeURIComponent('📎'.repeat(501)),
    'a%00b',
    'a%E2%80%AEb',
    'a%E2%80%8Bb',
    'password%3A%20privateValue',
    'user%40example.org',
    'x&onboarding-draft=y',
  ]) {
    window.history.replaceState(null, '', '/workspace#onboarding-draft=' + encoded);
    fireEvent(window, new Event('hashchange'));
    assert.equal(window.location.hash, '');
    assert.equal(screen.queryByRole('region', { name: 'Imported draft' }), null);
    assert.equal(input.value, '');
  }
  assert.doesNotMatch(document.body.textContent, /privateValue|user@example\.org/);
  const atLimit = '📎'.repeat(500);
  window.history.replaceState(
    null,
    '',
    '/workspace#onboarding-draft=' + encodeURIComponent(atLimit),
  );
  fireEvent(window, new Event('hashchange'));
  await user.click(screen.getByRole('button', { name: 'Use draft' }));
  assert.equal(input.value, atLimit);
  assert.equal(
    requests.some((request) => request.includes('/chat')),
    false,
  );
});

void test('direct fragment input cannot bypass the extension privacy checks or displace pending text', async () => {
  const bridge = await extensionBridge();
  const sample = 'synthetic'.repeat(3);
  const blocked = [
    '<b>notes</b>',
    ...['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'sk-', 'sk-proj-', 'AKIA'].map(
      (prefix) => prefix + sample,
    ),
    'eyJsample.placeholder.synthetic',
    ...['sig', 'key', 'code', 'auth', 'signature'].map(
      (key) => 'https://example.invalid/path?view=help&' + key + '=' + sample,
    ),
    '{"password":"synthetic"}',
    '{"client_secret":"synthetic"}',
    "'access_token': 'synthetic'",
    'Authorization: synthetic',
    'Bearer synthetic',
  ];
  const requests = installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const inject = (text: string) => {
    window.history.replaceState(
      null,
      '',
      '/workspace#onboarding-draft=' + encodeURIComponent(text),
    );
    fireEvent(window, new Event('hashchange'));
    assert.equal(window.location.hash, '');
  };
  render(shellAt('/workspace', <p>Overview route body</p>));
  const input = await screen.findByRole<HTMLTextAreaElement>('textbox');
  for (const text of blocked) {
    assert.ok(bridge.draftIssue(text));
    inject(text);
    assert.equal(screen.queryAllByRole('region', { name: 'Imported draft' }).length, 0);
    assert.equal(input.value, '');
  }
  const safe = 'Where can I change my password?';
  assert.equal(bridge.draftIssue(safe), '');
  inject(safe);
  inject(blocked[0]!);
  const preview = screen.getByRole('region', { name: 'Imported draft' });
  assert.ok(preview.textContent.includes(safe));
  assert.equal(input.value, '');
  assert.equal(
    requests.some((request) => request.includes('/chat')),
    false,
  );
  assert.doesNotMatch(
    document.body.innerHTML +
      JSON.stringify([window.localStorage, window.sessionStorage, requests]),
    /synthetic|example\.invalid|onboarding-draft/i,
  );
});

void test('a non-receiver workspace page discards a draft fragment without offering or forwarding it', async () => {
  window.history.replaceState(
    null,
    '',
    '/workspace/resources?view=index#onboarding-draft=NoReplay',
  );
  const requests = installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  render(shellAt('/workspace/resources', <p>Resources</p>));
  const input = await screen.findByRole<HTMLTextAreaElement>('textbox');
  assert.equal(window.location.href, 'https://onboarding.test/workspace/resources?view=index');
  assert.equal(screen.queryAllByRole('region', { name: 'Imported draft' }).length, 0);
  assert.equal(input.value, '');
  assert.doesNotMatch(
    document.body.textContent + JSON.stringify(requests),
    /NoReplay|onboarding-draft/,
  );
});

void test('keeps assistant state across routed workspace pages', async () => {
  const firstPlan = createSessionFixture('plan-1', 'First plan');
  const secondPlan = createSessionFixture('plan-2', 'Second plan');
  installWorkspaceFetch([firstPlan, secondPlan]);
  const user = userEvent.setup({ document: dom.window.document });
  const view = render(shellAt('/workspace', <p>Overview route body</p>));

  await screen.findByRole('tab', { name: 'First plan' });
  await user.click(screen.getByRole('button', { name: 'Minimize onboarding assistant' }));
  assert.ok(screen.getByRole('button', { name: 'Open onboarding assistant' }));

  view.rerender(shellAt('/workspace/tasks', <p>Tasks route body</p>));
  assert.ok(await screen.findByRole('heading', { level: 1, name: 'Tasks' }));
  assert.ok(screen.getByRole('button', { name: 'Open onboarding assistant' }));
  assert.equal(screen.getByRole('link', { name: 'Tasks' }).getAttribute('aria-current'), 'page');

  view.rerender(shellAt('/workspace/resources', <p>Resources route body</p>));
  assert.ok(await screen.findByRole('heading', { level: 1, name: 'Resources' }));
  assert.ok(screen.getByRole('button', { name: 'Open onboarding assistant' }));
  assert.equal(
    screen.getByRole('link', { name: 'Resources' }).getAttribute('aria-current'),
    'page',
  );
});

void test('keeps keyboard focus on the assistant toggle while switching and reopening a session', async () => {
  mobileViewport = true;
  installWorkspaceFetch([
    createSessionFixture('plan-1', 'First plan'),
    createSessionFixture('plan-2', 'Second plan'),
  ]);
  const user = userEvent.setup({ document: dom.window.document });
  render(shellAt('/workspace', <p>Overview route body</p>));
  const first = await screen.findByRole('tab', { name: 'First plan' });
  act(() => first.focus());
  await user.keyboard('{ArrowRight}');
  const second = screen.getByRole('tab', { name: 'Second plan' });
  await waitFor(() => assert.equal(second.getAttribute('aria-selected'), 'true'));
  assert.ok(document.activeElement === second);

  act(() => screen.getByRole('button', { name: 'Minimize onboarding assistant' }).focus());
  await user.keyboard('{Enter}');
  const open = screen.getByRole('button', { name: 'Open onboarding assistant' });
  assert.ok(document.activeElement === open);
  await user.keyboard('{Enter}');
  const minimize = screen.getByRole('button', { name: 'Minimize onboarding assistant' });
  assert.ok(document.activeElement === minimize);
  assert.ok(screen.getByRole('tabpanel', { name: 'Second plan' }));
  assert.ok(screen.getByRole('textbox', { name: 'Message the onboarding assistant' }));
});

void test('keeps session controls and content inside the assistant without reloading the workspace', async () => {
  const firstPlan = createSessionFixture('plan-1', 'First plan');
  const secondPlan = createSessionFixture('plan-2', 'Second plan');
  const requests = installWorkspaceFetch([firstPlan, secondPlan]);
  const user = userEvent.setup({ document: dom.window.document });
  render(shellAt('/workspace', <p>Overview route body</p>));

  const assistant = screen.getByRole('complementary', { name: 'Onboarding assistant' });
  const tabList = await within(assistant).findByRole('tablist', { name: 'Onboarding sessions' });
  const firstPlanTab = await within(tabList).findByRole('tab', { name: 'First plan' });
  const secondPlanTab = await within(tabList).findByRole('tab', { name: 'Second plan' });
  assert.equal(firstPlanTab.getAttribute('aria-selected'), 'true');
  assert.ok(within(assistant).getByRole('tabpanel', { name: 'First plan' }));
  assert.equal(screen.getByText('Overview route body').closest('[role="tabpanel"]'), null);

  await user.click(secondPlanTab);
  assert.equal(secondPlanTab.getAttribute('aria-selected'), 'true');
  assert.ok(within(assistant).getByRole('tabpanel', { name: 'Second plan' }));
  assert.equal(requests.includes('POST /api/sessions/plan-2/guide/root'), false);

  await user.click(within(tabList).getByRole('button', { name: 'New session' }));
  const createdPlanTab = await within(tabList).findByRole('tab', { name: 'Chat 3' });
  assert.equal(createdPlanTab.getAttribute('aria-selected'), 'true');
  assert.equal(requests.includes('POST /api/sessions/plan-3/guide/root'), false);

  await user.click(within(tabList).getByRole('button', { name: 'Delete Second plan' }));
  const deleteDialog = await screen.findByRole('alertdialog');
  await user.click(within(deleteDialog).getByRole('button', { name: 'Delete Second plan' }));

  await waitFor(() => {
    assert.ok(requests.includes('POST /api/sessions'));
    assert.ok(requests.includes('DELETE /api/sessions/plan-2'));
  });
});

for (const dismissal of ['Cancel', 'Escape']) {
  void test(`${dismissal} dismisses session deletion without changing selection, history or draft`, async () => {
    const first = createSessionFixture('plan-1', 'First plan');
    const second = createSessionFixture('plan-2', 'Second plan');
    const { createdAt } = second;
    first.chatHistory = [{ id: 'u1', role: 'user', content: 'First question', createdAt }];
    second.chatHistory = [
      { id: 'u2', role: 'user', content: 'Second question', createdAt },
      { id: 'a2', role: 'assistant', content: 'Saved reply', createdAt, sources: [] },
    ];
    const requests = installWorkspaceFetch([first, second]);
    const user = userEvent.setup({ document: dom.window.document });
    render(shellAt('/workspace', <p>Overview route body</p>));

    await user.click(await screen.findByRole('tab', { name: second.title }));
    await screen.findByText('Saved reply');
    const draft = 'Unsent follow-up';
    await user.type(screen.getByRole('textbox'), draft);
    const beforeDeletion = [...requests];

    for (const target of [second, first]) {
      const trigger = screen.getByRole('button', { name: `Delete ${target.title}` });
      await user.click(trigger);
      const dialog = await screen.findByRole('alertdialog');
      const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
      await waitFor(() => assert.ok(document.activeElement === cancel));
      if (dismissal === 'Escape') await user.keyboard('{Escape}');
      else await user.click(cancel);

      await waitFor(() => assert.ok(document.activeElement === trigger));
      assert.equal(screen.queryByRole('alertdialog'), null);
      assert.ok(screen.getByRole('tab', { name: second.title, selected: true }));
      assert.ok(screen.getByRole('tab', { name: first.title, selected: false }));
      const panel = within(screen.getByRole('tabpanel', { name: second.title }));
      assert.ok(panel.getByText('Second question'));
      assert.ok(panel.getByText('Saved reply'));
      assert.equal(panel.getByRole<HTMLTextAreaElement>('textbox').value, draft);
      assert.deepEqual(requests, beforeDeletion);
    }

    await user.click(screen.getByRole('tab', { name: first.title }));
    assert.ok(await screen.findByText('First question'));
  });
}

void test('keeps the header in the main column and removes the account icon above the assistant', async () => {
  installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const { container } = render(shellAt('/workspace', <p>Overview route body</p>));

  await screen.findByRole('tab', { name: 'First plan' });
  const grid = container.querySelector('[data-slot="workspace-dashboard-grid"]');
  const mainColumn = container.querySelector('[data-slot="workspace-main-column"]');
  const assistant = screen.getByRole('complementary', { name: 'Onboarding assistant' });

  assert.equal(grid?.children.length, 2);
  assert.equal(grid?.children[0], mainColumn);
  assert.equal(grid?.children[1], assistant);
  assert.equal(mainColumn?.contains(screen.getByRole('banner')), true);
  assert.equal(assistant.parentElement, grid);
  assert.equal(screen.queryByRole('img', { name: 'Alex Morgan, Member' }), null);
});

void test('expands and restores the onboarding assistant from its left-edge handle', async () => {
  installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const user = userEvent.setup({ document: dom.window.document });
  render(shellAt('/workspace', <p>Overview route body</p>));

  const assistant = screen.getByRole('complementary', { name: 'Onboarding assistant' });
  const frame = assistant.closest('[data-assistant-expanded]');
  const resizeSeparator = await screen.findByRole('separator', {
    name: 'Resize onboarding assistant',
  });
  const toggleHandle = screen.getByRole('button', {
    name: 'Toggle onboarding assistant width',
  });

  assert.equal(toggleHandle.getAttribute('aria-pressed'), 'false');
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '360');
  assert.equal(frame?.getAttribute('data-assistant-expanded'), 'false');

  await user.click(toggleHandle);

  assert.equal(toggleHandle.getAttribute('aria-pressed'), 'true');
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '560');
  assert.equal(frame?.getAttribute('data-assistant-expanded'), 'true');

  await user.click(toggleHandle);

  assert.equal(toggleHandle.getAttribute('aria-pressed'), 'false');
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '360');
  assert.equal(frame?.getAttribute('data-assistant-expanded'), 'false');
});

void test('drags the assistant within its bounds and remembers the last expanded width', async () => {
  installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const user = userEvent.setup({ document: dom.window.document });
  render(shellAt('/workspace', <p>Overview route body</p>));

  const resizeSeparator = await screen.findByRole('separator', {
    name: 'Resize onboarding assistant',
  });
  const toggleHandle = screen.getByRole('button', {
    name: 'Toggle onboarding assistant width',
  });
  const frame = resizeSeparator.closest('[data-assistant-resizing]');

  fireEvent.pointerDown(resizeSeparator, { button: 0, clientX: 900, pointerId: 1 });
  assert.equal(frame?.getAttribute('data-assistant-resizing'), 'true');

  fireEvent.pointerMove(resizeSeparator, { clientX: 660, pointerId: 1 });
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '600');

  fireEvent.pointerMove(resizeSeparator, { clientX: 0, pointerId: 1 });
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '720');

  fireEvent.pointerMove(resizeSeparator, { clientX: 660, pointerId: 1 });
  fireEvent.pointerUp(resizeSeparator, { clientX: 660, pointerId: 1 });
  assert.equal(frame?.getAttribute('data-assistant-resizing'), 'false');
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '600');

  await user.click(toggleHandle);
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '360');

  await user.click(toggleHandle);
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '600');
});

void test('supports keyboard resizing from the assistant separator', async () => {
  installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  render(shellAt('/workspace', <p>Overview route body</p>));

  const resizeSeparator = await screen.findByRole('separator', {
    name: 'Resize onboarding assistant',
  });

  assert.equal(resizeSeparator.getAttribute('aria-orientation'), 'vertical');
  assert.equal(resizeSeparator.getAttribute('aria-controls'), 'onboarding-assistant-panel-body');
  assert.equal(resizeSeparator.getAttribute('aria-valuemin'), '300');
  assert.equal(resizeSeparator.getAttribute('aria-valuemax'), '720');

  fireEvent.keyDown(resizeSeparator, { key: 'ArrowLeft' });
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '376');

  fireEvent.keyDown(resizeSeparator, { key: 'ArrowRight' });
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '360');

  fireEvent.keyDown(resizeSeparator, { key: 'Home' });
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '300');

  fireEvent.keyDown(resizeSeparator, { key: 'End' });
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '720');

  fireEvent.keyDown(resizeSeparator, { key: 'Enter' });
  assert.equal(resizeSeparator.getAttribute('aria-valuenow'), '360');
});

void test('keeps the routed workspace mounted when logout fails', async () => {
  installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')], {
    failLogout: true,
  });
  const user = userEvent.setup({ document: dom.window.document });
  render(
    <AppRouterContext.Provider value={appRouter}>
      <PathnameContext.Provider value="/workspace">
        <WorkspaceExperience initialAccount={account}>
          <p>Persistent workspace content</p>
        </WorkspaceExperience>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>,
  );

  await user.click(await screen.findByRole('button', { name: 'Sign out' }));
  const alert = await screen.findByRole('alert');
  assert.match(alert.textContent ?? '', /Could not sign out\. Please try again\./u);
  assert.ok(screen.getByText('Persistent workspace content'));
  assert.equal(screen.getByRole('button', { name: 'Sign out' }).hasAttribute('disabled'), false);
});

void test('isolates the dashboard while the mobile navigation dialog is open', async () => {
  mobileViewport = true;
  installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const { container } = render(shellAt('/workspace', <p>Overview route body</p>));
  const opener = await screen.findByRole('button', { name: 'Open navigation' });

  fireEvent.click(opener);
  const navigationDialog = await screen.findByRole('dialog', { name: 'Workspace navigation' });
  const dashboard = container.querySelector('[data-slot="workspace-dashboard-surface"]');
  assert.equal(dashboard?.getAttribute('aria-hidden'), 'true');
  assert.deepEqual(
    within(navigationDialog)
      .getAllByRole('link')
      .map((link) => link.getAttribute('aria-label')),
    ['Overview', 'Tasks', 'Resources'],
  );
  const firstNavigationLink = within(navigationDialog).getByRole('link', { name: 'Overview' });
  await waitFor(() => assert.equal(dom.window.document.activeElement, firstNavigationLink));

  fireEvent.click(within(navigationDialog).getByRole('button', { name: 'Close navigation' }));
  await new Promise((resolve) => dom.window.setTimeout(resolve, 20));
  assert.equal(dashboard?.hasAttribute('aria-hidden'), false);
  assert.equal(dom.window.document.activeElement, opener);
});

void test('closing the mobile menu does not steal focus from the destination heading', async () => {
  mobileViewport = true;
  installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const view = render(shellAt('/workspace', <p>Overview route body</p>));
  fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
  const dialog = await screen.findByRole('dialog', { name: 'Workspace navigation' });
  await waitFor(() => assert.ok(dialog.contains(document.activeElement)));
  const tasks = within(dialog).getByRole('link', { name: 'Tasks' });
  tasks.addEventListener('click', (event) => event.preventDefault(), { once: true });
  fireEvent.click(tasks);
  view.rerender(shellAt('/workspace/tasks', <p>Tasks route body</p>));
  const heading = await screen.findByRole('heading', { level: 1, name: 'Tasks' });
  await new Promise((resolve) => dom.window.setTimeout(resolve, 20));
  assert.ok(document.activeElement === heading);
});

void test('restores mobile menu focus after Escape and follows the active rail link on rotation', async () => {
  mobileViewport = true;
  installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')]);
  const user = userEvent.setup({ document: dom.window.document });
  render(shellAt('/workspace/tasks', <p>Tasks route body</p>));
  const opener = screen.getByRole('button', { name: 'Open navigation' });
  const activeLink = screen.getByRole('link', { name: 'Tasks' });
  await user.click(opener);
  await screen.findByRole('dialog', { name: 'Workspace navigation' });
  await user.keyboard('{Escape}');
  await waitFor(() => assert.ok(document.activeElement === opener));

  await user.keyboard('{Enter}');
  const dialog = await screen.findByRole('dialog', { name: 'Workspace navigation' });
  await waitFor(() => assert.ok(dialog.contains(document.activeElement)));
  act(() => {
    mobileViewport = false;
    window.matchMedia('(max-width: 767px)').dispatchEvent(new window.Event('change'));
  });
  await waitFor(() => assert.equal(dialog.isConnected, false));
  await waitFor(() => assert.ok(document.activeElement === activeLink));

  // JSDOM has no CSS layout. Simulate the browser blurring the newly hidden control.
  act(() => {
    mobileViewport = true;
    activeLink.blur();
    window.matchMedia('(max-width: 767px)').dispatchEvent(new window.Event('change'));
  });
  await waitFor(() => assert.ok(document.activeElement === opener));
  act(() => {
    mobileViewport = false;
    opener.blur();
    window.matchMedia('(max-width: 767px)').dispatchEvent(new window.Event('change'));
  });
  await waitFor(() => assert.ok(document.activeElement === activeLink));
});

void test('discovers durable roadmap notices on mount, focus, and visibility return', async () => {
  const ready = createReadyOnboardingState('notice-2', 'version-2', 2);
  const requests = installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')], {
    onboardingState: ready,
  });
  render(shellAt('/workspace', <p>Overview route body</p>));

  assert.ok(await screen.findByText(/Your roadmap now reflects the latest knowledge base/u));
  assert.equal(countRequests(requests, 'GET /api/onboarding'), 1);

  fireEvent(window, new Event('focus'));
  await waitFor(() => assert.equal(countRequests(requests, 'GET /api/onboarding'), 2));

  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => assert.equal(countRequests(requests, 'GET /api/onboarding'), 3));
});

void test('View refetches, focuses the exact newest version, then acknowledges it', async () => {
  const stale = createReadyOnboardingState('notice-2', 'version-2', 2);
  const latest = createReadyOnboardingState('notice-3', 'version-3', 3);
  const requests = installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')], {
    onboardingStates: [stale, latest],
  });
  const user = userEvent.setup({ document: dom.window.document });
  render(
    shellAt(
      '/workspace/tasks',
      <h2 data-roadmap-version-id="version-3" id="onboarding-roadmap" tabIndex={-1}>
        Tax consultant onboarding
      </h2>,
    ),
  );

  await user.click(await screen.findByRole('button', { name: 'View latest roadmap' }));
  await waitFor(() => {
    assert.deepEqual(pushedPaths, ['/workspace#onboarding-roadmap']);
    assert.equal(dom.window.document.activeElement?.id, 'onboarding-roadmap');
    assert.ok(requests.includes('PATCH /api/onboarding/notices/notice-3'));
    assert.equal(requests.includes('PATCH /api/onboarding/notices/notice-2'), false);
  });
});

void test('Dismiss acknowledges a notice without navigating and hides it after success', async () => {
  const requests = installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')], {
    onboardingState: createReadyOnboardingState('notice-2', 'version-2', 2),
  });
  const user = userEvent.setup({ document: dom.window.document });
  render(shellAt('/workspace/resources', <p>Resources route body</p>));

  await user.click(await screen.findByRole('button', { name: 'Dismiss' }));
  await waitFor(() => {
    assert.ok(requests.includes('PATCH /api/onboarding/notices/notice-2'));
    assert.equal(screen.queryByRole('button', { name: 'Dismiss' }), null);
    assert.deepEqual(pushedPaths, []);
  });
});

void test('a failed notice acknowledgment retains the durable banner with retry feedback', async () => {
  installWorkspaceFetch([createSessionFixture('plan-1', 'First plan')], {
    failNoticeAck: true,
    onboardingState: createReadyOnboardingState('notice-2', 'version-2', 2),
  });
  const user = userEvent.setup({ document: dom.window.document });
  render(shellAt('/workspace', <p>Overview route body</p>));

  await user.click(await screen.findByRole('button', { name: 'Dismiss' }));
  assert.match((await screen.findByRole('alert')).textContent ?? '', /Could not dismiss/u);
  assert.ok(screen.getByRole('button', { name: 'View latest roadmap' }));
  assert.ok(screen.getByRole('button', { name: 'Dismiss' }));
});

// Only the Chromium API is simulated. Execute the extension's actual isolated-world
// callback against the rendered workspace, including the browser's hashchange event.
async function extensionBridge() {
  const extension = new URL('../../../../../../extension/src/', import.meta.url);
  const { WORKSPACE: url, draftIssue } = (await import(new URL('draft.js', extension).href)) as {
    WORKSPACE: string;
    draftIssue: (text: string) => string;
  };
  const { browserSession } = (await import(new URL('platform.js', extension).href)) as {
    browserSession: (api: unknown) => Promise<{
      connect: () => Promise<boolean>;
      openDraft: (text: string, consent: string | null) => Promise<boolean>;
    }>;
  };
  type Injection = {
    target: { tabId: number; documentIds?: string[] };
    func: (...args: string[]) => boolean;
    args: string[];
  };
  let documentId = 'original';
  const storage: Record<string, unknown> = {};
  function tab() {
    return { id: 1, windowId: 2, url: window.location.href };
  }
  return {
    url,
    draftIssue,
    storage,
    reload: () => {
      documentId = 'replacement';
    },
    popup: (fromArticle = false) =>
      browserSession({
        tabs: {
          query: async () => [
            fromArticle ? { id: 3, windowId: 2, url: 'https://example.org/help' } : tab(),
          ],
          get: async () => tab(),
          update: async () => tab(),
        },
        storage: {
          session: {
            get: async (key: string) => ({ [key]: storage[key] }),
            set: async (entry: Record<string, unknown>) => Object.assign(storage, entry),
          },
        },
        scripting: {
          executeScript: async ({ target, func, args }: Injection) => {
            if (
              target.tabId !== 1 ||
              (target.documentIds && !target.documentIds.includes(documentId))
            ) {
              throw new Error('The paired document is no longer available.');
            }
            const inject = runInNewContext('(' + func.toString() + ')', {
              document,
              location: window.location,
            }) as Injection['func'];
            return [{ documentId, frameId: 0, result: inject(...args) }];
          },
        },
      }),
  };
}

function shellAt(pathname: string, children: ReactNode) {
  return (
    <AppRouterContext.Provider value={appRouter}>
      <PathnameContext.Provider value={pathname}>
        <WorkspaceShell
          account={account}
          isSigningOut={false}
          logoutError={null}
          onLogout={() => undefined}
        >
          {children}
        </WorkspaceShell>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  );
}

const appRouter = {
  back: () => undefined,
  forward: () => undefined,
  refresh: () => undefined,
  push(href: string) {
    pushedPaths.push(href);
  },
  replace: () => undefined,
  prefetch: () => undefined,
};

function createSessionFixture(id: string, title: string): OnboardingSession {
  return {
    id,
    title,
    createdAt: '2026-07-29T12:00:00.000Z',
    updatedAt: '2026-07-29T12:00:00.000Z',
    settings: { webSearchEnabled: false },
    chatHistory: [],
    guide: {
      rootNodeIds: [],
      nodes: {},
      expandedNodeIds: [],
    },
  };
}

function installWorkspaceFetch(
  sessions: OnboardingSession[],
  options: {
    failLogout?: boolean;
    failNoticeAck?: boolean;
    onboardingState?: WorkspaceOnboardingState;
    onboardingStates?: WorkspaceOnboardingState[];
  } = {},
) {
  const requests: string[] = [];
  const onboardingStates = options.onboardingStates ? [...options.onboardingStates] : [];
  let onboardingState = options.onboardingState ?? createEmptyOnboardingState();
  globalThis.fetch = (async (input, init) => {
    const path = input instanceof Request ? new URL(input.url).pathname : String(input);
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${path}`);

    if (path === '/api/onboarding' && method === 'GET') {
      onboardingState = onboardingStates.shift() ?? onboardingState;
      return jsonResponse(onboardingState);
    }
    if (/^\/api\/onboarding\/notices\/[^/]+$/u.test(path) && method === 'PATCH') {
      if (options.failNoticeAck) return jsonResponse({ error: 'notice failed' }, 500);
      if (onboardingState.status === 'ready') {
        onboardingState = { ...onboardingState, newestUnreadNotice: null, unreadNoticeCount: 0 };
      }
      return new Response(null, { status: 204 });
    }
    if (path === '/api/sessions' && method === 'GET') {
      return jsonResponse({ sessions });
    }
    if (path === '/api/sessions' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { title?: string };
      return jsonResponse({
        session: createSessionFixture('plan-3', body.title ?? 'Onboarding plan 3'),
      });
    }
    if (/^\/api\/sessions\/[^/]+\/guide\/root$/u.test(path) && method === 'POST') {
      const sessionId = path.split('/')[3] ?? 'plan-1';
      const session =
        sessions.find((candidate) => candidate.id === sessionId) ??
        createSessionFixture(sessionId, 'Onboarding plan 3');
      return jsonResponse({
        rootNodeIds: [],
        nodes: [],
        session,
        sources: [],
        knowledgeMapEnabled: false,
      });
    }
    if (/^\/api\/sessions\/[^/]+$/u.test(path) && method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    if (path === '/api/auth/logout' && method === 'POST') {
      return options.failLogout
        ? jsonResponse({ error: 'logout failed' }, 500)
        : new Response(null, { status: 204 });
    }

    return jsonResponse({ error: `Unhandled test request: ${method} ${path}` }, 500);
  }) as typeof fetch;
  return requests;
}

function createEmptyOnboardingState(): WorkspaceOnboardingState {
  return {
    status: 'empty',
    message: 'Roadmap is being prepared from the latest knowledge base.',
    newestUnreadNotice: null,
    unreadNoticeCount: 0,
  };
}

function createReadyOnboardingState(
  noticeId: string,
  versionId: string,
  versionNumber: number,
): WorkspaceOnboardingState {
  return {
    status: 'ready',
    roadmap: {
      roadmapId: 'roadmap-1',
      versionId,
      versionNumber,
      title: 'Tax consultant onboarding',
      stages: [],
      sourceReferences: [],
    },
    userState: {
      appliedVersionId: versionId,
      stateRevision: versionNumber,
      syncStatus: 'current',
      progress: {
        percentComplete: 0,
        completedWeight: 0,
        totalWeight: 1,
        completedTaskCount: 0,
        totalTaskCount: 1,
        currentStageId: null,
      },
      tasks: [],
      upcomingTasks: [],
    },
    newestUnreadNotice: {
      id: noticeId,
      userId: 'employee-1',
      roadmapVersionId: versionId,
      roadmapVersionNumber: versionNumber,
      ingestionRunId: 'ingestion-1',
      retainedItemCount: 14,
      addedItemCount: 2,
      retiredItemCount: 1,
      preservedCompletedCount: 3,
      createdAt: '2026-08-13T12:00:00.000Z',
      readAt: null,
    },
    unreadNoticeCount: 1,
  };
}

function countRequests(requests: string[], request: string) {
  return requests.filter((candidate) => candidate === request).length;
}

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installDomGlobals(window: JSDOM['window']): void {
  const globalObject = globalThis as typeof globalThis & Record<string, unknown>;
  for (const key of [
    'document',
    'navigator',
    'Node',
    'NodeFilter',
    'Element',
    'HTMLElement',
    'HTMLAnchorElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLSelectElement',
    'HTMLTextAreaElement',
    'SVGElement',
    'MutationObserver',
    'DOMRect',
    'Event',
    'CustomEvent',
    'FocusEvent',
    'KeyboardEvent',
    'MouseEvent',
    'getComputedStyle',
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
  Object.defineProperty(globalObject, 'self', {
    configurable: true,
    value: window,
    writable: true,
  });
  class TestPointerEvent extends window.MouseEvent {
    readonly isPrimary: boolean;
    readonly pointerId: number;
    readonly pointerType: string;

    constructor(
      type: string,
      init: MouseEventInit & { isPrimary?: boolean; pointerId?: number; pointerType?: string } = {},
    ) {
      super(type, init);
      this.isPrimary = init.isPrimary ?? true;
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? 'mouse';
    }
  }
  Object.defineProperty(window, 'PointerEvent', {
    configurable: true,
    value: TestPointerEvent,
    writable: true,
  });
  Object.defineProperty(globalObject, 'PointerEvent', {
    configurable: true,
    value: TestPointerEvent,
    writable: true,
  });
  globalObject.IS_REACT_ACT_ENVIRONMENT = true;
  globalObject.React = React;
  Object.defineProperty(globalObject, 'MessageChannel', {
    configurable: true,
    value: class TestMessageChannel {
      port1: { onmessage: (() => void) | null } = { onmessage: null };
      port2 = {
        postMessage: () => queueMicrotask(() => this.port1.onmessage?.()),
      };
    },
    writable: true,
  });
  globalObject.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const mobileQuery = new window.EventTarget();
  window.matchMedia = (query) =>
    Object.assign(query === '(max-width: 767px)' ? mobileQuery : new window.EventTarget(), {
      matches: query === '(max-width: 767px)' ? mobileViewport : false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
    });
  window.requestAnimationFrame = (callback) => window.setTimeout(() => callback(Date.now()), 0);
  window.cancelAnimationFrame = (handle) => window.clearTimeout(handle);
  Object.defineProperty(globalObject, 'requestAnimationFrame', {
    configurable: true,
    value: window.requestAnimationFrame.bind(window),
    writable: true,
  });
  Object.defineProperty(globalObject, 'cancelAnimationFrame', {
    configurable: true,
    value: window.cancelAnimationFrame.bind(window),
    writable: true,
  });
  window.HTMLElement.prototype.scrollIntoView = () => undefined;
  window.HTMLElement.prototype.scrollTo = () => undefined;
  window.HTMLElement.prototype.hasPointerCapture = () => false;
  window.HTMLElement.prototype.setPointerCapture = () => undefined;
  window.HTMLElement.prototype.releasePointerCapture = () => undefined;
}
