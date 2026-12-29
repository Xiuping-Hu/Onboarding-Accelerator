import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalHashEmbeddingService } from '../embeddingService';
import { AudioExtractor } from './contentExtractors';
import { RagIngestionService } from './ingestionService';
import { embedKnowledgeChunks } from './knowledgeChunkWriter';
import { SharePointConnector } from './sourceConnectors';
import { loadSourceRegistry } from './sourceRegistry';
import type { IngestionSource } from './types';

process.env.DEPLOYMENT_PROFILE = 'hobby';

const source: IngestionSource = {
  id: 'handbook',
  kind: 'website',
  uri: 'https://example.test/handbook',
  owner: 'Training',
  accessScope: 'all_users',
  enabled: true,
};

function dryRun(fetch: typeof globalThis.fetch) {
  const service = new RagIngestionService(
    undefined,
    new LocalHashEmbeddingService(),
    {},
    ['all_users'],
    'local:hash-v1:1536',
  );
  return service.ingest(source, true, {
    connectorOptions: { fetch, resolveHostname: async () => ['203.0.113.10'] },
  });
}

async function acquireFolder(sizes: Array<number | undefined>, download: () => Response) {
  const files = sizes.map((size, index) => ({
    id: String(index),
    name: index + '.txt',
    file: { mimeType: 'text/plain' },
    size,
  }));
  const connector = new SharePointConnector(
    { tenantId: 'tenant', clientId: 'client', clientSecret: 'test' },
    async (input) => {
      const url = String(input);
      if (url.includes('/token')) return Response.json({ access_token: 'token' });
      if (url.includes('/drives?'))
        return Response.json({ value: [{ id: 'drive', name: 'Files' }] });
      if (url.includes('/children?')) return Response.json({ value: files });
      if (url.endsWith('/content')) return download();
      throw new Error('Unexpected fixture request.');
    },
  );
  return connector.acquire({
    ...source,
    kind: 'sharepoint_folder',
    sharepoint: {
      siteId: 'site',
      libraryName: 'Files',
      folderPath: 'Guides',
      maxFiles: 100,
      maxFileBytes: 10 * 1024 * 1024,
    },
  });
}

void test('Hobby rejects oversized SharePoint listings before downloading any files', async () => {
  for (const sizes of [Array<number>(21).fill(1), [3 * 1024 * 1024, 3 * 1024 * 1024]]) {
    await assert.rejects(
      acquireFolder(sizes, () => {
        throw new Error('Unexpected file download');
      }),
      /Hobby/i,
    );
  }
  const result = await acquireFolder([7], () => new Response('Welcome'));
  assert.equal(result.artifacts[0]?.content, 'Welcome');
});

void test('Hobby cancels a streamed download on cumulative overflow even without size headers', async () => {
  let downloads = 0;
  let cancelled = false;
  await assert.rejects(
    acquireFolder([undefined, undefined], () => {
      downloads += 1;
      if (downloads === 1) return new Response(new Uint8Array(3 * 1024 * 1024));
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(2 * 1024 * 1024));
          },
          cancel() {
            cancelled = true;
          },
          pull(controller) {
            controller.enqueue(new Uint8Array(1024));
            controller.close();
          },
        }),
      );
    }),
    /Hobby.*bytes/i,
  );
  assert.equal(cancelled, true);
});

void test('Hobby stops unbounded Graph pagination after 40 requests', async () => {
  let requests = 0;
  const connector = new SharePointConnector(
    { tenantId: 'tenant', clientId: 'client', clientSecret: 'test' },
    async () => {
      requests++;
      if (requests === 1) return Response.json({ access_token: 'token' });
      if (requests > 40) throw new Error('Unexpected request');
      return Response.json({ value: [], '@odata.nextLink': 'https://example.test/next' });
    },
  );
  await assert.rejects(
    connector.acquire({
      ...source,
      kind: 'sharepoint_page',
      sharepoint: { siteId: 'site', crawlAllPages: true },
    }),
    /Hobby.*requests/i,
  );
  assert.equal(requests, 40);
});

void test('Hobby stops manual ingestion on the deadline and skips the next HTTP request', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  let requests = 0;
  const report = await dryRun(async () => {
    if (++requests === 1) {
      t.mock.timers.tick(60_001);
      return new Response(null, { status: 302, headers: { location: '/handbook/two' } });
    }
    return new Response('<p>welcome</p>', { headers: { 'content-type': 'text/html' } });
  });
  assert.equal(report.status, 'failed');
  assert.match(report.error ?? '', /Hobby.*seconds/i);
  assert.equal(requests, 1);
});

void test('Hobby bounds extracted UTF-8 text and the full chunk set even in dry runs', async () => {
  const body = (html: string) =>
    dryRun(async () => new Response(html, { headers: { 'content-type': 'text/html' } }));
  const large = await body('你'.repeat(90_000));
  assert.equal(large.status, 'failed');
  assert.match(large.error ?? '', /Hobby.*text/i);
  const many = await body(
    Array.from({ length: 129 }, (_, i) => '<h1>Section ' + i + '</h1><p>Text</p>').join(''),
  );
  assert.equal(many.status, 'failed');
  assert.match(many.error ?? '', /Hobby.*chunks/i);
  const costly = await body(
    Array.from({ length: 65 }, (_, i) => '<h1>Section ' + i + '</h1><p>Text</p>').join(''),
  );
  assert.equal(costly.status, 'failed');
  assert.match(costly.error ?? '', /Hobby.*embeddings/i);
  assert.equal((await body('<h1>Guide</h1><p>Welcome.</p>')).status, 'dry_run');
});

void test('Hobby can synchronize a disabled roadmap source to revoke read access', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hobby-registry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'sources.json');
  process.env.STATIC_ROADMAP_ENABLED = 'true';
  process.env.STATIC_ROADMAP_AUTHORITATIVE_SOURCE_ID = source.id;
  await writeFile(
    path,
    JSON.stringify({ sources: [{ ...source, roadmapAuthoritative: true, enabled: false }] }),
  );
  assert.equal((await loadSourceRegistry(path)).sources[0]?.enabled, false);
});

void test('Hobby rejects the entire batch before the 65th uncached vector could be needed', async (t) => {
  const chunks = Array.from({ length: 65 }, (_, i) => ({
    id: String(i),
    text: 'text ' + i,
    title: 'Guide',
    uri: source.uri,
    metadata: { contentHash: String(i) },
  }));
  const embeddings = new LocalHashEmbeddingService();
  const spy = t.mock.method(embeddings, 'embed');
  await assert.rejects(embedKnowledgeChunks(embeddings, chunks), /Hobby.*embeddings/i);
  assert.equal(spy.mock.callCount(), 0);
  const result = await embedKnowledgeChunks(embeddings, chunks, {
    reusableEmbeddings: new Map([['0', [1, 0]]]),
  });
  assert.equal(result.length, 65);
  assert.deepEqual(result[0]?.embedding, [1, 0]);
  assert.equal(spy.mock.callCount(), 64);
});

void test('Hobby refuses reviewed audio before inspecting API credentials or reading local files', async () => {
  await assert.rejects(
    new AudioExtractor().extract({
      source: { ...source, kind: 'audio', reviewed: true },
      uri: source.uri,
      artifactKey: 'audio',
      updatedAt: '2026-01-01',
      mediaType: 'audio/mpeg',
    }),
    /Hobby.*transcription/i,
  );
});
