import assert from 'node:assert/strict';
import { argv } from 'node:process';
import test from 'node:test';
import { createAnswerPanel } from './panel.mjs';
import {
  content,
  createdAt,
  path,
  question,
  replyId,
  saved,
  session,
  sources,
  citationSegments,
} from './sample.mjs';

// Everything below is synthetic. The only transport is this local Fetch implementation.
const { Response } = globalThis;

function fixture(read, display = () => {}, initialSession = session) {
  const calls = [];
  const posted = [];
  let reads = 0;
  const panel = createAnswerPanel({
    session: initialSession,
    display,
    async fetch(url, init) {
      const method = init.method;
      calls.push([method, url]);
      if (method === 'POST') posted.push(init);
      assert.equal(init.credentials, 'same-origin');
      assert.equal(init.redirect, 'error');
      assert.equal(init.signal.aborted, false);
      if (url === '/api/ask' && method === 'POST') {
        assert.deepEqual(JSON.parse(init.body), { question, webSearchEnabled: false });
        return Response.json({ answer: content, sources, citationSegments });
      }
      if (url === path + '/chat' && method === 'POST') {
        // The stream ends before the final message arrives.
        return new Response('event: status\ndata: {"status":"processing"}\n\n', {
          headers: { 'Content-Type': 'text/event-stream', 'x-assistant-message-id': replyId },
        });
      }
      if (url === path && method === 'GET') {
        assert.equal(init.cache, 'no-store');
        assert.equal(init.body, undefined);
        return read(++reads);
      }
      throw new Error('Unexpected fixture request');
    },
  });
  return { panel, calls, posted };
}

test('Ask once, then recover a saved answer with two reads and one chat POST', async () => {
  const states = [];
  const { panel, calls, posted } = fixture(
    (read) => Response.json(read === 1 ? session : saved),
    (view) => states.push(view.state),
  );
  await panel.ask(question);
  await Promise.all([panel.send(question), panel.send(question)]);
  assert.deepEqual(states, ['loading', 'ready', 'loading', 'checking', 'ready']);
  assert.deepEqual(calls, [
    ['POST', '/api/ask'],
    ['POST', path + '/chat'],
    ['GET', path],
    ['GET', path],
  ]);
  assert.deepEqual(JSON.parse(posted[1].body), { message: question, webSearchEnabled: false });
  assert.equal(posted[1].headers.Accept, 'text/event-stream');
  assert.deepEqual(
    panel.usage().find(({ tag }) => tag === 'citations'),
    {
      tag: 'citations',
      version: 1,
      askUses: 1,
      chatUses: 1,
    },
  );
  panel.close();
  assert.deepEqual(panel.usage(), []);
});

test('a changed prior answer clears the display even when the new turn was never confirmed', async () => {
  const previous = {
    ...saved,
    chatHistory: [saved.chatHistory[0], { ...saved.chatHistory[1], id: 'previous' }],
  };
  const withdrawn = {
    ...previous,
    chatHistory: [
      previous.chatHistory[0],
      {
        id: 'previous',
        role: 'assistant',
        createdAt,
        content: 'This earlier answer is unavailable.',
        sources: [],
        sourceLinkStatus: 'unavailable',
      },
    ],
  };
  const views = [];
  const { panel, calls } = fixture(
    () => Response.json(withdrawn),
    (view) => views.push(view),
    previous,
  );
  await panel.send(question);
  assert.deepEqual(views, [
    { state: 'loading' },
    { state: 'checking' },
    { state: 'unavailable' },
    { state: 'refresh' },
  ]);
  assert.deepEqual(calls, [
    ['POST', path + '/chat'],
    ['GET', path],
  ]);
});

test('denied and unrelated replies replace the old display and block another chat send', async () => {
  for (const denied of [true, false]) {
    const other = {
      ...saved,
      chatHistory: [saved.chatHistory[0], { ...saved.chatHistory[1], id: 'other' }],
    };
    let visible;
    const { panel, calls } = fixture(
      () => (denied ? new Response(null, { status: 403 }) : Response.json(other)),
      (view) => {
        visible = view;
      },
    );
    await panel.ask(question);
    assert.equal(visible.state, 'ready');
    await panel.send(question);
    await panel.send(question);
    assert.deepEqual(visible, { state: denied ? 'denied' : 'refresh' });
    assert.equal(calls.length, 3);
  }
});

test('closing the panel discards a pending read even if the transport returns late', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  let visible;
  const { panel, calls } = fixture(
    () => {
      waiting.resolve();
      return promise;
    },
    (view) => {
      visible = view;
    },
  );
  const sending = panel.send(question);
  await waiting.promise;
  panel.close();
  resolve(Response.json(saved));
  await sending;
  assert.deepEqual(visible, { state: 'closed' });
  assert.equal(calls.length, 2);
});

if (argv.includes('--components')) {
  test('Slate confirmation supplies plain text and OpenUI renders only the confirmed answer', async () => {
    const { toPlainText } = await import('../slate-draft/dist/index.js');
    const { toOpenUIAnswer } = await import('../openui/dist/index.js');
    let visible;
    const { panel, calls, posted } = fixture(
      () => Response.json(saved),
      (view) => {
        visible = view.state === 'ready' ? toOpenUIAnswer(view.input) : null;
      },
    );
    const draft = toPlainText([
      {
        type: 'paragraph',
        children: [{ text: 'Where do I ' }, { text: 'request access?', bold: true }],
      },
    ]);
    assert.equal(draft, question);
    assert.deepEqual(calls, []);
    await panel.send(draft);
    assert.deepEqual(JSON.parse(posted[0].body), { message: question, webSearchEnabled: false });
    assert.deepEqual(visible.paragraphs, [
      {
        text: content,
        citations: [{ number: 1, title: sources[0].title }],
      },
    ]);
    panel.close();
    assert.equal(visible, null);
  });
}
