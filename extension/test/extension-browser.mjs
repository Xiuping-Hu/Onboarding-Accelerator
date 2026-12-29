// Shared by the opt-in ZIP acceptance scripts. Each browser uses a fresh offline profile.
/* global document */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL, URL } from 'node:url';
import { checkedArchive } from './archive.mjs';

export const workspace = 'http://localhost:3000/workspace';
export const guide = 'http://127.0.0.1:31337/guide';
export const sample = '入职 #3 & + %20';
export const articleHtml = '<p id="sample">入职 #3 &amp; + %20</p>';

async function until(check, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(40);
  }
  assert.fail(message);
}

// Playwright doesn't expose the toolbar popup as a normal Page. Attach only to this
// extension's popup and resume it, keeping the real action's temporary activeTab grant.
async function openPopup(cdp, id, page) {
  await page.bringToFront();
  const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
  const tab = targetInfos.find((t) => t.url === page.url());
  assert.ok(tab, 'Missing synthetic tab');
  await cdp.send('Extensions.triggerAction', { id, targetId: tab.targetId });
  const find = async () =>
    (await cdp.send('Target.getTargets')).targetInfos.find(
      (t) => t.url === 'chrome-extension://' + id + '/popup.html',
    );
  const { targetId } = await until(find, 'No action popup');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: false });
  let seq = 0;
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => finish(new Error('Popup command timed out')), 3000);
      function finish(error, value) {
        clearTimeout(timer);
        cdp.off('Target.receivedMessageFromTarget', handle);
        if (error) reject(error);
        else resolve(value);
      }
      function handle(event) {
        if (event.sessionId !== sessionId) return;
        const msg = JSON.parse(event.message);
        if (msg.id !== id) return;
        if (msg.error || msg.result.exceptionDetails) finish(new Error('Popup command failed'));
        else finish(null, msg.result.result?.value);
      }
      cdp.on('Target.receivedMessageFromTarget', handle);
      cdp
        .send('Target.sendMessageToTarget', {
          sessionId,
          message: JSON.stringify({ id, method, params }),
        })
        .catch(finish);
    });
  }
  await request('Runtime.runIfWaitingForDebugger');
  const evaluate = (expression) => request('Runtime.evaluate', { expression, returnByValue: true });
  const control = (name, property) =>
    evaluate("document.getElementById('" + name + "')." + property);
  await until(
    () => evaluate("!!document.querySelector('#pair:enabled')"),
    'Popup failed to initialize',
  );
  return {
    control,
    async click(name) {
      await control(name, 'click()');
      await until(() => control('pair', 'disabled === false'), 'Popup action stalled');
    },
    async close() {
      if (await find()) await cdp.send('Target.closeTarget', { targetId });
      await until(async () => !(await find()), 'Popup remained open');
    },
  };
}

async function prepareSelection(article, popup, usePicker) {
  await article.bringToFront();
  if (usePicker) {
    await article.locator('#sample').evaluate((el) => {
      document.getSelection().removeAllRanges();
      el.style.cssText = 'width:max-content;margin:180px auto';
    });
    const box = await article.locator('#sample').boundingBox();
    const picker = await popup(article);
    await picker.control('pick', 'click()');
    const overlay = article.locator('#oa-pick-visible-text');
    await overlay.waitFor({ timeout: 5000 });
    await picker.close();
    await article.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await overlay.waitFor({ state: 'detached', timeout: 5000 });
    assert.ok(
      (await article.evaluate(() => String(document.getSelection()))) === sample,
      'Picker did not highlight the targeted text',
    );
  } else {
    await article.locator('#sample').evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el.firstChild);
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
  }
  const action = await popup(article);
  assert.equal(await action.control('draft', 'value'), '');
  await action.click('read');
  assert.ok(
    (await action.control('draft', 'value')) === sample,
    'Native selection did not reach popup',
  );
  assert.equal(await action.control('open', 'disabled'), true);
  await action.click('confirm');
  assert.equal(await action.control('open', 'disabled'), false);
  return action;
}

export function browserCheck(label, exercise) {
  for (const name of ['chrome', 'edge']) {
    test(name + ' ZIP ' + label, (t) => runPackagedBrowser(name, exercise, t));
  }
}

// Standalone callers can await a single isolated run without registering Node tests.
export async function runPackagedBrowser(name, exercise, t) {
  const channel = name === 'edge' ? 'msedge' : 'chrome';
  const modulePath = createRequire(import.meta.url).resolve('playwright');
  const { chromium } = (await import(pathToFileURL(modulePath).href)).default;
  const { zip, entries } = await checkedArchive(name);
  const manifest = JSON.parse(entries.get('manifest.json').toString());
  const root = await realpath(new URL('../dist/', import.meta.url));
  const path = await mkdtemp(join(root, 'handoff-'));

  try {
    for (const [file, bytes] of entries) await writeFile(join(path, file), bytes);
    const context = await chromium.launchPersistentContext('', {
      channel,
      headless: true,
      chromiumSandbox: true,
      offline: true,
      serviceWorkers: 'block',
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        '--enable-unsafe-extension-debugging',
        '--disable-background-networking',
        '--disable-sync',
        '--no-first-run',
        '--no-default-browser-check',
        '--host-resolver-rules=MAP * ~NOTFOUND',
        '--proxy-server=http://127.0.0.1:1',
      ],
    });
    try {
      t?.diagnostic(
        [
          channel,
          context.browser().version(),
          manifest.version,
          entries.size + ' files match source',
          createHash('sha256').update(zip).digest('hex'),
        ].join(' '),
      );
      const cdp = await context.browser().newBrowserCDPSession();
      const { id } = await cdp.send('Extensions.loadUnpacked', { path });
      const { extensions } = await cdp.send('Extensions.getExtensions');
      const loaded = extensions.find((e) => e.id === id);
      assert.ok(loaded?.enabled);
      assert.equal(loaded.version, manifest.version);
      assert.equal(loaded.name, manifest.name);
      const popup = (page) => openPopup(cdp, id, page);
      return await exercise({
        context,
        popup,
        prepare: (article, { usePicker = false } = {}) =>
          prepareSelection(article, popup, usePicker),
        t,
      });
    } finally {
      await context.close();
    }
  } finally {
    const actual = await realpath(path);
    assert.equal(dirname(actual), root);
    assert.match(basename(actual), /^handoff-[a-zA-Z0-9]{6}$/);
    await rm(actual, { recursive: true, maxRetries: 5 });
  }
}
