import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage, SourceProvenance } from '@onboarding/shared';
import { NextRequest } from 'next/server';
import { localHashEmbeddingProfile } from './embeddingProfile';
import { LocalHashEmbeddingService } from './embeddingService';
import { PrismaKnowledgeMapRepository } from './knowledgeMapService';
import { KnowledgeMapService } from './modules/knowledge-maps/knowledgeMap.application.service';
import { RagService } from './modules/rag/rag.service';
import { withTestDatabase } from './modules/rag-ingestion/fixtures/ingestion';
import { createSourceController } from './modules/sources/source.controller';
import { PgvectorKnowledgeBase } from './pgvectorKnowledgeBase';
import { RagIngestionService } from './ragIngestion/ingestionService';
import { InMemorySessionRepository } from './sessionRepository';
import {
  internalSourceHref,
  PERSISTED_SOURCE_EXCERPT,
  SourceLinkService,
} from './sourceLinkService';
import { DisabledWebSearchProvider } from './webSearchProvider';

function reference(id: string, sourceVersionId: string, sectionKey: string): SourceProvenance {
  return {
    id,
    title: 'Handbook',
    excerpt: PERSISTED_SOURCE_EXCERPT,
    sourceType: 'knowledge_base',
    metadata: { sourceVersionId, sectionKey },
  };
}

void test('legacy section links must identify one published passage', async (t) => {
  await withTestDatabase(async (db) => {
    const scopes = ['staff'];
    const embeddings = new LocalHashEmbeddingService();
    const profile = localHashEmbeddingProfile;
    const ingestion = new RagIngestionService(db, embeddings, {}, scopes, profile);
    const index = new PgvectorKnowledgeBase(db, embeddings, 5, scopes, profile);
    const session = await new InMemorySessionRepository().create({}, 'reader');

    async function ingest(id: string, html: string) {
      const report = await ingestion.ingest(
        {
          id,
          title: 'Handbook',
          kind: 'website',
          uri: 'https://fixture.test/' + id,
          owner: 'Fixture',
          accessScope: 'staff',
          enabled: true,
        },
        false,
        {
          connectorOptions: {
            resolveHostname: async () => ['203.0.113.10'],
            fetch: async () => new Response(html, { headers: { 'content-type': 'text/html' } }),
          },
        },
      );
      assert.equal(report.status, 'indexed', report.error);
      const version = report.sourceVersionId;
      assert.ok(version);
      const rows = await db.$queryRaw<
        Array<{ id: string; excerpt: string; key: string; label: string }>
      >`
        select id, excerpt, metadata->>'sectionKey' as key, section_key as label
        from knowledge_chunks
        where source_id = ${id} and source_version_id = ${version} and embedding_profile = ${profile}`;
      assert.equal(rows.length, 2);
      assert.equal(new Set(rows.map((row) => row.excerpt)).size, 2);
      return { id, version, rows };
    }

    const repeated = await ingest(
      'repeated',
      '<h1>Access</h1><p>Copper locker</p><h1>Access</h1><p>Nickel locker</p>',
    );
    assert.deepEqual(repeated.rows.map((row) => row.key).sort(), ['access-0', 'access-1']);
    // Restore the legacy SQL labels in this temporary database only.
    const restored = await db.knowledgeChunk.updateMany({
      where: { sourceId: repeated.id, sourceVersionId: repeated.version },
      data: { sectionKey: 'Access' },
    });
    assert.equal(restored.count, 2);

    // A single paragraph can span two physical chunks with one structural key.
    const split = await ingest('split', '<h1>Access</h1><p>LEFT' + 'x'.repeat(2700) + 'RIGHT</p>');
    assert.ok(split.rows.every((row) => row.key === 'access-0'));
    assert.equal(new Set(split.rows.map((row) => row.label)).size, 2);

    for (const enabled of [true, false]) {
      const mode = enabled ? 'with knowledge map' : 'without knowledge map';
      const links = new SourceLinkService(
        new RagService(new DisabledWebSearchProvider(), [], index, false),
        async () => scopes,
        enabled ? new KnowledgeMapService(new PrismaKnowledgeMapRepository(db)) : undefined,
      );
      const controller = createSourceController(links);
      async function preview(ref: SourceProvenance) {
        const href = internalSourceHref(ref.id, ref.metadata);
        return controller.open({
          request: new NextRequest(new URL(href, 'https://app.test')),
          params: { sourceId: ref.id },
          requestId: 'fixture',
          user: { id: 'reader' },
        });
      }
      async function history(ref: SourceProvenance): Promise<ChatMessage> {
        const view = await links.hydrateSession(
          {
            ...session,
            chatHistory: [
              {
                id: 'answer',
                role: 'assistant',
                createdAt: session.createdAt,
                content: 'Stored answer',
                sources: [ref],
                citationSegments: [{ markdown: 'Stored citation', sourceIds: [ref.id] }],
              },
            ],
          },
          'reader',
        );
        return view.chatHistory[0]!;
      }
      async function expectExact(ref: SourceProvenance, excerpt: string) {
        const response = await preview(ref);
        assert.equal(response.status, 200);
        assert.equal(response.kind, 'text');
        assert.ok(response.body.includes('<p>' + excerpt.replaceAll('>', '&gt;') + '</p>'));
        const answer = await history(ref);
        assert.equal(answer.sourceLinkStatus, undefined);
        assert.equal(answer.content, 'Stored answer');
        assert.equal(answer.sources?.[0]?.id, ref.id);
        assert.equal(answer.sources?.[0]?.excerpt, excerpt);
        assert.equal(answer.sources?.[0]?.metadata?.sectionKey, ref.metadata?.sectionKey);
        assert.equal(answer.sources?.[0]?.metadata?.sourceVersionId, ref.metadata?.sourceVersionId);
        assert.ok(answer.sources?.[0]?.href);
      }

      for (const [kind, ref] of [
        ['duplicate SQL heading', reference(repeated.id, repeated.version, 'Access')],
        ['shared metadata.sectionKey', reference(split.id, split.version, 'access-0')],
      ] as const) {
        await t.test(mode + ' / ' + kind + ' / preview', async () => {
          await assert.rejects(preview(ref), { status: 404, message: 'Source is unavailable' });
        });
        await t.test(mode + ' / ' + kind + ' / history', async () => {
          const answer = await history(ref);
          assert.equal(answer.sourceLinkStatus, 'unavailable');
          assert.deepEqual(answer.sources, []);
          assert.equal(answer.citationSegments, undefined);
          assert.doesNotMatch(answer.content, /Stored answer/);
          assert.deepEqual(await links.resolveSources([ref], 'reader', scopes, 'history'), {
            status: 'unavailable',
            sources: [],
          });
        });
      }
      await t.test(mode + ' / exact physical IDs', async () => {
        for (const { version, rows } of [repeated, split]) {
          for (const row of rows)
            await expectExact(reference(row.id, version, row.key), row.excerpt);
        }
      });
      await t.test(mode + ' / unique structural key and version', async () => {
        for (const row of repeated.rows) {
          await expectExact(reference(repeated.id, repeated.version, row.key), row.excerpt);
        }
      });
      await t.test(mode + ' / unique SQL locator and version', async () => {
        for (const row of split.rows) {
          await expectExact(reference(split.id, split.version, row.label), row.excerpt);
        }
      });
    }
  });
});
