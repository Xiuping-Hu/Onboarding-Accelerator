import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { JSDOM } from 'jsdom';
import React from 'react';
import { ASSISTANT_FAILURE_RESPONSE } from '../../../../lib/assistantResponsePolicy';

const { window } = new JSDOM('<!doctype html><body></body>', {
  url: 'https://workspace.test/workspace/resources',
});
Object.assign(globalThis, {
  React,
  document: window.document,
  window,
  self: window,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { cleanup, fireEvent, render, screen } = await import('@testing-library/react');
const { PublishedResources } = await import('./PublishedResources');
afterEach(cleanup);
after(() => window.close());

const initial = [
  {
    id: 'intro',
    href: '/api/sources/intro?version=v1',
    title: 'Introduction',
    excerpt: '',
    label: 'Company knowledge',
  },
];
const match = {
  id: 'handbook',
  title: 'Team handbook',
  excerpt: 'An introduction to leave.',
  href: '/api/sources/handbook?version=v3',
  sourceType: 'knowledge_base',
  metadata: { sourceVersionId: 'v3' },
};

void test('one deliberate resource search uses stateless Ask and displays only resolved citations', async (t) => {
  const calls: RequestInit[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/ask');
    calls.push(init);
    return Response.json({ answer: 'Never render arbitrary response content', sources: [match] });
  });
  const { rerender } = render(<PublishedResources initial={initial} />);
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: '  leave  ' } });
  assert.equal(calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await screen.findByText(match.title);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(String(calls[0]!.body)), {
    question: 'leave',
    webSearchEnabled: false,
  });
  assert.equal(screen.getByRole('link').getAttribute('href'), match.href);
  assert.doesNotMatch(document.body.textContent ?? '', /Never render/);
  rerender(<PublishedResources initial={[...initial]} />);
  assert.equal(screen.queryByText(match.title), null);
  assert.ok(screen.getByText('Introduction'));
});

void test('empty results, unsafe links and exhausted budgets never display raw provider details', async (t) => {
  const responses = [
    Response.json({ sources: [] }),
    Response.json({ answer: ASSISTANT_FAILURE_RESPONSE, sources: [] }),
    Response.json({ sources: [{ ...match, href: 'https://private.invalid/document' }] }),
    Response.json({ error: 'private diagnostic' }, { status: 429 }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
  render(<PublishedResources initial={initial} />);
  for (const expected of [
    /No matching resources/,
    /Could not search/,
    /Could not search/,
    /Search limit reached/,
  ]) {
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'benefits' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByText(expected);
    assert.equal(screen.queryByText(match.title), null);
    assert.doesNotMatch(document.body.textContent ?? '', /private diagnostic|private\.invalid/);
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    assert.ok(screen.getByText('Introduction'));
  }
});
