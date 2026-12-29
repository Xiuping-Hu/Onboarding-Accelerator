import assert from 'node:assert/strict';
import test from 'node:test';
import type { KnowledgeSource } from '@onboarding/shared';
import { getDisplaySourceState, isSafeMarkdownHref, isSafeResolvedSourceHref } from './sourceLinks';

const boundSource: KnowledgeSource = {
  id: 'guide#leave',
  title: 'Restricted leave policy',
  excerpt: 'Ask HR.',
  sourceType: 'knowledge_base',
  uri: 'https://company.example/guide',
  metadata: { rootSourceId: 'guide', sourceVersionId: 'v1', sectionKey: 'leave' },
};

void test('a stale, partial or ambiguous section locator hides the whole source list', () => {
  const valid = { ...boundSource, href: '/api/sources/guide%23leave?version=v1&section=leave' };
  for (const href of [
    '/api/sources/guide',
    '/api/sources/guide%23leave',
    '/api/sources/guide%23leave?version=v1',
    '/api/sources/guide%23leave?section=leave',
    '/api/sources/guide%23leave?version=v2&section=leave',
    '/api/sources/guide%23leave?version=v1&section=pay',
    '/api/sources/guide%23pay?version=v1&section=leave',
    '/api/sources/guide%23leave?version=v1&version=v1&section=leave',
    '/api/sources/guide%23leave?version=v1&section=leave&section=pay',
    '/api/sources/%zz?version=v1&section=leave',
    '/api/onboarding/evidence/unrelated',
  ]) {
    assert.deepEqual(
      getDisplaySourceState([valid, { ...boundSource, href }]),
      {
        status: 'error',
        links: [],
      },
      href,
    );
  }
});

void test('the URL contract distinguishes physical chunks, legacy root aliases and static evidence IDs', () => {
  const href = '/api/sources/guide%23leave?section=paid+leave%2F%E4%BC%91%E5%81%87&version=v1';
  const resolved = {
    ...boundSource,
    href,
    metadata: { ...boundSource.metadata, sectionKey: 'paid leave/休假' },
  };
  const evidence = {
    ...boundSource,
    id: 'evidence-1',
    href: '/api/onboarding/evidence/evidence-1',
    metadata: { sourceId: 'guide', sourceVersionId: 'v1', sectionKey: 'leave' },
  };
  const state = getDisplaySourceState([resolved, { ...resolved, id: 'guide' }, evidence]);
  assert.equal(state.status, 'ready');
  assert.deepEqual(
    state.links.map((link) => link.href),
    [href, evidence.href],
  );
});

void test('an old company snapshot cannot expose its raw original as an authorized preview', () => {
  for (const metadata of [
    undefined,
    { sourceId: 'guide' },
    { retrievalTool: 'vector_knowledge' },
  ]) {
    assert.deepEqual(getDisplaySourceState([{ ...boundSource, metadata }]), {
      status: 'error',
      links: [],
    });
  }
});

void test('a missing or invalid authorized URL never promotes an unclassified raw locator', () => {
  const old = {
    id: 'guide',
    title: 'Handbook',
    excerpt: 'Internal',
    uri: 'https://company.example/guide',
  };
  for (const source of [
    old,
    { ...old, metadata: { sourceId: 'guide' } },
    { ...old, href: 'javascript:void(0)' },
  ]) {
    assert.deepEqual(getDisplaySourceState([source]), { status: 'error', links: [] });
  }
  const publicWeb = { ...old, sourceType: 'web' as const };
  assert.equal(getDisplaySourceState([publicWeb]).links[0]?.href, old.uri);
  assert.equal(
    getDisplaySourceState([{ ...publicWeb, href: 'javascript:void(0)' }]).status,
    'error',
  );
});

void test('keeps distinct section links in citation order and deduplicates only the same target', () => {
  const leave: KnowledgeSource = {
    id: 'v1:handbook#two',
    title: 'Handbook',
    excerpt: 'Talk to HR.',
    href: '/api/sources/v1%3Ahandbook%23two?version=v1&section=leave',
    sourceType: 'knowledge_base',
    metadata: { rootSourceId: 'handbook', section: 'Benefits > Leave', sectionKey: 'leave' },
  };
  const pay: KnowledgeSource = {
    ...leave,
    id: 'v1:handbook#three',
    excerpt: 'Payroll office.',
    href: '/api/sources/v1%3Ahandbook%23three?version=v1&section=payroll',
    metadata: { rootSourceId: 'handbook', section: 'Pay', sectionKey: 'payroll' },
  };
  const state = getDisplaySourceState([leave, pay, leave]);
  assert.equal(state.status, 'ready');
  assert.deepEqual(
    state.links.map((link) => link.id),
    ['v1:handbook#two', 'v1:handbook#three'],
  );
  assert.match(state.links[0]!.label, /Benefits > Leave/);
  assert.match(state.links[1]!.label, /Pay/);
});

void test('never substitutes an external document for an absent or malformed protected preview', () => {
  const source: KnowledgeSource = {
    id: 'v1:guide#leave',
    title: 'Guide',
    excerpt: 'Check HR.',
    uri: 'https://company.example/guide',
    sourceType: 'knowledge_base',
    metadata: { rootSourceId: 'guide', sourceVersionId: 'v1', sectionKey: 'leave' },
  };
  for (const href of [
    undefined,
    'javascript:alert(1)',
    '/\\external.example',
    '/\n/external.example',
    source.uri,
  ]) {
    assert.deepEqual(getDisplaySourceState([{ ...source, href }]), { status: 'error', links: [] });
  }
});

void test('normalizes unique clickable resources and preserves source order', () => {
  const sources: KnowledgeSource[] = [
    {
      id: 'handbook#chunk-1',
      title: 'Handbook first chunk',
      excerpt: 'First excerpt',
      href: '/api/sources/handbook',
      sourceType: 'knowledge_base',
      metadata: { rootSourceId: 'handbook' },
    },
    {
      id: 'handbook#chunk-2',
      title: 'Handbook second chunk',
      excerpt: 'Second excerpt',
      href: '/api/sources/handbook',
      sourceType: 'knowledge_base',
      metadata: { rootSourceId: 'handbook' },
    },
    {
      id: 'web-source',
      title: 'External policy',
      excerpt: 'Policy excerpt',
      href: 'https://example.com/policy',
      sourceType: 'web',
    },
  ];

  const state = getDisplaySourceState(sources);

  assert.equal(state.status, 'ready');
  assert.equal(state.links.length, 2);
  assert.equal(state.links[0]?.title, 'Handbook first chunk');
  assert.equal(state.links[1]?.label, 'example.com');
});

void test('fails the complete source set when one source is not clickable', () => {
  const state = getDisplaySourceState([
    {
      id: 'safe',
      title: 'Safe',
      excerpt: 'Safe source',
      href: 'https://example.com',
    },
    { id: 'missing', title: 'Missing', excerpt: 'No link' },
  ]);

  assert.deepEqual(state, { status: 'error', links: [] });
});

void test('applies distinct URL policies to generated Markdown and resolved sources', () => {
  assert.equal(isSafeMarkdownHref('https://example.com/path'), true);
  assert.equal(isSafeMarkdownHref('http://example.com/path'), true);
  assert.equal(isSafeMarkdownHref('/workspace/source'), false);
  assert.equal(isSafeMarkdownHref('javascript:alert(1)'), false);
  assert.equal(isSafeMarkdownHref('file:///secret.txt'), false);

  assert.equal(isSafeResolvedSourceHref('/api/sources/source-1'), true);
  assert.equal(isSafeResolvedSourceHref('//example.com/source-1'), false);
  assert.equal(isSafeResolvedSourceHref('kb://source-1'), false);
});
