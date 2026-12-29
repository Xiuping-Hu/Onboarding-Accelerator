import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { localHashEmbeddingProfile } from '../embeddingProfile';
import { LocalHashEmbeddingService } from '../embeddingService';
import { PrismaKnowledgeMapRepository } from '../knowledgeMapService';
import { RagService } from '../modules/rag/rag.service';
import { withTestDatabase } from '../modules/rag-ingestion/fixtures/ingestion';
import { createSourceController } from '../modules/sources/source.controller';
import { PgvectorKnowledgeBase } from '../pgvectorKnowledgeBase';
import { internalSourceHref, SourceLinkService } from '../sourceLinkService';
import { DisabledWebSearchProvider } from '../webSearchProvider';
import { RagIngestionService } from './ingestionService';

void test('indexed bindings and citations open the exact passage under repeated headings', async () => {
  await withTestDatabase(async (db) => {
    const source = {
      id: 'fixture-lockers',
      title: 'Handbook',
      kind: 'website' as const,
      uri: 'https://fixture.test/lockers',
      owner: 'Fixture',
      accessScope: 'staff',
      enabled: true,
    };
    const scopes = [source.accessScope];
    const embeddings = new LocalHashEmbeddingService();
    const profile = localHashEmbeddingProfile;
    const service = new RagIngestionService(db, embeddings, {}, scopes, profile);
    const index = new PgvectorKnowledgeBase(db, embeddings, 5, scopes, profile);
    const links = new SourceLinkService(
      new RagService(new DisabledWebSearchProvider(), [], index, false),
      async () => scopes,
      new PrismaKnowledgeMapRepository(db),
    );
    const controller = createSourceController(links);
    const open = async (href: string) => {
      const request = new NextRequest(new URL(href, 'https://app.test'));
      const sourceId = decodeURIComponent(request.nextUrl.pathname.split('/').at(-1)!);
      return controller.open({
        request,
        params: { sourceId },
        requestId: 'fixture',
        user: { id: 'reader' },
      });
    };

    async function ingestAndOpen(html: string, count: number) {
      const report = await service.ingest(source, false, {
        connectorOptions: {
          resolveHostname: async () => ['203.0.113.10'],
          fetch: async () => new Response(html, { headers: { 'content-type': 'text/html' } }),
        },
      });
      assert.equal(report.status, 'indexed', report.error);
      assert.ok(report.sourceVersionId);
      const rows = await db.knowledgeChunk.findMany({
        where: {
          sourceId: source.id,
          sourceVersionId: report.sourceVersionId,
          embeddingProfile: profile,
        },
        select: { id: true, sectionKey: true, excerpt: true },
      });
      assert.equal(rows.length, count);
      const hrefs = [];
      for (const row of rows) {
        assert.ok(row.sectionKey);
        const passage = await index.resolveSource(row.id, scopes);
        assert.equal(passage?.metadata?.sourceId, source.id);
        assert.equal(passage?.metadata?.sourceVersionId, report.sourceVersionId);
        assert.equal(row.id, report.sourceVersionId + ':' + passage?.metadata?.logicalChunkId);
        assert.ok(passage);
        const delivered = await links.resolveSources([passage], 'reader', scopes, 'delivery');
        const citation = delivered.sources[0]?.href;
        assert.ok(citation);
        const binding = internalSourceHref(source.id, {
          sourceVersionId: report.sourceVersionId,
          sectionKey: row.sectionKey,
        });
        for (const href of [citation, binding]) {
          const preview = await open(href);
          assert.equal(preview.kind, 'text');
          assert.ok(preview.body.includes('<h2>' + passage.metadata?.section + '</h2>'));
          assert.ok(
            preview.body.includes('<p>' + row.excerpt.replaceAll('>', '&gt;') + '</p>'),
            'must open the exact indexed passage',
          );
          hrefs.push(href);
        }
      }
      assert.equal(new Set(hrefs).size, rows.length * 2);
      return hrefs;
    }

    const repeated = '<h1>Access</h1><p>Copper locker</p><h1>Access</h1><p>Nickel locker</p>';
    const old = await ingestAndOpen(repeated, 2);
    await ingestAndOpen(
      '<h1>Access</h1><p>Zinc locker</p>' +
        repeated +
        '<h1>access-0</h1><p>Title resembling a key</p>',
      4,
    );
    for (const href of old) {
      await assert.rejects(open(href), { status: 404, message: 'Source is unavailable' });
    }
    // A single oversized paragraph can share both its heading and structural key.
    await ingestAndOpen('<h1>Access</h1><p>' + 'x'.repeat(2700) + '</p>', 2);
  });
});
