// Optional: node extension/test/offline-handoff.mjs with local Playwright, Chrome and Edge.
// Load existing ZIPs without rebuilding. No server, persistent user profile or browser API stubs.
/* global window */
import assert from 'node:assert/strict';
import { browserCheck, workspace, guide, articleHtml, sample } from './extension-browser.mjs';

const login = 'http://localhost:3000/login';
const lookalike = 'http://127.0.0.1:31337/workspace';
const fragment = '#onboarding-draft=' + encodeURIComponent(sample);
// All target pages expose the same DOM so only the correct origin, route and pairing can pass.
const receiver = `<!doctype html><main id="workspace-content" aria-busy="false"></main>
  <aside data-slot="workspace-assistant-panel"></aside><output></output>
  <script>
    window.received = [];
    addEventListener('hashchange', () => {
      const hash = location.hash;
      window.received.push(hash);
      history.replaceState(null, '', location.pathname);
      document.querySelector('output').textContent = decodeURIComponent(hash.slice('#onboarding-draft='.length));
    });
  </script>`;

browserCheck(
  'loads and hands off only to the paired synthetic workspace',
  async ({ context, popup, prepare }) => {
    const unexpected = [];
    await context.route(/^https?:/, (route) => {
      const req = route.request();
      const url = req.url();
      if (
        !req.isNavigationRequest() ||
        req.method() !== 'GET' ||
        ![workspace, login, guide, lookalike].includes(url)
      ) {
        unexpected.push(req.resourceType());
        return route.abort();
      }
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: url === guide ? articleHtml : receiver,
      });
    });
    const target = context.pages()[0] ?? (await context.newPage());
    const received = () => target.evaluate(() => window.received);
    for (const url of [lookalike, login, workspace]) {
      await target.goto(url);
      const action = await popup(target);
      await action.click('pair');
      assert.equal(
        await action.control('pair', 'textContent'),
        url === workspace ? 'Disconnect' : 'Connect this tab',
      );
      assert.deepEqual(await received(), []);
      await action.close();
    }

    const article = await context.newPage();
    await article.goto(guide);
    async function rejectHandoff(url) {
      const blocked = await prepare(article);
      await blocked.click('open');
      assert.match(await blocked.control('status', 'textContent'), /reconnect/);
      assert.ok((await blocked.control('draft', 'value')) === sample, 'Blocked draft lost');
      assert.deepEqual(await received(), []);
      assert.equal(target.url(), url);
      await blocked.close();
    }

    // A client-side login redirect keeps the paired document ID and DOM.
    await target.evaluate(() => window.history.pushState(null, '', '/login'));
    await rejectHandoff(login);
    await target.evaluate(() => window.history.replaceState(null, '', '/workspace'));
    const action = await prepare(article, { usePicker: true });
    assert.deepEqual(await received(), []);
    await action.control('open', 'click()');
    await target
      .locator('output')
      .filter({ hasText: sample })
      .waitFor({ state: 'attached', timeout: 5000 });
    assert.deepEqual(await received(), [fragment]);
    assert.equal(target.url(), workspace);
    await action.close();

    // A fresh document at the same approved address still needs its own pairing.
    await target.reload();
    await rejectHandoff(workspace);
    await target.goto(lookalike);
    await rejectHandoff(lookalike);
    assert.deepEqual(unexpected, []);
  },
);
