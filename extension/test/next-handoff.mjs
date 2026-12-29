// Caller supplies an already running, isolated Next workspace with synthetic data and identity.
// The browsers stay offline. Only the Node relay below touches the supplied loopback port.
/* global AbortSignal, Response */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { request as httpRequest } from 'node:http';
import { URL } from 'node:url';
import { decodeEventStream } from '../../packages/assistant-sdk/sse.ts';
import { articleHtml, guide, runPackagedBrowser, sample, workspace } from './extension-browser.mjs';

const pinned = new URL(workspace).origin;
const question = 'What is on the first week checklist?';
const answer = /confirm account access/i;
const citation = /First week checklist/i;
const chatPath = /^\/api\/sessions\/[\w-]+\/chat$/;
const guidePath = /^\/api\/sessions\/[\w-]+\/guide\/root$/;
const getPath =
  /^\/(?:workspace(?:\/(?:tasks|resources))?|_next\/static\/.+|favicon\.ico|(?:loading-)?icon\.png|api\/(?:sessions|onboarding))$/;
const devFont = /^\/__nextjs_font\/geist(?:-mono)?-latin(?:-ext)?\.woff2$/;

// Return constants only. Classification never grants permission to relay a request.
function resourceKind(url, headers) {
  const path = url.pathname;
  if (chatPath.test(path)) return 'chat';
  if (guidePath.test(path)) return 'guide-root';
  if (path === '/api/sessions') return 'sessions';
  if (path === '/api/onboarding') return 'onboarding';
  if (devFont.test(path)) return 'next-dev-font';
  if (/^\/__nextjs[_/-]original-stack-frames?$/.test(path)) return 'next-dev-stack';
  if (/^\/__nextjs[_/-]/.test(path)) return 'next-dev-other';
  if (path.startsWith('/_next/static/')) return 'next-static';
  if (path.startsWith('/_next/')) return 'next-other';
  if (
    headers['next-router-prefetch'] ||
    headers['next-router-segment-prefetch'] ||
    headers.purpose === 'prefetch'
  )
    return 'prefetch';
  if (/^\/workspace(?:\/(?:tasks|resources))?$/.test(path))
    return url.searchParams.has('_rsc') ? 'workspace-rsc' : 'workspace';
  if (getPath.test(path)) return 'icon';
  return 'unknown';
}

// Use a literal socket destination, no proxy, cookie forwarding, auth headers or redirect following.
function relay(port, path, req) {
  const headers = { 'accept-encoding': 'identity' };
  const browserHeaders = req.headers();
  for (const key of [
    'accept',
    'content-type',
    'rsc',
    'next-router-state-tree',
    'next-router-prefetch',
    'next-router-segment-prefetch',
    'next-url',
  ]) {
    if (browserHeaders[key]) headers[key] = browserHeaders[key];
  }
  if (req.method() === 'POST') headers.origin = 'http://127.0.0.1:' + port;
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        agent: false,
        method: req.method(),
        headers,
        signal: AbortSignal.timeout(30000),
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            contentType: response.headers['content-type'] ?? 'application/octet-stream',
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    request.on('error', reject);
    request.end(req.postDataBuffer());
  });
}

async function checkReply({ contentType, body }, previous) {
  let result;
  if (contentType.startsWith('text/event-stream')) {
    for await (const event of decodeEventStream(new Response(body).body)) {
      if (event.event === 'message') {
        assert.ok(!result);
        result = JSON.parse(event.data);
      }
      assert.notEqual(event.event, 'error');
    }
  } else {
    assert.ok(contentType.startsWith('application/json'));
    result = JSON.parse(body.toString('utf8'));
  }
  // Check the newly returned turn only. The previous browser may have asked the same question.
  const { message, sources, session } = result;
  assert.equal(message.role, 'assistant');
  assert.match(message.content, answer);
  assert.equal(
    session.chatHistory.filter((turn) => turn.role === 'assistant').length,
    previous + 1,
  );
  assert.equal(session.chatHistory.at(-1).id, message.id);
  const sent = session.chatHistory.at(-2);
  assert.ok(sent.role === 'user' && sent.content === question);
  // The UI creates one disclosure per cited segment, skipping uncited paragraphs.
  const sourceIds = new Set(
    sources.filter((source) => citation.test(source.title)).map((source) => source.id),
  );
  const index = message.citationSegments
    .filter((segment) => segment.sourceIds.length)
    .findIndex((segment) => segment.sourceIds.some((id) => sourceIds.has(id)));
  assert.ok(index >= 0);
  return index;
}

async function exercise(port, { context, popup, prepare }, state) {
  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(20000);
  const failure = Promise.withResolvers();
  let gate;
  let previous;
  let triggerIndex;
  let posts = 0;
  let replies = 0;
  await context.routeWebSocket('**/*', (socket) => socket.close());
  await context.route(/^https?:/, async (route) => {
    const req = route.request();
    const method = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(req.method())
      ? req.method()
      : 'OTHER';
    const diagnostic = { stage: 'route.origin', method, resource: 'unknown' };
    try {
      if (req.url() === guide && req.method() === 'GET' && req.isNavigationRequest()) {
        diagnostic.stage = 'route.fixture';
        diagnostic.resource = 'article';
        return await route.fulfill({ contentType: 'text/html; charset=utf-8', body: articleHtml });
      }
      const url = new URL(req.url());
      const path = url.pathname;
      assert.ok(url.origin === pinned && !url.username && !url.password && !url.hash);
      diagnostic.resource = resourceKind(url, req.headers());
      diagnostic.stage = 'route.privacy';
      assert.ok(
        !/onboarding-draft|入职|%E5%85%A5%E8%81%8C/i.test(
          req.url() + JSON.stringify(req.headers()) + (req.postData() ?? ''),
        ),
      );
      const chat = req.method() === 'POST' && chatPath.test(path);
      diagnostic.stage = 'route.policy';
      if (req.method() === 'GET') {
        assert.ok((getPath.test(path) || (devFont.test(path) && !url.search)) && !req.postData());
      } else {
        assert.ok(req.method() === 'POST' && !url.search && req.frame() === page.mainFrame());
        if (chat) {
          diagnostic.stage = 'route.send-consent';
          posts++;
          assert.ok(posts === 1 && (await gate?.evaluate((flag) => flag.clicked)));
          diagnostic.stage = 'route.chat-payload';
          assert.deepEqual(req.postDataJSON(), { message: question, webSearchEnabled: false });
        } else if (path === '/api/sessions') {
          assert.deepEqual(req.postDataJSON(), { title: 'Chat 1' });
        } else {
          assert.ok(guidePath.test(path));
          assert.deepEqual(req.postDataJSON(), { webSearchEnabled: false });
        }
      }
      diagnostic.stage = 'route.relay';
      const response = await relay(port, path + url.search, req);
      diagnostic.stage = 'route.redirect';
      assert.ok(response.status < 300 || response.status >= 400);
      if (chat) {
        diagnostic.stage = 'route.chat-response';
        assert.equal(response.status, 200);
        diagnostic.stage = 'route.chat-turn';
        triggerIndex = await checkReply(response, previous);
        replies++;
      }
      diagnostic.stage = 'route.fulfill';
      await route.fulfill(response);
    } catch {
      state.failure ??= diagnostic;
      failure.reject(new Error('Blocked workspace request'));
      await route.abort().catch(() => {});
    }
  });

  async function interact() {
    state.stage = 'page.navigate';
    await Promise.all([
      page.waitForResponse((r) => guidePath.test(new URL(r.url()).pathname)),
      page.goto(workspace),
    ]);
    const input = page.getByRole('textbox', { name: 'Message the onboarding assistant' });
    const send = page.getByRole('button', { name: 'Send message' });
    const preview = page.getByRole('region', { name: 'Imported draft' });
    state.stage = 'page.composer';
    await input.waitFor();
    state.stage = 'page.ready';
    await page.locator('main#workspace-content[aria-busy="false"]').waitFor();
    state.stage = 'page.assistant';
    await page.locator('aside[data-slot="workspace-assistant-panel"]').waitFor();
    state.stage = 'page.empty-input';
    assert.ok((await input.inputValue()) === '');
    state.stage = 'page.pinned-target';
    assert.ok(page.url() === workspace);
    state.stage = 'pair.popup-call';
    const pair = await popup(page);
    state.stage = 'pair.button-ready';
    assert.equal(await pair.control('pair', 'disabled'), false);
    state.stage = 'pair.button-click';
    await pair.click('pair');
    state.stage = 'pair.button-result';
    assert.equal(await pair.control('pair', 'textContent'), 'Disconnect');
    state.stage = 'pair.popup-close';
    await pair.close();
    state.stage = 'page.article';
    const article = await context.newPage();
    await article.goto(guide);
    state.stage = 'draft.popup-call';
    const action = await prepare(article);
    assert.equal(await preview.count(), 0);
    state.stage = 'draft.open-call';
    await action.control('open', 'click()');
    state.stage = 'page.preview';
    await preview.waitFor();
    await action.close();
    assert.ok(page.url() === workspace && (await preview.locator('p').textContent()) === sample);
    assert.ok((await input.inputValue()) === '');
    assert.equal(posts, 0);
    state.stage = 'page.edit';
    await preview.getByRole('button', { name: 'Use draft' }).click();
    await preview.waitFor({ state: 'detached' });
    await send.click({ trial: true });
    assert.ok((await input.inputValue()) === sample);
    await input.fill(question);
    assert.ok((await input.inputValue()) === question);
    const messages = page.locator('[data-role="assistant"]');
    previous = await messages.count();
    const preSendPosts = posts;
    assert.equal(preSendPosts, 0);
    state.stage = 'page.send-click';
    gate = await send.evaluateHandle((button) => {
      const flag = { clicked: false };
      button.addEventListener(
        'click',
        (event) => {
          flag.clicked = event.isTrusted;
        },
        { capture: true, once: true },
      );
      return flag;
    });
    await send.click();
    state.stage = 'page.new-answer';
    const newest = messages.nth(previous);
    await newest.filter({ hasText: answer }).waitFor({ timeout: 40000 });
    state.stage = 'page.new-citation';
    const trigger = newest
      .getByRole('button', { name: /^Show \d+ sources? for/ })
      .nth(triggerIndex);
    await trigger.click();
    const links = page.getByRole('dialog').getByRole('link', { name: citation });
    await links.first().waitFor();
    assert.equal(await messages.count(), previous + 1);
    assert.equal(replies, 1);
    assert.equal(posts, 1);
    return { preSendPosts, chatPosts: posts, newReplies: replies, citations: await links.count() };
  }
  return Promise.race([failure.promise, interact()]);
}

export async function checkNextHandoff(origin) {
  const match = typeof origin === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin);
  if (!match || match[0] !== origin || Number(match[1]) > 65535)
    throw new Error('Invalid loopback origin');
  const port = Number(match[1]);
  const results = [];
  for (const browser of ['chrome', 'edge']) {
    const state = { stage: 'browser.startup' };
    try {
      const counts = await runPackagedBrowser(browser, (driver) => exercise(port, driver, state));
      results.push({ browser, ...counts });
    } catch {
      const details = { browser, ...(state.failure ?? { stage: state.stage }) };
      throw Object.assign(new Error(JSON.stringify(details)), { details });
    }
  }
  return results;
}
