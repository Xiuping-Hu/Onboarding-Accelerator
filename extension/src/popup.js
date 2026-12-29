/* global chrome, document, window */
import { bindDraftReview, WORKSPACE } from './draft.js';
import { browserSession } from './platform.js';

/** @param {string} id */
function element(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error('Missing popup control.');
  return node;
}

const draft = /** @type {HTMLTextAreaElement} */ (element('draft'));
const confirm = /** @type {HTMLInputElement} */ (element('confirm'));
const pair = /** @type {HTMLButtonElement} */ (element('pair'));
const read = /** @type {HTMLButtonElement} */ (element('read'));
const pick = /** @type {HTMLButtonElement} */ (element('pick'));
const clear = /** @type {HTMLButtonElement} */ (element('clear'));
const open = /** @type {HTMLButtonElement} */ (element('open'));
const status = element('status');
element('url').textContent = WORKSPACE;

/** @type {Awaited<ReturnType<typeof browserSession>> | undefined} */
let session;
let busy = false;
const review = bindDraftReview(
  { draft, confirm, open, count: element('count'), issue: element('issue') },
  () => {
    status.textContent = '';
    render();
  },
);

function render() {
  review.render(!!session?.connected, busy);
  element('guide').textContent = session?.connected
    ? 'Paired in this window. Keep the workspace tab open.'
    : 'Connect here from your signed-in workspace, then select text in another tab.';
  pair.textContent = session?.connected ? 'Disconnect' : 'Connect this tab';
  pair.disabled = busy || !session;
  read.disabled = busy || !session || !!draft.value;
  pick.disabled = read.disabled;
  clear.disabled = busy || !draft.value;
}

/** @param {() => Promise<string>} action */
async function run(action) {
  if (busy) return;
  busy = true;
  render();
  try {
    status.textContent = await action();
  } catch {
    status.textContent =
      'Extension access unavailable. Copy your reviewed draft manually before closing.';
  } finally {
    busy = false;
    render();
  }
}

clear.onclick = () => {
  draft.value = '';
  review.reset();
  draft.focus();
};
pair.onclick = () =>
  run(async () => {
    review.reset();
    if (session?.connected) {
      await session.disconnect();
      return 'Disconnected.';
    }
    return (await session?.connect())
      ? ''
      : 'Open the workspace URL above and wait for the assistant to load.';
  });
pick.onclick = () =>
  run(async () => {
    review.reset();
    if (!(await session?.pickElement())) {
      return 'Cannot pick here. Highlight text on a regular web page or type below.';
    }
    window.close();
    return '';
  });
read.onclick = () =>
  run(async () => {
    review.reset();
    const text = await session?.readSelection();
    if (!text || !review.preview(text))
      return 'No usable selection. Select one short passage outside a form, or type it here.';
    return '';
  });
open.onclick = () =>
  run(async () => {
    const opened = await session?.openDraft(draft.value, review.reviewedText);
    if (opened) draft.value = '';
    review.reset();
    return opened
      ? 'Check the workspace. No message was sent.'
      : 'Copy the draft before closing. Finish any pending review or reconnect from the workspace.';
  });

void run(async () => {
  session = await browserSession(chrome);
  return '';
});
