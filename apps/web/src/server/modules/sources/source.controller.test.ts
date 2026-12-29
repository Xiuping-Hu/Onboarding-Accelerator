import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import type { SourceProvenance } from '@onboarding/shared';
import { JSDOM } from 'jsdom';
import { NextRequest } from 'next/server';
import { getDisplaySourceState } from '../../../features/workspace/sourceLinks';
import { SourceLinkService } from '../../sourceLinkService';
import { createSourceController } from './source.controller';

const chunk: SourceProvenance = {
  id: 'v1:guide#two',
  title: 'Handbook <script>alert(1)</script>',
  excerpt: 'Apply in HR. <img src=x onerror="alert(1)">',
  sourceType: 'knowledge_base',
  uri: 'https://company.example/handbook?lang=en&view=full#benefits',
  metadata: {
    rootSourceId: 'guide',
    sectionKey: 'leave',
    section: 'Leave & <Payroll>',
    sourceVersionId: 'v1',
    accessScope: 'hr',
  },
};

async function open(service: SourceLinkService, query: string, sourceId = chunk.id) {
  return createSourceController(service).open({
    request: new NextRequest(
      `https://app.example/api/sources/${encodeURIComponent(sourceId)}${query}`,
    ),
    params: { sourceId },
    requestId: 'test-request',
    user: { id: 'user-1' },
  });
}

void test('two links in one handbook open independently selectable text and expire on republish', async () => {
  const passages = ['Leave / 休假', 'Benefits + payroll'].map(
    (section, i): SourceProvenance => ({
      ...chunk,
      id: 'guide/v1#' + i,
      title: 'Employee handbook',
      excerpt:
        i === 0 ? '请向主管提交申请。\nRequest leave online.' : 'Review benefits & enrollment.',
      metadata: { ...chunk.metadata, section, sectionKey: section },
    }),
  );
  let current = passages;
  const service = new SourceLinkService(
    {
      resolveSource: async (id) => current.find((entry) => entry.id === id) ?? null,
    },
    async () => ['hr'],
  );
  const live = await service.resolveSources(passages, 'user-1', ['hr'], 'delivery');
  const display = getDisplaySourceState(live.sources);
  assert.equal(display.status, 'ready');
  assert.equal(display.links.length, 2);
  const follow = (href: string) => {
    const url = new URL(href, 'https://app.example');
    const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
    return open(service, url.search, id);
  };
  for (const [index, link] of display.links.entries()) {
    const preview = await follow(link.href);
    assert.equal(preview.kind, 'text');
    const { window } = new JSDOM(preview.body);
    const { document } = window;
    const expected = passages[index]!;
    assert.equal(document.querySelector('h2')?.textContent, expected.metadata?.section);
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('main p:last-of-type')!);
    window.getSelection()!.addRange(range);
    assert.equal(window.getSelection()!.toString(), expected.excerpt);
    assert.ok(!document.body.textContent.includes(passages[1 - index]!.excerpt));
    window.close();
  }
  current = passages.map((entry) => ({
    ...entry,
    metadata: { ...entry.metadata, sourceVersionId: 'v2' },
  }));
  for (const link of display.links) {
    await assert.rejects(follow(link.href), { status: 404, message: 'Source is unavailable' });
  }
});

void test('previews the exact passage as escaped text and offers the original as a separate link', async () => {
  const service = new SourceLinkService(
    {
      resolveSource: async (id, opts) =>
        id === chunk.id && opts.allowedAccessScopes?.includes('hr') ? chunk : null,
    },
    async (user) => (user === 'user-1' ? ['hr'] : []),
  );
  const result = await open(service, '?version=v1&section=leave');
  assert.equal(result.kind, 'text');
  assert.equal(result.status, 200);
  assert.equal(result.headers?.['cache-control'], 'private, no-store');
  assert.equal(result.headers?.['referrer-policy'], 'no-referrer');
  assert.match(result.headers?.['content-security-policy'] ?? '', /default-src 'none'/);
  const { document } = new JSDOM(result.body).window;
  assert.equal(document.querySelector('h1')?.textContent, chunk.title);
  assert.equal(document.querySelector('h2')?.textContent, 'Leave & <Payroll>');
  assert.ok(document.body.textContent.includes(chunk.excerpt));
  assert.equal(document.querySelector('img,body script,payroll'), null);
  const original = document.querySelector('a');
  assert.equal(original?.href, chunk.uri);
  assert.equal(original?.rel, 'noopener noreferrer');
  assert.match(original?.textContent ?? '', /original document/i);
});

void test('a cached document discards the passage before leaving and reloads only on history restoration', async () => {
  const service = new SourceLinkService({ resolveSource: async () => chunk }, async () => ['hr']);
  const result = await open(service, '?version=v1&section=leave');
  assert.equal(result.kind, 'text');
  const { window } = new JSDOM(result.body);
  const { document } = window;
  assert.doesNotMatch(document.title, /handbook|payroll/i);
  assert.equal(document.scripts.length, 1);
  const script = document.scripts[0]!.textContent;
  assert.doesNotMatch(script, /handbook|alert|<script>|payroll/i);
  const hash = createHash('sha256').update(script).digest('base64');
  const directives = result.headers?.['content-security-policy']
    ?.split(';')
    .map((value) => value.trim());
  assert.ok(directives?.includes("script-src 'sha256-" + hash + "'"));
  let reloads = 0;
  runInNewContext(script, { window, document, location: { reload: () => reloads++ } });
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.selectNodeContents(document.querySelector('main p:last-of-type')!);
  selection.addRange(range);
  assert.equal(selection.toString(), chunk.excerpt);
  window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: false }));
  assert.equal(reloads, 0);
  window.dispatchEvent(new window.PageTransitionEvent('pagehide', { persisted: true }));
  assert.equal(selection.toString(), '');
  assert.doesNotMatch(
    document.documentElement.outerHTML,
    /handbook|payroll|company\.example|Apply in HR/i,
  );
  window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true }));
  assert.equal(reloads, 1);
  window.close();
});

void test('never trusts version or section from a link after index changes, even for the same chunk ID', async () => {
  const service = new SourceLinkService({ resolveSource: async () => chunk }, async () => ['hr']);
  for (const query of ['?version=v0', '?section=payroll', '?version=v1&version=v0', '?section=']) {
    await assert.rejects(open(service, query), { status: 404, message: 'Source is unavailable' });
  }
});

void test('rechecks permission on open and hides both the passage and URI when the lookup fails', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  let allowed = true;
  const service = new SourceLinkService(
    {
      resolveSource: async () => chunk,
    },
    async () => (allowed ? ['hr'] : ['all_users']),
  );
  assert.equal((await open(service, '')).status, 200);
  allowed = false;
  await assert.rejects(open(service, ''), { status: 404, message: 'Source is unavailable' });
  const failed = new SourceLinkService(
    {
      resolveSource: async () => {
        throw new Error('private database detail');
      },
    },
    async () => ['hr'],
  );
  await assert.rejects(open(failed, ''), { status: 404, message: 'Source is unavailable' });
});

void test('supports old document links without exposing unsafe outbound URIs', async () => {
  for (const uri of ['javascript:alert(1)', 'https://user:pass@company.example/', 'kb://private']) {
    const service = new SourceLinkService(
      {
        resolveSource: async () => ({
          id: 'old',
          title: 'Handbook',
          excerpt: 'Current content',
          uri,
        }),
      },
      async () => ['all_users'],
    );
    const result = await open(service, '', 'old');
    assert.equal(result.kind, 'text');
    assert.match(result.body, /Current content/);
    assert.equal(new JSDOM(result.body).window.document.querySelector('a'), null);
  }
});
