import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { clearDraftFragment, takeWorkspaceDraft } from './importedDraft';

const prefix = '#onboarding-draft=';

function workspace(t: TestContext) {
  const { window } = new JSDOM('', { url: 'https://fixture.invalid/workspace' });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
  t.after(() => {
    window.close();
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  return window;
}

void test('direct fragments must pass the same text checks as the extension preview', async (t) => {
  const { location, history } = workspace(t);
  const sender = new URL('../../../../../extension/src/draft.js', import.meta.url);
  const { draftIssue } = (await import(sender.href)) as { draftIssue: (text: string) => string };
  const samples: [string, boolean][] = [
    ['入职 #3 & + %20', true],
    ['How can I reset my password?\nStep 2', true],
    ['中'.repeat(1000), true],
    ['📎'.repeat(500), true],
    ['📎'.repeat(500) + 'a', false],
    ['\t \n', false],
    ['Private\u202edetail', false],
    ['person@example.invalid', false],
    ['token=synthetic', false],
    ['Open https://example.invalid/guide', false],
    ['<strong>guide</strong>', false],
    ['div#guide-card', false],
    ['Employee ID: EX-17', false],
    ['工号：EX-17', false],
  ];
  for (const [text, allowed] of samples) {
    assert.equal(!draftIssue(text), allowed);
    history.replaceState(
      { index: 1 },
      '',
      '/workspace?tab=help' + prefix + encodeURIComponent(text),
    );
    const received = takeWorkspaceDraft();
    assert.equal(location.href, 'https://fixture.invalid/workspace?tab=help');
    assert.deepEqual(history.state, { index: 1 });
    assert.equal(received, allowed ? text : null);
    assert.equal(takeWorkspaceDraft(), null);
  }
});

void test('the receiver still owns routing, one decode, cleanup and malformed fragment rejection', (t) => {
  const { location, history } = workspace(t);
  for (const value of ['', 'one&two=3', '%E0%A4%A', '%ED%A0%80', 'a'.repeat(9001)]) {
    history.replaceState(null, '', '/workspace' + prefix + value);
    assert.equal(takeWorkspaceDraft(), null);
    assert.equal(location.hash, '');
  }
  for (const path of ['/login', '/workspace/resources']) {
    history.replaceState(null, '', path + prefix + 'Help');
    assert.equal(takeWorkspaceDraft(), null);
    assert.equal(location.hash, '');
  }
  history.replaceState(null, '', '/workspace#roadmap');
  assert.equal(clearDraftFragment(), false);
  assert.equal(location.hash, '#roadmap');
});
