// Optional local acceptance check. Playwright is supplied by the reviewer, never bundled.
import assert from 'node:assert/strict';
import console from 'node:console';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL, URL } from 'node:url';

/* global document, window, getComputedStyle, matchMedia */
const modulePath = createRequire(import.meta.url).resolve('playwright');
const { chromium } = (await import(pathToFileURL(modulePath).href)).default;
const site = 'https://fixture.invalid';
const article = `<!doctype html><style>
  html { height: 100%; }
  body { margin: 0; height: 100%; display: grid; place-items: center; font: 16px system-ui; }
  p { margin: 0; }
</style><p id="sample">Open your guide</p>`;
const failures = [];

async function render(browser, dir, width, height, scale, contrast, zoom = 1) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: scale,
    forcedColors: contrast ? 'active' : 'none',
    serviceWorkers: 'block',
    offline: true,
  });
  const label = [
    dir,
    width + 'x' + height,
    scale + 'x',
    contrast ? 'forced' : 'normal',
    zoom * 100 + '%',
  ].join(' ');
  function check(ok, message) {
    if (!ok) failures.push(label + ' ' + message);
  }
  try {
    const base = new URL('../dist/' + dir + '/', import.meta.url);
    const manifest = JSON.parse(await readFile(new URL('manifest.json', base), 'utf8'));
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== site) {
        failures.push(label + ' unexpected external request');
        return route.abort();
      }
      if (url.pathname === '/article')
        return route.fulfill({ contentType: 'text/html', body: article });
      if (
        !/^\/(popup\.html|popup\.css|(?:popup|picker|platform|draft|draftContract)\.js)$/.test(
          url.pathname,
        )
      ) {
        return route.abort();
      }
      const file = new URL(url.pathname.slice(1), base);
      const type = file.href.endsWith('.html')
        ? 'text/html'
        : file.href.endsWith('.css')
          ? 'text/css'
          : 'text/javascript';
      return route.fulfill({
        body: await readFile(file),
        contentType: type + '; charset=utf-8',
        headers: { 'Content-Security-Policy': manifest.content_security_policy.extension_pages },
      });
    });
    await context.addInitScript(() => {
      Object.assign((globalThis.chrome ??= {}), {
        storage: {
          session: { get: async (key) => ({ [key]: { tabId: 5, documentId: 'paired' } }) },
        },
        tabs: { query: async () => [{ id: 6, windowId: 1, url: window.location.href }] },
        scripting: {
          executeScript: async ({ func, args }) => [{ frameId: 0, result: func(...args) }],
        },
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on('pageerror', (error) => failures.push(label + ' ' + error.message));
    await page.goto(site + '/popup.html');
    await page.waitForSelector('#pick:enabled');
    await page.evaluate((value) => {
      document.documentElement.style.zoom = String(value);
    }, zoom);
    const metrics = await page.evaluate(() => ({
      content: document.documentElement.scrollWidth,
      available: document.documentElement.clientWidth,
      bottom: Math.ceil(document.querySelector('footer').getBoundingClientRect().bottom),
      forced: matchMedia('(forced-colors: active)').matches,
      ratio: window.devicePixelRatio,
    }));
    console.info(label, 'popup', metrics.content, 'x', metrics.bottom);
    check(metrics.content <= metrics.available, 'horizontal popup overflow');
    check(
      metrics.forced === contrast && Math.abs(metrics.ratio - scale) < 0.01,
      'emulation failed',
    );
    if (height >= 600 && zoom === 1) check(metrics.bottom <= height, 'default popup too tall');
    await page.keyboard.press('Tab');
    check(
      await page.evaluate(() => {
        const node = document.activeElement;
        return (
          node.matches('#pair:focus-visible') &&
          parseFloat(getComputedStyle(node).outlineWidth) >= 2
        );
      }),
      'missing keyboard focus',
    );
    await page.hover('#pick');
    check(
      await page
        .locator('#pick')
        .evaluate((el) => getComputedStyle(el).textDecorationLine.includes('underline')),
      'missing hover',
    );
    await page.locator('#url').evaluate((el) => {
      el.textContent = 'https://' + 'a'.repeat(60) + '.example.org/workspace';
    });
    await page.fill('#draft', 'n'.repeat(1001));
    check(await page.locator('#issue').isVisible(), 'length warning absent');
    check(
      await page.evaluate(() => {
        const blocks = document.querySelectorAll('button, #url, #issue, textarea, footer, h1');
        return Array.from(blocks).every(
          (el) =>
            el.scrollWidth <= el.clientWidth + 1 &&
            el.getBoundingClientRect().right <= window.innerWidth + 1,
        );
      }),
      'controls or long text clipped',
    );
    await page.fill('#draft', 'How do I get access?');
    await page.check('#confirm');
    await page.keyboard.press('Tab');
    check(
      await page.evaluate(() => {
        const open = document.querySelector('#open');
        const rect = open.getBoundingClientRect();
        return (
          open.matches(':focus-visible:enabled') &&
          rect.top >= 0 &&
          rect.bottom <= window.innerHeight
        );
      }),
      'review button inaccessible by keyboard',
    );
    await page.hover('#open');
    check(
      await page
        .locator('#open')
        .evaluate((el) => getComputedStyle(el).textDecorationLine.includes('underline')),
      'review hover missing',
    );
    if (contrast)
      check(
        await page
          .locator('#open')
          .evaluate((el) => parseFloat(getComputedStyle(el).borderWidth) > 0),
        'forced-color action has no boundary',
      );

    await page.goto(site + '/article');
    await page.evaluate((value) => {
      document.documentElement.style.zoom = String(value);
    }, zoom);
    const sample = page.locator('#sample');
    // Exercise the public reader with browser-created events and no overlay or page metadata.
    await sample.evaluate(async (element) => {
      const { readElementInput } = await import('/picker.js');
      element.tabIndex = 0;
      const receive = (event) => {
        const input = readElementInput(element, event);
        const valid =
          input?.type === 'element' &&
          input.text === 'Open your guide' &&
          Object.keys(input).length === 2;
        element.dataset[event.type] = input === null ? 'rejected' : valid ? 'accepted' : 'invalid';
      };
      element.addEventListener('click', receive);
      element.addEventListener('keydown', receive);
      element.click();
    });
    check((await sample.getAttribute('data-click')) === 'rejected', 'synthetic click accepted');
    await sample.click();
    check(
      (await sample.getAttribute('data-click')) === 'accepted',
      'direct element click rejected',
    );
    await sample.focus();
    await page.keyboard.press('Enter');
    check(
      (await sample.getAttribute('data-keydown')) === 'accepted',
      'direct focused Enter rejected',
    );
    await sample.evaluate((el) => {
      el.blur();
      el.removeAttribute('tabindex');
    });
    const before = await sample.boundingBox();
    async function pick() {
      const started = await page.evaluate(async () => {
        const { browserSession } = await import('/platform.js');
        return (await browserSession(globalThis.chrome)).pickElement();
      });
      assert.ok(started, 'picker should start');
      assert.deepEqual(await sample.boundingBox(), before, 'picker moved page text');
    }
    await pick();
    const dialog = page.locator('#oa-pick-visible-text');
    check(
      await dialog.locator('span').evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return (
          Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2) < 1 &&
          Math.abs(rect.top + rect.height / 2 - window.innerHeight / 2) < 1
        );
      }),
      'crosshair off center',
    );
    check(
      await dialog.evaluate((el) => {
        const help = el.querySelector('div').getBoundingClientRect();
        const cancel = el.querySelector('button').getBoundingClientRect();
        return (
          help.left >= 0 &&
          help.right <= window.innerWidth &&
          cancel.bottom <= help.bottom &&
          cancel.right <= help.right &&
          help.bottom < window.innerHeight
        );
      }),
      'picker instructions clipped',
    );
    await page.keyboard.press('Escape');
    check((await dialog.count()) === 0, 'Escape left picker open');
    await pick();
    await page.keyboard.press('Tab');
    check(
      await dialog.locator('button').evaluate((el) => el.matches(':focus-visible')),
      'Cancel missing keyboard focus',
    );
    await page.keyboard.press('Enter');
    check((await dialog.count()) === 0, 'keyboard Cancel left picker open');
    await pick();
    await dialog.locator('button').click();
    check((await dialog.count()) === 0, 'Cancel left picker open');
    await pick();
    await page.mouse.click(before.x + before.width / 2, before.y + before.height / 2);
    check(
      (await page.evaluate(() => String(document.getSelection()))) === 'Open your guide',
      'mouse selection failed',
    );
    await page.evaluate(() => document.getSelection().removeAllRanges());
    await pick();
    await page.keyboard.press('ArrowRight');
    check(
      await dialog.locator('span').evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2 - 16) < 1;
      }),
      'crosshair drift after aiming',
    );
    await page.keyboard.press('Enter');
    check(
      (await page.evaluate(() => String(document.getSelection()))) === 'Open your guide',
      'keyboard selection failed',
    );
    assert.deepEqual(await sample.boundingBox(), before, 'picker cleanup moved page text');
  } finally {
    await context.close();
  }
}

for (const [dir, channel] of [
  ['chrome', 'chrome'],
  ['edge', 'msedge'],
]) {
  const browser = await chromium.launch({
    channel,
    headless: true,
    chromiumSandbox: true,
    args: [
      '--disable-background-networking',
      '--disable-sync',
      '--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--proxy-server=http://127.0.0.1:1',
    ],
  });
  try {
    console.info(dir, browser.version());
    for (const [width, height, scale, contrast, zoom] of [
      [370, 600, 1, false],
      [320, 600, 1, true],
      [246, 400, 1.5, false],
      [185, 300, 2, true],
      [370, 600, 1, false, 1.5],
      [370, 600, 1, true, 2],
    ])
      await render(browser, dir, width, height, scale, contrast, zoom);
  } finally {
    await browser.close();
  }
}
assert.deepEqual(failures, []);
