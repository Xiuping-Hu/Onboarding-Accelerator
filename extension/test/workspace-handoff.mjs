// Optional: node extension/test/workspace-handoff.mjs with local Playwright, esbuild and web dependencies.
// Load the existing ZIPs and mount the actual workspace client. All HTTP responses stay in memory.
import assert from 'node:assert/strict';
import { fileURLToPath, URL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { build } from 'esbuild';
import { browserCheck, workspace, guide, articleHtml, sample } from './extension-browser.mjs';

const web = fileURLToPath(new URL('../../apps/web/', import.meta.url));
const origin = new URL(workspace).origin;
const guideRoot = origin + '/api/sessions/empty-chat/guide/root';
const createdAt = '2026-01-01T00:00:00Z';
const session = {
  id: 'empty-chat',
  title: 'Chat 1',
  createdAt,
  updatedAt: createdAt,
  settings: { webSearchEnabled: false },
  chatHistory: [],
  guide: { rootNodeIds: [], nodes: {}, expandedNodeIds: [] },
};
const message = { id: 'answer', role: 'assistant', content: 'Offline reply received.', createdAt };
const edited = sample + ' (reviewed)';
const sent = { id: 'question', role: 'user', content: edited, createdAt };
const reply = { message, sources: [], session: { ...session, chatHistory: [sent, message] } };

// Reuse the same client-side router context as WorkspaceShell.test.tsx. No Next server or .next output.
async function bundleClient() {
  const { outputFiles } = await build({
    absWorkingDir: web,
    bundle: true,
    write: false,
    platform: 'browser',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
    stdin: {
      resolveDir: web,
      loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime.js';
        import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime.js';
        import { WorkspaceExperience } from './src/app/workspace/components/WorkspaceExperience';
        import { OverviewDashboard } from './src/app/workspace/components/overview/OverviewDashboard';

        createRoot(document.getElementById('app')).render(
          <AppRouterContext.Provider value={{prefetch() {}}}>
            <PathnameContext.Provider value={location.pathname}>
              <WorkspaceExperience initialAccount={{userId:'fixture',role:'user'}}>
                <OverviewDashboard />
              </WorkspaceExperience>
            </PathnameContext.Provider>
          </AppRouterContext.Provider>
        );
      `,
    },
  });
  return outputFiles[0].text;
}

let client;
browserCheck(
  'reaches the real workspace client without sending a draft before Send',
  async ({ context, popup, prepare, t }) => {
    client ??= await bundleClient();
    const page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(6000);
    const violations = [];
    let ready = false;
    let sendClick;
    let refreshes = 0;
    let chats = 0;
    await context.route(/^https?:/, async (route) => {
      const request = route.request();
      const url = request.url();
      const body = request.postData() ?? '';
      const method = request.method();
      function reject(reason) {
        violations.push(reason);
        return route.abort();
      }
      const metadata = url + JSON.stringify(request.headers());
      if (/onboarding-draft|入职|%E5%85%A5%E8%81%8C/i.test(metadata))
        return reject('Draft in request metadata');
      if (method === 'GET' && !body) {
        if (url === guide && request.isNavigationRequest())
          return route.fulfill({ contentType: 'text/html; charset=utf-8', body: articleHtml });
        if (url === origin + '/api/onboarding') {
          if (ready && !chats) refreshes++;
          return route.fulfill({
            json: {
              status: 'empty',
              message: 'Empty roadmap',
              newestUnreadNotice: null,
              unreadNoticeCount: 0,
            },
          });
        }
        if (!ready) {
          if (url === workspace)
            return route.fulfill({
              contentType: 'text/html',
              body: '<!doctype html><meta charset="utf-8"><div id="app"></div><script src="/client.js"></script>',
            });
          if (url === origin + '/client.js')
            return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: client });
          if (url === origin + '/icon.png' || url === origin + '/loading-icon.png')
            return route.fulfill({ status: 204 });
          if (url === origin + '/api/sessions') return route.fulfill({ json: { sessions: [] } });
        }
      }
      if (method === 'POST' && !ready) {
        if (
          url === origin + '/api/sessions' &&
          isDeepStrictEqual(request.postDataJSON(), { title: session.title })
        )
          return route.fulfill({ json: { session } });
        if (
          url === guideRoot &&
          isDeepStrictEqual(request.postDataJSON(), { webSearchEnabled: false })
        ) {
          return route.fulfill({ json: { session, sources: [], knowledgeMapEnabled: false } });
        }
      }
      if (method === 'POST' && url === origin + '/api/sessions/empty-chat/chat') {
        chats++;
        if (
          chats !== 1 ||
          request.frame() !== page.mainFrame() ||
          !(await sendClick?.evaluate((gate) => gate.clicked))
        )
          return reject('Unexpected chat submission');
        if (
          !isDeepStrictEqual(request.postDataJSON(), { message: edited, webSearchEnabled: false })
        )
          return reject('Chat payload mismatch');
        return route.fulfill({
          contentType: 'text/event-stream',
          body: 'event: message\ndata: ' + JSON.stringify(reply) + '\n\n',
        });
      }
      return reject('Unexpected HTTP request');
    });

    const bootstrapped = page.waitForResponse(guideRoot);
    await page.goto(workspace);
    await bootstrapped;
    const composer = page.getByRole('textbox', { name: 'Message the onboarding assistant' });
    const preview = page.getByRole('region', { name: 'Imported draft' });
    const send = page.getByRole('button', { name: 'Send message' });
    await composer.waitFor();
    await page.locator('main#workspace-content[aria-busy="false"]').waitFor();
    ready = true;
    assert.equal(await composer.inputValue(), '');
    const pair = await popup(page);
    await pair.click('pair');
    assert.equal(await pair.control('pair', 'textContent'), 'Disconnect');
    await pair.close();

    const article = await context.newPage();
    await article.goto(guide);
    const action = await prepare(article);
    assert.equal(await preview.count(), 0);
    await action.control('open', 'click()');
    await preview.waitFor();
    await action.close();
    assert.equal(page.url(), workspace);
    assert.ok((await preview.locator('p').textContent()) === sample, 'Incorrect workspace preview');
    assert.equal(await composer.inputValue(), '');
    assert.equal(chats, 0);
    await preview.getByRole('button', { name: 'Use draft' }).click();
    await preview.waitFor({ state: 'detached' });
    await send.click({ trial: true });
    assert.ok((await composer.inputValue()) === sample, 'Incorrect message after review');
    await composer.fill(edited);
    assert.ok((await composer.inputValue()) === edited, 'Composer edit was not retained');
    assert.equal(chats, 0);
    assert.deepEqual(violations, []);
    t.diagnostic(
      'Before Send: 0 chats, 0 draft-bearing requests, ' +
        refreshes +
        ' progress reads after initialization',
    );

    // Positive control: the real UI must reach the intercepted SDK route exactly once after an explicit click.
    sendClick = await send.evaluateHandle((button) => {
      const gate = { clicked: false };
      button.addEventListener(
        'click',
        (event) => {
          gate.clicked = event.isTrusted;
        },
        { capture: true, once: true },
      );
      return gate;
    });
    await send.click();
    await page.locator('[data-role="assistant"]').filter({ hasText: message.content }).waitFor();
    assert.equal(chats, 1);
    assert.deepEqual(violations, []);
    t.diagnostic('After Send: 1 intercepted POST with edited text, 1 synthetic reply rendered');
  },
);
