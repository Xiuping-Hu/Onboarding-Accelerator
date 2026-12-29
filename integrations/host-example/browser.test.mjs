import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { URL } from 'node:url';
import userEvent from '@testing-library/user-event';
import { JSDOM } from 'jsdom';
import { path, question, replyId, saved, session, sources } from './sample.mjs';
import { sendStreamTurn } from './stream.mjs';

const html = readFileSync(new URL('./dist/index.html', import.meta.url), 'utf8');

function openDemo(t) {
  const timers = new Map();
  const requests = [];
  let next = 0;
  const { window } = new JSDOM(html, {
    runScripts: 'dangerously',
    beforeParse(window) {
      for (const name of [
        'Response',
        'ReadableStream',
        'TextEncoder',
        'TextDecoder',
        'AbortController',
      ])
        window[name] = globalThis[name];
      window.fetch = (...args) => {
        requests.push(args);
        throw new Error('No network in the demo');
      };
      // Advance the bundled demo one stream chunk or SDK recovery delay at a time.
      window.setTimeout = (fn) => {
        timers.set(++next, fn);
        return next;
      };
      window.clearTimeout = (id) => timers.delete(id);
    },
  });
  const { document } = window;
  const byId = (id) => document.getElementById(id);
  t.after(() => {
    window.close();
    assert.deepEqual(requests, []);
    assert.equal(timers.size, 0);
  });
  async function tick() {
    const [key, run] = timers.entries().next().value ?? [];
    assert.ok(run, 'expected a pending stream chunk or recovery delay');
    timers.delete(key);
    run();
    await setImmediate();
  }
  return {
    document,
    user: userEvent.setup({ document }),
    scenario: byId('scenario'),
    send: byId('send'),
    cancel: byId('cancel'),
    status: document.querySelector('[role=status]'),
    alert: document.querySelector('[role=alert]'),
    reply: byId('reply'),
    tick,
    async finish() {
      for (let i = 0; i < 8 && timers.size; i++) await tick();
      assert.equal(byId('send').disabled, false);
    },
  };
}

test('standalone page has one pinned local script and no external resources', (t) => {
  const { document } = openDemo(t);
  assert.equal(document.querySelectorAll('[src], [href], input, textarea').length, 0);
  assert.equal(document.scripts.length, 1);
  const hash = createHash('sha256').update(document.scripts[0].textContent).digest('base64');
  const policy = document.querySelector('meta[http-equiv="Content-Security-Policy"]').content;
  assert.ok(policy.includes("default-src 'none'"));
  assert.ok(policy.includes("script-src 'sha256-" + hash + "'"));
});

test('Enter starts one turn and a partial status or message never reveals a reply', async (t) => {
  const { user, document, send, cancel, status, reply, tick, finish } = openDemo(t);
  await user.tab();
  await user.tab();
  assert.equal(document.activeElement, send);
  await user.keyboard('{Enter}');
  assert.equal(document.activeElement, cancel);
  assert.equal(send.disabled, true);
  assert.match(status.textContent, /connected/i);
  await tick();
  assert.match(status.textContent, /processing/i);
  await tick();
  assert.match(status.textContent, /processing/i);
  assert.equal(reply.textContent, '');
  await finish();
  assert.match(status.textContent, /saved.*ID verified/i);
  assert.match(reply.textContent, /Use the portal/);
  assert.equal(reply.querySelectorAll('li').length, 1);
  assert.match(reply.textContent, /Example handbook/);
  assert.equal(document.activeElement, send);
});

test('interruption waits for a matching read before displaying the saved answer', async (t) => {
  const { user, scenario, send, status, reply, tick, finish } = openDemo(t);
  await user.selectOptions(scenario, 'recover');
  await user.click(send);
  await tick();
  await tick();
  await tick();
  assert.match(status.textContent, /interrupted.*checking/i);
  assert.equal(reply.textContent, '');
  await finish();
  assert.match(status.textContent, /recovered.*ID verified/i);
  assert.match(reply.textContent, /Use the portal/);
  assert.equal(reply.querySelectorAll('li').length, 1);
});

test('Escape during streaming and Cancel during recovery stop all pending work', async (t) => {
  const { user, scenario, send, cancel, status, reply, tick, finish } = openDemo(t);
  await user.click(send);
  await tick();
  await user.keyboard('{Escape}');
  assert.match(status.textContent, /cancelled/i);
  await user.selectOptions(scenario, 'recover');
  await user.click(send);
  await tick();
  await tick();
  await tick();
  await user.click(cancel);
  assert.match(status.textContent, /cancelled/i);
  assert.equal(reply.textContent, '');
  await finish();
});

test('cancelling before the handshake is consumed releases the pending stream', async (t) => {
  const { send, cancel, status, reply } = openDemo(t);
  send.click();
  cancel.click();
  await setImmediate();
  assert.match(status.textContent, /cancelled/i);
  assert.equal(reply.textContent, '');
});

test('wrong frame ID, another saved turn, and a terminal error clear the old answer', async (t) => {
  const { user, scenario, send, alert, reply, finish } = openDemo(t);
  await user.click(send);
  await finish();
  assert.match(reply.textContent, /Example handbook/);
  for (const [option, reason] of [
    ['mismatch', /message ID/i],
    ['unrelated', /message ID/i],
    ['error', /server/i],
  ]) {
    await user.selectOptions(scenario, option);
    await user.click(send);
    assert.equal(reply.textContent, '');
    await finish();
    assert.match(alert.textContent, reason);
    assert.equal(reply.textContent, '');
    assert.doesNotMatch(alert.textContent, /portal|handbook|CHAT_FAILED/i);
  }
});

test('strict host withholds a complete or recovered turn without the SSE handshake ID', async () => {
  for (const interrupted of [false, true]) {
    const calls = [];
    const message = saved.chatHistory.at(-1);
    const record =
      'event: message\ndata: ' +
      JSON.stringify({ message, sources, session: saved }) +
      '\nid: ' +
      replyId +
      '\n\n';
    const controller = new globalThis.AbortController();
    const states = [];
    await assert.rejects(
      sendStreamTurn({
        session,
        message: question,
        signal: controller.signal,
        progress: (state) => states.push(state),
        async fetch(url, init) {
          calls.push([init.method, url]);
          if (init.method === 'GET') return globalThis.Response.json(saved);
          return new globalThis.Response(interrupted ? record.slice(0, -1) : record, {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        },
      }),
      /No verified saved answer/,
    );
    assert.deepEqual(states, interrupted ? ['connected', 'checking'] : ['connected']);
    assert.deepEqual(
      calls,
      interrupted
        ? [
            ['POST', path + '/chat'],
            ['GET', path],
          ]
        : [['POST', path + '/chat']],
    );
  }
});
