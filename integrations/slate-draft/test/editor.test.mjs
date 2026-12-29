import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import React from 'react';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><body></body>', {
  url: 'https://editor.test/',
  pretendToBeVisual: true,
});
for (const key of [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'Element',
  'Node',
  'Text',
  'Document',
  'ShadowRoot',
  'MutationObserver',
  'Range',
  'DOMRect',
  'InputEvent',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'innerWidth',
  'innerHeight',
  'scrollX',
  'scrollY',
  'Event',
  'Selection',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
// jsdom has DOM selection, but no layout or inherited contentEditable flag.
Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
  get() {
    return this.closest('[contenteditable]')?.getAttribute('contenteditable') === 'true';
  },
});
Range.prototype.getBoundingClientRect = () => new DOMRect();
Range.prototype.getClientRects = () => [];
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let requests = 0;
globalThis.fetch = window.fetch = () => {
  requests++;
  throw new Error('Unexpected request');
};

const { render, act, cleanup, screen, fireEvent, waitFor } = await import('@testing-library/react');
const { default: userEvent } = await import('@testing-library/user-event');
const { DraftEditor } = await import('@onboarding/slate-draft');
const { DraftDemo } = await import('@onboarding/slate-draft/demo');
const h = React.createElement;
const editor = () => screen.getByRole('textbox', { name: 'Message draft' });
const button = (name) => screen.getByRole('button', { name });
const confirm = () => button('Use draft');

afterEach(() => {
  cleanup();
  assert.equal(requests, 0);
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0);
});
after(() => window.close());

function mount(initialText = '') {
  const calls = [];
  render(
    h(
      'form',
      {
        onSubmit: (e) => {
          e.preventDefault();
          calls.push('form submitted');
        },
      },
      h(DraftEditor, { initialText, onConfirm: (value) => calls.push(value) }),
    ),
  );
  return calls;
}

async function select(from, to = from) {
  const box = editor();
  await act(async () => {
    box.focus();
    const node = box.querySelector('[data-slate-string], [data-slate-zero-width]').firstChild;
    window.getSelection().setBaseAndExtent(node, from, node, to);
    document.dispatchEvent(new Event('selectionchange'));
    // Slate throttles document selectionchange for 100 ms after focus.
    await new Promise((resolve) => setTimeout(resolve, 130));
  });
}

function paste(plain) {
  fireEvent.paste(editor(), {
    clipboardData: {
      types: ['text/html', 'text/plain', 'application/x-slate-fragment'],
      getData(type) {
        assert.equal(type, 'text/plain');
        return plain;
      },
    },
  });
}

test('an empty editor never sends, imports HTML or submits an enclosing form', async () => {
  const calls = mount();
  assert.ok(confirm().disabled);
  assert.equal(editor().getAttribute('aria-multiline'), 'true');
  await select(0);
  paste('');
  fireEvent.keyDown(editor(), { key: 'Enter', ctrlKey: true });
  fireEvent.keyDown(editor(), { key: 'Enter' });
  fireEvent.click(confirm());
  assert.deepEqual(calls, []);
  assert.ok(confirm().disabled);
});

test('formats a real selection, preserves the remainder, undoes and redoes without markup in the callback', async () => {
  const calls = mount('指南 hello');
  const user = userEvent.setup({ document });
  await select(0, 2);
  await user.click(button('Bold'));
  await waitFor(() => assert.equal(editor().querySelector('strong')?.textContent, '指南'));
  assert.equal(button('Bold').getAttribute('aria-pressed'), 'true');
  await user.click(button('Italic'));
  await waitFor(() => assert.equal(editor().querySelector('em')?.textContent, '指南'));
  await user.click(button('Undo'));
  await waitFor(() => assert.ok(!editor().querySelector('em')));
  assert.equal(editor().querySelector('strong').textContent, '指南');
  await user.click(button('Redo'));
  await waitFor(() => assert.equal(editor().querySelector('em')?.textContent, '指南'));
  assert.deepEqual(calls, []);
  await user.click(confirm());
  assert.deepEqual(calls, ['指南 hello']);
});

test('toolbar navigation and modifier shortcuts work with the keyboard and leave Enter for editing', async () => {
  const calls = mount('Hello');
  const user = userEvent.setup({ document });
  assert.ok(screen.getByRole('toolbar', { name: 'Draft formatting' }));
  await user.tab();
  assert.ok(document.activeElement === button('Bold'));
  await user.keyboard('{ArrowRight}');
  assert.ok(document.activeElement === button('Italic'));
  await user.keyboard('{Home}');
  assert.ok(document.activeElement === button('Bold'));
  await user.tab();
  assert.ok(document.activeElement === editor());
  await select(0, 5);
  fireEvent.keyDown(editor(), { key: 'b', ctrlKey: true });
  await waitFor(() => assert.equal(editor().querySelector('strong')?.textContent, 'Hello'));
  fireEvent.keyDown(editor(), { key: 'z', ctrlKey: true });
  await waitFor(() => assert.ok(!editor().querySelector('strong')));
  fireEvent.keyDown(editor(), { key: 'z', shiftKey: true, metaKey: true });
  await waitFor(() => assert.equal(editor().querySelector('strong')?.textContent, 'Hello'));
  assert.deepEqual(calls, []);
  await act(async () => confirm().focus());
  await user.keyboard('{Enter}');
  assert.deepEqual(calls, ['Hello']);
});

test('composition suppresses shortcuts and confirmation until the Chinese input is committed', async () => {
  const calls = mount('问');
  await select(1);
  fireEvent.compositionStart(editor());
  assert.ok(confirm().disabled);
  fireEvent.keyDown(editor(), { key: 'b', ctrlKey: true, isComposing: true });
  fireEvent.keyDown(editor(), { key: 'Enter', isComposing: true });
  fireEvent.click(confirm());
  assert.deepEqual(calls, []);
  fireEvent.compositionEnd(editor(), { data: '题' });
  await waitFor(() => assert.equal(editor().textContent, '问题'));
  assert.ok(!editor().querySelector('strong'));
  assert.deepEqual(calls, []);
  fireEvent.click(confirm());
  assert.deepEqual(calls, ['问题']);
});

test('pasting respects the selected range and rejects oversize or unsafe clipboard data as a whole', async () => {
  const calls = mount('ab');
  await select(0, 1);
  paste('x'.repeat(1000));
  assert.equal(editor().textContent, 'ab');
  paste('<img src=x>');
  assert.equal(editor().textContent, 'ab');
  paste('x'.repeat(999));
  await waitFor(() => assert.equal(editor().textContent, 'x'.repeat(999) + 'b'));
  assert.deepEqual(calls, []);
  fireEvent.click(confirm());
  assert.deepEqual(calls, ['x'.repeat(999) + 'b']);
});

test('demo copies multiline clipboard text only after explicit review and clears on unmount', async () => {
  const { unmount } = render(h(DraftDemo));
  const field = () => screen.getByRole('textbox', { name: 'Composer' });
  await select(0);
  paste('整理\r\n步骤');
  await waitFor(() => assert.ok(!confirm().disabled));
  assert.equal(field().value, '');
  fireEvent.click(confirm());
  assert.equal(field().value, '整理\n步骤');
  unmount();
  render(h(DraftDemo));
  assert.equal(field().value, '');
  assert.ok(confirm().disabled);
});

test('keyboard formatting preserves a selection after Shift+Tab into the toolbar', async () => {
  const user = userEvent.setup({ document });
  const calls = mount('One Two');
  await select(4, 7);
  await user.tab({ shift: true });
  assert.ok(document.activeElement === button('Bold'));
  await user.keyboard('{ArrowRight} ');
  await waitFor(() => assert.equal(editor().querySelector('em')?.textContent, 'Two'));
  assert.deepEqual(calls, []);
});

test('typing over the limit or pressing Enter does not cut content or submit', async () => {
  const text = 'p'.repeat(999);
  const calls = mount(text);
  await select(999);
  const type = (key) =>
    fireEvent.keyPress(editor(), {
      key,
      charCode: key.charCodeAt(0),
      which: key.charCodeAt(0),
    });
  await act(async () => type('A'));
  assert.equal(editor().textContent, text + 'A');
  await act(async () => type('B'));
  fireEvent.keyDown(editor(), { key: 'Enter', keyCode: 13 });
  assert.match(screen.getByRole('status').textContent, /limit/);
  assert.deepEqual(calls, []);
  fireEvent.click(confirm());
  assert.deepEqual(calls, [text + 'A']);
  await select(999, 1000);
  await act(async () => type('C'));
  assert.equal(screen.getByRole('status').textContent, '');
  fireEvent.click(confirm());
  assert.deepEqual(calls, [text + 'A', text + 'C']);
});

test('two editors keep separate confirmations', () => {
  const first = [];
  const second = [];
  render(
    h(
      'div',
      null,
      h(DraftEditor, { initialText: 'One', onConfirm: (value) => first.push(value) }),
      h(DraftEditor, { initialText: 'Two', onConfirm: (value) => second.push(value) }),
    ),
  );
  const [one, two] = screen.getAllByRole('button', { name: 'Use draft' });
  fireEvent.click(two);
  assert.deepEqual(first, []);
  assert.deepEqual(second, ['Two']);
  fireEvent.click(one);
  assert.deepEqual(first, ['One']);
});

test('copying a selection exposes only the selected plain text to the clipboard', async () => {
  const calls = mount('First Second');
  await select(6, 12);
  const copies = [];
  fireEvent.copy(editor(), { clipboardData: { setData: (...pair) => copies.push(pair) } });
  assert.deepEqual(
    copies.map(([type]) => type),
    ['text/plain'],
  );
  assert.equal(copies[0][1], 'Second');
  assert.deepEqual(calls, []);
});

test('Enter creates a real paragraph and plain text keeps the newline without confirming', async () => {
  const calls = mount('FirstSecond');
  await select(5);
  await act(async () => fireEvent.keyDown(editor(), { key: 'Enter', keyCode: 13, which: 13 }));
  assert.equal(editor().querySelectorAll('[data-slate-node="element"]').length, 2);
  assert.deepEqual(calls, []);
  fireEvent.click(confirm());
  assert.deepEqual(calls, ['First\nSecond']);
});
