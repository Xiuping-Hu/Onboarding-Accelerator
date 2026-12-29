import { ChatHttpError, ChatStreamError } from '../../packages/assistant-sdk/dist/index.js';
import { question, session } from './sample.mjs';
import { simulate } from './simulate.mjs';
import { sendStreamTurn } from './stream.mjs';

const { document } = globalThis;
const byId = (id) => document.getElementById(id);
const scenario = byId('scenario');
const send = byId('send');
const cancel = byId('cancel');
const reply = byId('reply');
const status = byId('status');
const error = byId('error');
const progress = {
  connected: 'Connected. Waiting for a complete status event…',
  processing: 'Processing. Partial frames stay hidden until a saved reply is verified.',
  checking: 'Stream interrupted. Checking saved history without resending…',
};
let current;

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function display({ message, sources }) {
  reply.replaceChildren(element('h2', 'Saved reply'), element('p', message.content));
  if (sources.length) {
    const list = document.createElement('ol');
    for (const source of sources) {
      const item = document.createElement('li');
      item.append(element('strong', source.title), element('p', source.excerpt));
      list.append(item);
    }
    reply.append(element('h2', 'Sources'), list);
  }
}

function setBusy(active) {
  send.disabled = scenario.disabled = active;
  cancel.disabled = !active;
  reply.setAttribute('aria-busy', String(active));
}

byId('question').textContent = question;
send.addEventListener('click', async () => {
  if (current) return;
  const controller = new globalThis.AbortController();
  current = controller;
  reply.replaceChildren();
  error.textContent = '';
  status.textContent = 'Connecting…';
  setBusy(true);
  cancel.focus();
  try {
    const { reply: saved, recovered } = await sendStreamTurn({
      session,
      message: question,
      fetch: simulate(scenario.value),
      signal: controller.signal,
      progress: (state) => {
        status.textContent = progress[state];
      },
      onHistoryRedacted: () => reply.replaceChildren(),
    });
    controller.signal.throwIfAborted();
    display(saved);
    status.textContent = recovered
      ? 'Recovered from saved history. Message ID verified.'
      : 'Saved reply received. Message ID verified.';
  } catch (cause) {
    reply.replaceChildren();
    if (controller.signal.aborted) {
      status.textContent = 'Cancelled. Reading stopped. A submitted turn may still be saved.';
    } else {
      status.textContent = 'No reply displayed.';
      if (cause instanceof ChatStreamError || cause instanceof ChatHttpError) {
        error.textContent =
          'The server could not complete the request. Check the session before retrying.';
      } else {
        error.textContent =
          'Could not verify the saved reply and its message ID. Refresh the session.';
      }
    }
  } finally {
    current = undefined;
    const restore = document.activeElement === cancel;
    setBusy(false);
    if (restore) send.focus();
  }
});
cancel.addEventListener('click', () => current?.abort());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && current) current.abort();
});
