import assert from 'node:assert/strict';
import { test } from 'node:test';
/* global AbortController */
import { runInNewContext } from 'node:vm';
import { browserSession } from '../src/platform.js';
import { readElementInput } from '../src/picker.js';

class FakeElement {}
class Click {}
class Key {}
function gesture(type, target, options = {}) {
  return Object.assign(type === 'click' ? new Click() : new Key(), {
    type,
    target,
    eventPhase: 2,
    isTrusted: true,
    button: 0,
    clientX: 80,
    clientY: 50,
    preventDefault() {},
    stopPropagation() {},
    ...options,
  });
}

// A minimal top-level page. Only the explicit test gesture is trusted.
function surface() {
  const listeners = new Map();
  return {
    style: {},
    children: [],
    append(...nodes) {
      this.children.push(...nodes);
    },
    setAttribute() {},
    focus() {},
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
    remove() {
      this.removed = true;
    },
    addEventListener(name, handler, options) {
      listeners.set(name, { handler, signal: options.signal });
    },
    fire(name, event = {}) {
      const entry = listeners.get(name);
      if (entry && !entry.signal.aborted) entry.handler(gesture(name, this, event));
    },
  };
}

async function fixture() {
  const window = Object.assign(surface(), {
    innerWidth: 160,
    innerHeight: 100,
    navigation: surface(),
  });
  window.top = window;
  const document = Object.assign(surface(), {
    visibilityState: 'visible',
    documentElement: surface(),
  });
  const location = { protocol: 'https:', href: 'https://example.org/info' };
  const state = { text: 'Open your guide', reads: 0, stored: [], hits: [], selection: null };
  const node = {
    nodeType: 3,
    get length() {
      return state.text.length;
    },
  };
  const element = Object.assign(new FakeElement(), {
    ownerDocument: document,
    localName: 'p',
    childNodes: [node],
    firstChild: node,
    parentElement: null,
    getRootNode: () => document,
    closest: () => null,
  });
  node.parentElement = element;
  node.getRootNode = () => document;
  const style = {
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    webkitTextSecurity: 'none',
    getPropertyValue(key) {
      return key === '-webkit-text-security' ? this.webkitTextSecurity : '';
    },
  };
  const rect = { left: 20, top: 40, right: 140, bottom: 60, width: 120, height: 20 };
  const range = {
    startContainer: node,
    endContainer: node,
    startOffset: 0,
    endOffset: 15,
    selectNodeContents(target) {
      assert.equal(target, node);
    },
    getClientRects: () => [rect],
    toString() {
      state.reads++;
      return state.text;
    },
  };
  document.createRange = () => range;
  document.createElement = (tag) => {
    const el = surface();
    if (tag === 'dialog') state.dialog = el;
    if (tag === 'button') state.cancel = el;
    return el;
  };
  document.getElementById = () => null;
  document.elementFromPoint = (x, y) => {
    state.hits.push([x, y]);
    return element;
  };
  document.getSelection = () => ({
    rangeCount: state.selection ? 1 : 0,
    getRangeAt: () => state.selection,
    removeAllRanges() {
      state.selection = null;
    },
    addRange(value) {
      state.selection = value;
    },
  });
  const env = {
    window,
    document,
    location,
    MouseEvent: Click,
    KeyboardEvent: Key,
    HTMLElement: FakeElement,
    AbortController,
    getComputedStyle: () => style,
    setTimeout: (fn) => {
      state.timeout = fn;
      return 7;
    },
    clearTimeout: () => {
      state.timeout = undefined;
    },
  };
  const popup = await browserSession({
    tabs: { query: async () => [{ id: 9, windowId: 2, url: location.href }] },
    storage: { session: { get: async () => ({}), set: async (value) => state.stored.push(value) } },
    scripting: {
      async executeScript({ target, func, args }) {
        assert.deepEqual(target, { tabId: 9 });
        const injected = runInNewContext('(' + func.toString() + ')', env);
        return [{ frameId: 0, result: injected(...args) }];
      },
    },
  });
  return { state, document, window, location, node, element, style, rect, popup, env };
}

async function directInput(t) {
  const b = await fixture();
  for (const name of [
    'window',
    'document',
    'location',
    'MouseEvent',
    'KeyboardEvent',
    'HTMLElement',
    'getComputedStyle',
  ]) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: b.env[name] });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  const read = (event = gesture('click', b.element)) => readElementInput(b.element, event);
  return { ...b, read };
}

test('element input returns only validated leaf text, never metadata, a selection or an action', async (t) => {
  const b = await directInput(t);
  for (const field of [
    'id',
    'className',
    'innerHTML',
    'outerHTML',
    'textContent',
    'title',
    'dataset',
    'href',
  ]) {
    Object.defineProperty(b.element, field, {
      get() {
        throw Error('metadata read');
      },
    });
  }
  for (const tag of ['p', 'h3', 'li', 'td', 'span']) {
    b.element.localName = tag;
    b.state.text = '入职 #3 & + %20';
    assert.deepEqual(b.read(), { type: 'element', text: b.state.text });
  }
  b.document.activeElement = b.element;
  b.state.text = '📎'.repeat(500);
  assert.deepEqual(b.read(gesture('keydown', b.element, { key: 'Enter' })), {
    type: 'element',
    text: b.state.text,
  });
  b.state.text += 'a';
  assert.equal(b.read(), null);
  assert.equal(b.state.selection, null);
  assert.deepEqual(b.state.stored, []);
});

test('direct input requires a live trusted gesture on the actual target before inspection', async (t) => {
  const b = await directInput(t);
  for (const event of [
    null,
    {},
    { ...gesture('click', b.element) },
    gesture('click', b.element, { eventPhase: 0 }),
    gesture('click', b.element, { isTrusted: false }),
    gesture('click', b.element, { button: 2 }),
    gesture('click', b.element, { clientX: 2 }),
    gesture('click', {}),
    gesture('keydown', b.element, { key: 'Enter' }),
    gesture('keydown', b.element, { key: 'ArrowUp' }),
  ])
    assert.equal(b.read(event), null);
  for (const value of [null, {}, 'p', b.node, { ...b.element }])
    assert.equal(readElementInput(value, gesture('click', value)), null);
  b.element.ownerDocument = {};
  assert.equal(b.read(), null);
  assert.equal(b.state.reads, 0);
});

test('the API and injected picker reject the same unsafe page text, even if selected manually', async (t) => {
  const b = await directInput(t);
  for (const text of [
    'https://example.test/path',
    'Visit www.example.org',
    '<span>Help</span>',
    '#employee-card',
    'div > .private',
    '[data-user="demo"]',
    'Employee ID: AB-17',
    'person@example.org',
    'token=example',
    '\u200b',
    '  ',
  ]) {
    b.state.text = text;
    assert.equal(b.read(), null);
    assert.ok(await b.popup.pickElement());
    b.state.dialog.fire('click');
    assert.equal(b.state.selection, null);
    b.state.selection = b.document.createRange();
    assert.equal(await b.popup.readSelection(), '');
  }
  assert.deepEqual(b.state.stored, []);
});

test('a visible pick cannot be imported after it becomes hidden, obscured or private', async () => {
  for (const change of [
    (b) => {
      b.rect.top = -12;
    },
    (b) => {
      b.document.elementFromPoint = () => null;
    },
    (b) => {
      b.element.closest = (selector) => (selector.includes('[data-user-id]') ? {} : null);
    },
    (b) => {
      b.style.filter = 'blur(9px)';
    },
    (b) => {
      b.style.opacity = '0';
    },
    (b) => {
      b.style.webkitTextSecurity = 'disc';
    },
    (b) => {
      b.style.visibility = 'hidden';
    },
    (b) => {
      b.element.closest = (selector) => (selector.includes('[data-private]') ? {} : null);
    },
  ]) {
    const b = await fixture();
    assert.ok(await b.popup.pickElement());
    b.state.dialog.fire('click');
    assert.ok(b.state.selection);
    const reads = b.state.reads;
    change(b);
    assert.equal(await b.popup.readSelection(), '');
    assert.equal(b.state.reads, reads);
  }
});

test('one trusted click highlights one visible leaf and only a later popup action imports it', async () => {
  const { popup, state } = await fixture();
  assert.equal(typeof popup.pickElement, 'function');
  assert.equal(await popup.pickElement(), true);
  assert.equal(state.reads, 0);
  state.dialog.fire('click', { isTrusted: false });
  assert.equal(state.hits.length, 0);
  state.dialog.fire('click');
  assert.ok(state.selection);
  assert.ok(state.dialog.removed);
  assert.equal(state.timeout, undefined);
  const reads = state.reads;
  state.dialog.fire('click');
  assert.equal(state.reads, reads);
  assert.equal(await popup.readSelection(), 'Open your guide');
  assert.deepEqual(state.stored, []);
});

test('keyboard aiming waits for Enter before checking the targeted element', async () => {
  const { popup, state } = await fixture();
  assert.ok(await popup.pickElement());
  state.dialog.fire('keydown', { key: 'ArrowRight' });
  assert.equal(state.hits.length, 0);
  state.dialog.fire('keydown', { key: 'Enter' });
  assert.ok(state.hits[0][0] > 80);
  assert.ok(state.selection);
});

test('Escape, Cancel, page changes, tab switch and expiry remove the picker and its handlers', async () => {
  for (const stop of [
    (b) => b.state.dialog.fire('keydown', { key: 'Escape' }),
    (b) => b.state.dialog.fire('click', { target: b.state.cancel }),
    (b) => b.window.fire('pagehide'),
    (b) => b.window.fire('hashchange'),
    (b) => b.window.fire('popstate'),
    (b) => b.window.navigation.fire('navigate'),
    (b) => b.document.fire('visibilitychange'),
    (b) => b.state.timeout(),
  ]) {
    const b = await fixture();
    assert.ok(await b.popup.pickElement());
    stop(b);
    assert.ok(b.state.dialog.removed);
    assert.equal(b.state.timeout, undefined);
    b.state.dialog.fire('click');
    assert.equal(b.state.hits.length, 0);
    assert.equal(b.state.reads, 0);
  }
});

test('reject hidden, offscreen, mixed, interactive or cross-frame nodes before reading text', async () => {
  for (const change of [
    (b) => {
      b.style.visibility = 'hidden';
    },
    (b) => {
      b.style.opacity = '0';
    },
    (b) => {
      b.style.color = 'rgba(255, 0, 0, 0)';
    },
    (b) => {
      b.style.filter = 'blur(10px)';
    },
    (b) => {
      b.style.clipPath = 'inset(100%)';
    },
    (b) => {
      b.style.display = 'none';
    },
    (b) => {
      b.style.webkitTextSecurity = 'disc';
    },
    (b) => {
      b.rect.bottom = 300;
    },
    (b) => {
      b.element.getRootNode = () => ({});
    },
    (b) => {
      b.element.childNodes.push({ nodeType: 1 });
    },
    (b) => {
      b.element.isContentEditable = true;
    },
    (b) => {
      b.state.text = 'a'.repeat(1001);
    },
    (b) => {
      b.location.href += '#changed';
    },
    ...['iframe', 'input', 'textarea', 'button', 'form', 'select', 'script', 'code', 'a'].map(
      (tag) => (b) => {
        b.element.localName = tag;
      },
    ),
    ...[
      '[hidden]',
      '[aria-hidden="true" i]',
      '[contenteditable]',
      'form',
      '[role~="textbox" i]',
      '[role~="spinbutton" i]',
    ].map((tag) => (b) => {
      b.element.closest = (selector) => (selector.includes(tag) ? {} : null);
    }),
  ]) {
    const b = await fixture();
    assert.ok(await b.popup.pickElement());
    change(b);
    b.state.dialog.fire('click');
    assert.equal(b.state.reads, 0, String(change));
    assert.equal(b.state.selection, null);
    assert.ok(b.state.dialog.removed);
  }
});

test('credentials and sensitive text never become a selection or leave the document', async () => {
  const b = await fixture();
  for (const text of [
    'password: example',
    '{"password":"synthetic"}',
    '{"access_token":"synthetic"}',
    'person@example.org',
    'API-Key=example',
    'ghp_abcdef123456789exampleABCD',
    'a\u200bb',
  ]) {
    b.state.text = text;
    assert.ok(await b.popup.pickElement());
    b.state.dialog.fire('click');
    assert.equal(b.state.selection, null);
    assert.equal(await b.popup.readSelection(), '');
  }
  assert.deepEqual(b.state.stored, []);
});

test('no overlay for restricted pages, subframes, background pages or denied access', async () => {
  for (const block of [
    (b) => {
      b.location.protocol = 'chrome:';
    },
    (b) => {
      b.window.top = {};
    },
    (b) => {
      b.document.visibilityState = 'hidden';
    },
    (b) => {
      b.document.createElement = () => {
        throw new Error('denied');
      };
    },
  ]) {
    const b = await fixture();
    block(b);
    assert.equal(await b.popup.pickElement(), false);
    assert.equal(b.state.dialog, undefined);
  }
});
