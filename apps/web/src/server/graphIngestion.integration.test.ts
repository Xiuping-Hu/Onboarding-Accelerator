import assert from 'node:assert/strict';
import test from 'node:test';
import type { RagKnowledgeMapDraft } from '@onboarding/shared';
import {
  KnowledgeMapNotFoundError,
  KnowledgeMapValidationError,
  PrismaKnowledgeMapRepository,
} from './knowledgeMapService';
import { KnowledgeMapService } from './modules/knowledge-maps/knowledgeMap.application.service';
import { registerHandbook, withTestDatabase } from './modules/rag-ingestion/fixtures/ingestion';
import { reviewSourceVersion } from './ragIngestion/sourceVersionWriter';

void test('reviewed RAG editions feed graph proposals, explicit confirmations and withdrawal', async (t) => {
  await withTestDatabase(async (db) => {
    const { source, stage, ingest } = await registerHandbook(db);
    const scopes = [source.accessScope];
    const maps = new KnowledgeMapService(new PrismaKnowledgeMapRepository(db, scopes));
    const propose = () => maps.proposeFromSources('First week', [source.id, source.id]);
    const save = (slug: string, draft: RagKnowledgeMapDraft) =>
      maps.createDraft(
        { slug, title: 'Orientation', accessScope: source.accessScope, draft },
        'editor',
      );
    type Saved = Awaited<ReturnType<typeof save>>;
    const confirm = ({ mapId, versionId }: Saved) => maps.publish(mapId, versionId, 'reviewer');

    async function extract(version: string, text: RegExp) {
      const draft = await propose();
      assert.equal(draft.nodes.length, 2);
      assert.equal(draft.edges.length, 1);
      assert.equal(draft.edges[0]?.relationship, 'contains');
      assert.equal(new Set(draft.nodes.map((node) => node.clientKey)).size, 2);
      assert.match(draft.nodes.find((node) => node.title === source.title)!.summary, text);
      for (const item of [...draft.nodes, ...draft.edges]) {
        assert.deepEqual(item.evidence, [
          {
            sourceId: source.id,
            sourceVersionId: version,
            role: 'authoritative',
          },
        ]);
      }
      return draft;
    }

    async function checkHidden({ mapId, versionId }: Saved, leaf: string) {
      const map = await maps.getPublished(scopes, mapId);
      const hits = await maps.search(versionId, 'Handbook', scopes);
      const detail = await maps.getNodeDetail(versionId, leaf, scopes).catch((error) => {
        assert.ok(error instanceof KnowledgeMapNotFoundError);
        return null;
      });
      assert.deepEqual(
        {
          nodes: map.nodes.length,
          edges: map.edges.length,
          hits: hits.length,
          detail: Boolean(detail),
        },
        { nodes: 0, edges: 0, hits: 0, detail: false },
      );
    }

    async function rejectConfirmation(draft: Saved) {
      await assert.rejects(confirm(draft), KnowledgeMapValidationError);
      const map = await db.knowledgeMap.findUniqueOrThrow({ where: { id: draft.mapId } });
      assert.equal(map.currentVersionId, null);
      assert.equal(
        await db.knowledgeMapAuditEvent.count({
          where: { mapVersionId: draft.versionId, action: 'knowledge_map.publish' },
        }),
        0,
      );
    }

    const a = await stage('A');
    await assert.rejects(propose(), KnowledgeMapValidationError);
    await reviewSourceVersion(db, a.approval);
    const original = await extract(a.version, /Old/);
    assert.equal(await db.knowledgeMap.count(), 0);
    const first = await save('first', original);
    await assert.rejects(maps.getPublished(scopes, first.mapId), KnowledgeMapNotFoundError);
    await t.test('draft nodes cannot be read through published search and detail', async () => {
      const leaf = await db.knowledgeMapNode.findFirstOrThrow({
        where: { mapVersionId: first.versionId, title: source.title },
      });
      assert.equal((await maps.search(first.versionId, 'Handbook', scopes)).length, 0);
      await assert.rejects(
        maps.getNodeDetail(first.versionId, leaf.id, scopes),
        KnowledgeMapNotFoundError,
      );
    });
    await confirm(first);
    const published = await maps.getPublished(scopes, first.mapId);
    assert.equal(published.versionId, first.versionId);
    assert.equal(published.nodes.length, 2);
    const oldLeaf = published.nodes.find((node) => node.title === source.title)!;
    assert.equal(oldLeaf.sources[0]?.metadata?.sourceVersionId, a.version);
    const waiting = await save('awaiting-review', original);
    const b = await stage('B');
    assert.notEqual(b.version, a.version);
    await extract(a.version, /Old/);
    await reviewSourceVersion(db, b.approval);
    await t.test('a saved draft cannot publish after its evidence is superseded', () =>
      rejectConfirmation(waiting),
    );
    await t.test('an existing publication cannot present the superseded excerpt as current', () =>
      checkHidden(first, oldLeaf.id),
    );

    const revised = await extract(b.version, /New hours/);
    assert.equal((await ingest('B')).status, 'unchanged');
    assert.deepEqual(await propose(), revised);
    assert.equal(await db.knowledgeSourceVersion.count({ where: { sourceId: source.id } }), 2);
    assert.equal(await db.knowledgeMap.count(), 2);
    // A reviewer can edit a proposal without replacing its source binding.
    revised.nodes.find((node) => node.title === source.title)!.title = 'Reviewed handbook';
    const second = await save('revised', revised);
    assert.notEqual(second.versionId, first.versionId);
    await confirm(second);
    await assert.rejects(confirm(second), KnowledgeMapValidationError);
    const current = await maps.getPublished(scopes, second.mapId);
    assert.equal(current.nodes.length, 2);
    assert.equal(current.edges.length, 1);
    const leaf = current.nodes.find((node) => node.title === 'Reviewed handbook')!;
    assert.equal(leaf.evidenceHealth, 'current');
    assert.equal(leaf.sources[0]?.metadata?.sourceVersionId, b.version);
    assert.equal((await maps.search(second.versionId, 'new hours', scopes)).length, 1);
    assert.equal(
      await db.knowledgeMapSourceBinding.count({ where: { mapVersionId: second.versionId } }),
      3,
    );
    assert.equal(
      await db.knowledgeMapAuditEvent.count({
        where: { mapVersionId: second.versionId, action: 'knowledge_map.publish' },
      }),
      1,
    );

    // Keep a second reviewed source active. A manually assembled map can bind
    // its nodes to one source and the relationship to another.
    const other = await registerHandbook(db, { id: 'independent-guide', title: 'Systems guide' });
    const otherA = await other.stage('A');
    await reviewSourceVersion(db, otherA.approval);
    const manual: RagKnowledgeMapDraft = {
      objective: 'Systems',
      nodes: ['Accounts', 'Devices'].map((title) => ({
        clientKey: title,
        suggestedStableKey: title.toLowerCase(),
        kind: 'system',
        title,
        summary: 'Reviewed independently.',
        evidence: [
          { sourceId: other.source.id, sourceVersionId: otherA.version, role: 'authoritative' },
        ],
      })),
      edges: [
        {
          clientKey: 'link',
          fromClientKey: 'Accounts',
          toClientKey: 'Devices',
          relationship: 'related',
          evidence: revised.edges[0]!.evidence,
        },
      ],
    };
    const independent = await save('manual', manual);
    await confirm(independent);
    assert.equal((await maps.getPublished(scopes, independent.mapId)).edges.length, 1);
    const pendingEdge = await save('manual-pending', manual);
    const queued = await save('queued', revised);
    await db.knowledgeSource.update({ where: { id: source.id }, data: { enabled: false } });
    assert.equal(await maps.resolveSource(source.id, scopes), null);
    await t.test('withdrawn sources cannot generate new proposals', async () => {
      await assert.rejects(propose(), KnowledgeMapValidationError);
    });
    await t.test('withdrawal blocks pending confirmations', () => rejectConfirmation(queued));
    await t.test('withdrawal removes active node summaries and links from readers', () =>
      checkHidden(second, leaf.id),
    );
    await t.test(
      'an obsolete edge alone blocks publication without hiding independent nodes',
      async () => {
        await rejectConfirmation(pendingEdge);
        const visible = await maps.getPublished(scopes, independent.mapId);
        assert.deepEqual(
          visible.nodes.map((node) => node.title),
          ['Accounts', 'Devices'],
        );
        assert.deepEqual(visible.edges, []);
        const selection = await maps.proposeFromSources('Systems', [
          source.id,
          other.source.id,
          other.source.id,
        ]);
        assert.equal(selection.nodes.length, 2);
        assert.ok(
          selection.nodes.every(
            (node) =>
              node.evidence.length === 1 && node.evidence[0]?.sourceVersionId === otherA.version,
          ),
        );
      },
    );
  });
});
