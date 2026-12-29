import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bindDraftReview, draftIssue, workspaceUrl } from '../src/draft.js';

test('the shared text contract rejects non-text values without coercing them or reflecting content', async () => {
  const { DRAFT_PREFIX, LIMIT, draftProblem } = await import('../src/draftContract.js');
  assert.equal(DRAFT_PREFIX, '#onboarding-draft=');
  assert.equal(LIMIT, 1000);
  for (const value of [null, undefined, 7, [], { toString: () => assert.fail('coerced') }]) {
    assert.equal(draftProblem(value), 'empty');
    assert.ok(draftIssue(value));
  }
  assert.equal(draftProblem('合成例子 #3'), null);
  assert.equal(draftProblem('x'.repeat(1001)), 'length');
  assert.equal(draftProblem('a\ud800'), 'characters');
  assert.equal(draftProblem('token=synthetic'), 'sensitive');
});

test('element and selection previews use the same editable review controls without carrying consent', () => {
  for (const input of ['First step', { type: 'element', text: 'First step' }]) {
    const draft = { value: '' };
    const confirm = { checked: false };
    const open = {};
    const issue = {};
    const count = {};
    const review = bindDraftReview({ draft, confirm, open, issue, count }, () =>
      review.render(true, false),
    );
    assert.ok(review.preview(input));
    assert.equal(draft.value, 'First step');
    assert.equal(count.textContent, '10 / 1,000');
    assert.equal(review.reviewedText, null);
    assert.equal(open.disabled, true);
    assert.equal(review.preview('Replacement'), false);
    assert.equal(draft.value, 'First step');
    confirm.checked = true;
    confirm.onchange();
    assert.equal(review.reviewedText, draft.value);
    assert.equal(open.disabled, false);
    draft.value = 'Edited step';
    draft.oninput();
    assert.equal(confirm.checked, false);
    assert.equal(review.reviewedText, null);
    assert.equal(open.disabled, true);
    review.render(false, false);
    assert.equal(confirm.disabled, true);
    review.render(true, true);
    assert.equal(draft.readOnly, true);
    assert.equal(open.disabled, true);
    draft.value = '';
    draft.oninput();
    for (const invalid of [
      null,
      {},
      { type: 'unknown', text: 'Hi' },
      { type: 'element', text: 23 },
      { type: 'element', text: 'token: sample' },
    ]) {
      assert.equal(review.preview(invalid), false);
      assert.equal(draft.value, '');
    }
  }
});

test('only a reviewed HTTPS origin or the exact local development origin can be pinned', () => {
  assert.equal(workspaceUrl('http://localhost:3000'), 'http://localhost:3000/workspace');
  assert.equal(workspaceUrl('https://oa.example.org'), 'https://oa.example.org/workspace');
  for (const invalid of [
    'http://localhost:3001',
    'http://localhost:3000.evil.org',
    'http://oa.example.org',
    'https://oa.example.org@other.example.org',
    'https://*.example.org',
    'https://oa.example.org/',
    'https://oa.example.org/login',
    'https://oa.example.org?redirect=other',
    'https://oa.example.org#x',
    'javascript:alert(1)',
  ])
    assert.throws(() => workspaceUrl(invalid));
});

test('drafts use the same UTF-16 limit as a browser text field and are never truncated', () => {
  assert.equal(draftIssue('📎'.repeat(500)), '');
  assert.equal(draftIssue('How do I request access?\nStep #2 & 3'), '');
  for (const text of [
    '',
    '  \t',
    'x'.repeat(1001),
    '📎'.repeat(501),
    '\ud800',
    'a\u202eb',
    'x\0y',
  ]) {
    assert.ok(draftIssue(text));
  }
});

test('block likely secrets and personal details even in a manually typed draft', () => {
  for (const text of [
    'password: example',
    '{"password":"synthetic"}',
    '{"client_secret":"synthetic"}',
    "'access_token': 'synthetic'",
    'Cookie: sid=example',
    'access_token=example',
    'API-Key = example',
    'Bearer example-token',
    'https://name:secret@example.org/path',
    '-----BEGIN PRIVATE KEY-----',
    'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoxfQ.example',
    'sk-proj-EXAMPLEkey123456789abcdef',
    'ghp_abcdef123456789exampleABCD',
    'https://example.org/?sig=example',
    'Email person@example.org today',
    'ID 1234567890123',
    'Read https://example.org/guide',
    'Open <em>guide</em>',
    'div#person-card',
    'Employee ID: ABC-12',
    '工号：ABC-12',
  ])
    assert.ok(draftIssue(text), text);
  assert.equal(draftIssue('Where can I change my password?'), '');
});
