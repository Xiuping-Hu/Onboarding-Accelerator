import assert from 'node:assert/strict';
import { test } from 'node:test';
import { URL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { WORKSPACE } from '../src/draft.js';

import { browserSession } from '../src/platform.js';

// executeScript serializes the function into an isolated world with no module bindings.
function browser() {
  const stored = {};
  const scripts = [];
  const hashes = [];
  const activations = [];
  const workspace = { id: 11, windowId: 1, url: WORKSPACE };
  const article = { id: 12, windowId: 1, url: 'https://example.org/guide?private=omitted' };
  const node = { nodeType: 3, parentElement: { closest: () => null } };
  const range = {
    startContainer: node,
    endContainer: node,
    startOffset: 0,
    endOffset: 9,
    toString: () => 'View help',
  };
  const selection = { rangeCount: 1, isCollapsed: false, getRangeAt: () => range };
  const page = {
    visibilityState: 'visible',
    defaultView: {
      getComputedStyle: () => ({ visibility: 'visible', opacity: '1', getPropertyValue: () => '' }),
    },
    activeElement: null,
    getSelection: () => selection,
    querySelector: (selector) => {
      if (selector === 'main#workspace-content[aria-busy="false"]') return {};
      if (selector === 'aside[data-slot="workspace-assistant-panel"]') return {};
      return null;
    },
  };
  node.getRootNode = () => page;
  const state = { active: workspace, documentId: 'original', ready: true, denied: false };
  const api = {
    tabs: {
      query: async () => [state.active],
      get: async () => workspace,
      update: async (id, options) => activations.push([id, options]),
    },
    storage: {
      session: {
        get: async (key) => ({ [key]: stored[key] }),
        set: async (entry) => Object.assign(stored, entry),
        remove: async (key) => delete stored[key],
      },
    },
    scripting: {
      async executeScript({ target, func, args }) {
        scripts.push(target);
        if (
          state.denied ||
          (target.documentIds && !target.documentIds.includes(state.documentId))
        ) {
          throw new Error('Script unavailable');
        }
        const tab = target.tabId === workspace.id ? workspace : article;
        const location = {
          href: tab.url,
          protocol: new URL(tab.url).protocol,
          set hash(value) {
            hashes.push(value);
          },
        };
        const document = state.ready ? page : { querySelector: () => null };
        const inject = runInNewContext('(' + func.toString() + ')', { document, location });
        const result = inject(...args);
        state.result = result;
        return [{ documentId: state.documentId, frameId: 0, result }];
      },
    },
  };
  return {
    api,
    workspace,
    article,
    state,
    page,
    range,
    node,
    stored,
    scripts,
    hashes,
    activations,
  };
}

test('opening the popup never injects scripts, reads selections or navigates', async () => {
  const b = browser();
  b.state.active = b.article;
  const popup = await browserSession(b.api);
  assert.equal(popup.connected, false);
  assert.deepEqual([b.scripts, b.hashes, b.activations], [[], [], []]);
  assert.deepEqual(b.stored, {});
});

test('read only an explicit single text selection in the top-level HTTP(S) page', async () => {
  const b = browser();
  b.state.active = b.article;
  const popup = await browserSession(b.api);
  assert.equal(await popup.readSelection(), 'View help');
  assert.deepEqual(b.scripts, [{ tabId: 12 }]);
  assert.deepEqual(b.stored, {});
  b.range.toString = () => 'password=example';
  assert.equal(await popup.readSelection(), '');
  assert.equal(b.state.result, '');
  let reads = 0;
  b.range.toString = () => {
    reads++;
    return 'blocked';
  };
  b.range.endOffset = 1001;
  assert.equal(await popup.readSelection(), '');
  b.range.endOffset = 9;
  b.range.endContainer = { nodeType: 3 };
  assert.equal(await popup.readSelection(), '');
  b.range.endContainer = b.node;
  b.node.parentElement.isContentEditable = true;
  assert.equal(await popup.readSelection(), '');
  b.node.parentElement.isContentEditable = false;
  b.node.parentElement.checkVisibility = () => false;
  assert.equal(await popup.readSelection(), '');
  b.node.parentElement.checkVisibility = () => true;
  for (const element of ['input', 'textarea', 'form', '[contenteditable]', '[role~="textbox" i]']) {
    b.node.parentElement.closest = (selector) => (selector.includes(element) ? {} : null);
    assert.equal(await popup.readSelection(), '', element);
  }
  b.node.parentElement.closest = () => null;
  b.page.activeElement = { closest: () => ({}) };
  assert.equal(await popup.readSelection(), '');
  b.page.activeElement = null;
  b.article.url = 'file:///private';
  assert.equal(await popup.readSelection(), '');
  assert.equal(reads, 0);
});

test('denied access and empty selection return to manual editing without opening anything', async () => {
  const b = browser();
  b.state.active = b.article;
  const popup = await browserSession(b.api);
  b.page.getSelection = () => null;
  assert.equal(await popup.readSelection(), '');
  b.state.denied = true;
  assert.equal(await popup.readSelection(), '');
  assert.deepEqual([b.hashes, b.activations], [[], []]);
});

test('manual selection never reads visually masked text or an editor with fallback ARIA roles', async () => {
  const b = browser();
  b.state.active = b.article;
  const popup = await browserSession(b.api);
  let reads = 0;
  b.range.toString = () => {
    reads++;
    return 'Synthetic sample';
  };
  let mask = 'disc';
  b.page.defaultView = {
    getComputedStyle: () => ({
      getPropertyValue: (name) => (name === '-webkit-text-security' ? mask : ''),
    }),
  };
  assert.equal(await popup.readSelection(), '');
  mask = 'none';
  for (const role of ['textbox', 'searchbox', 'combobox', 'spinbutton']) {
    // A role list such as "textbox presentation" requires token matching.
    b.node.parentElement.closest = (selector) =>
      selector.includes('[role~="' + role + '" i]') ? {} : null;
    assert.equal(await popup.readSelection(), '', role);
  }
  assert.equal(reads, 0);
  b.node.parentElement.closest = () => null;
  assert.equal(await popup.readSelection(), 'Synthetic sample');
});

test('a quoted password does not leave the selected document', async () => {
  const b = browser();
  b.state.active = b.article;
  const popup = await browserSession(b.api);
  b.range.toString = () => '{"password":"synthetic"}';
  assert.equal(await popup.readSelection(), '');
  assert.equal(b.state.result, '');
});

test('a pending login or loading tab blocks pairing and handoff before script injection', async () => {
  for (const transition of [
    { pendingUrl: new URL('/login', WORKSPACE).href },
    { status: 'loading' },
  ]) {
    const b = browser();
    assert.ok(await (await browserSession(b.api)).connect());
    Object.assign(b.workspace, transition);
    b.state.active = b.article;
    const popup = await browserSession(b.api);
    assert.equal(await popup.openDraft('Review', 'Review'), false);
    b.state.active = b.workspace;
    assert.equal(await (await browserSession(b.api)).connect(), false);
    assert.equal(b.scripts.length, 1);
    assert.deepEqual([b.hashes, b.activations], [[], []]);
  }
});

test('a workspace signing out refuses a draft even before its URL changes', async () => {
  const b = browser();
  const popup = await browserSession(b.api);
  assert.ok(await popup.connect());
  const ready = b.page.querySelector;
  b.page.querySelector = (selector) =>
    selector === 'button[aria-label="Sign out"]:disabled' ? {} : ready(selector);
  assert.equal(await popup.openDraft('Review', 'Review'), false);
  assert.equal(await popup.connect(), false);
  assert.deepEqual([b.hashes, b.activations], [[], []]);
});

test('pair a signed-in workspace, review edited text, write only the encoded fragment once', async () => {
  const b = browser();
  const original = await browserSession(b.api);
  assert.ok(await original.connect());
  assert.deepEqual(b.hashes, []);
  b.state.active = b.article;
  const popup = await browserSession(b.api);
  assert.equal(popup.connected, true);
  const selected = await popup.readSelection();
  const draft = 'Help #1? & + / %\n好';
  for (const [value, consent] of [
    [draft, null],
    [draft, selected],
    ['password: example', 'password: example'],
    ['a'.repeat(1001), 'a'.repeat(1001)],
  ]) {
    assert.equal(await popup.openDraft(value, consent), false);
  }
  const elementInput = { type: 'element', text: 'Review this step' };
  assert.equal(await popup.openDraft(elementInput, elementInput), false);
  assert.deepEqual([b.hashes, b.activations], [[], []]);
  assert.ok(await popup.openDraft(draft, draft));
  assert.deepEqual(b.hashes, [
    '#onboarding-draft=Help%20%231%3F%20%26%20%2B%20%2F%20%25%0A%E5%A5%BD',
  ]);
  assert.deepEqual(b.activations, [[11, { active: true }]]);
  assert.deepEqual(Object.values(b.stored), [{ tabId: 11, documentId: 'original' }]);
  await popup.disconnect();
  assert.deepEqual(b.stored, {});
  assert.equal(await popup.openDraft(draft, draft), false);
});

test('never pair or hand off to a different URL, window, document or unready workspace', async () => {
  for (const change of [
    (b) => {
      b.workspace.url = 'https://other.example.org/workspace';
    },
    (b) => {
      b.workspace.url += '?redirect=other';
    },
    (b) => {
      b.workspace.url += '#other';
    },
    (b) => {
      b.workspace.url += '/tasks';
    },
    (b) => {
      b.workspace.url = new URL('/login', WORKSPACE).href;
    },
    (b) => {
      b.state.ready = false;
    },
    (b) => {
      b.state.denied = true;
    },
    (b) => {
      b.state.documentId = 'reloaded';
    },
    (b) => {
      b.workspace.windowId = 2;
    },
  ]) {
    const b = browser();
    assert.ok(await (await browserSession(b.api)).connect());
    b.state.active = b.article;
    const popup = await browserSession(b.api);
    change(b);
    assert.equal(await popup.openDraft('Guide', 'Guide'), false);
    assert.deepEqual([b.hashes, b.activations], [[], []]);
    assert.equal(await popup.connect(), false);
  }
});

test('retain the new draft locally when the workspace is still reviewing a previous import', async () => {
  const b = browser();
  const popup = await browserSession(b.api);
  assert.ok(await popup.connect());
  const ready = b.page.querySelector;
  b.page.querySelector = (selector) =>
    selector === 'section[aria-label="Imported draft"]' ? {} : ready(selector);
  assert.equal(await popup.openDraft('Next', 'Next'), false);
  assert.deepEqual([b.hashes, b.activations], [[], []]);
});

test('selection in hidden script or style text stays on the page', async () => {
  const b = browser();
  b.state.active = b.article;
  const popup = await browserSession(b.api);
  for (const tag of ['script', 'style', 'noscript']) {
    b.node.parentElement.closest = (selector) => (selector.split(',').includes(tag) ? {} : null);
    assert.equal(await popup.readSelection(), '', tag);
  }
});
