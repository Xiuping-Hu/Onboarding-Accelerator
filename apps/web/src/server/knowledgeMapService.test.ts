import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrismaClient } from '@/generated/prisma/client';
import { PrismaKnowledgeMapRepository } from './knowledgeMapService';
import { KnowledgeMapService } from './modules/knowledge-maps/knowledgeMap.application.service';
import { PERSISTED_SOURCE_EXCERPT, SourceLinkService } from './sourceLinkService';

function createMapSourceRepository(enabled = true, chunkScope = 'hr', duplicate = false) {
  const source = {
    id: 'handbook',
    title: 'Handbook',
    accessScope: 'hr',
    uri: 'https://example.org/handbook',
    currentVersionId: 'v2',
    enabled,
  };
  const chunks = [
    { sourceVersionId: 'v1', sectionKey: 'Leave', key: 'leave-key', excerpt: 'Retired policy.' },
    { sourceVersionId: 'v2', sectionKey: 'Pay', key: 'pay-key', excerpt: 'Unrelated policy.' },
    {
      sourceVersionId: 'v2',
      sectionKey: 'Leave',
      key: 'leave-key',
      excerpt: 'Current leave policy.',
    },
  ];
  if (duplicate) {
    chunks.push({
      sourceVersionId: 'v2',
      sectionKey: 'Leave',
      key: 'leave-supplement',
      excerpt: 'A different policy.',
    });
  }
  const db = {
    knowledgeSource: {
      findFirst: async ({
        where,
      }: {
        where: { id: string; accessScope: { in: string[] }; enabled?: boolean };
      }) =>
        where.id === source.id &&
        where.accessScope.in.includes(source.accessScope) &&
        (where.enabled === undefined || where.enabled === source.enabled)
          ? source
          : null,
    },
    knowledgeChunk: {
      findMany: async ({
        where,
        take,
      }: {
        take: number;
        where: {
          sourceId: string;
          sourceVersionId?: string;
          OR?: Array<{ sectionKey?: string; metadata?: { path: string[]; equals: string } }>;
        };
      }) => {
        const matches = chunks.filter(
          (row) =>
            where.sourceId === 'handbook' &&
            (!where.sourceVersionId || where.sourceVersionId === row.sourceVersionId) &&
            (!where.OR ||
              where.OR.some(
                (filter) =>
                  filter.sectionKey === row.sectionKey ||
                  (filter.metadata?.path[0] === 'sectionKey' && filter.metadata.equals === row.key),
              )),
        );
        return matches
          .map((chunk) => ({
            ...chunk,
            metadata: { sectionKey: chunk.key, section: chunk.sectionKey, accessScope: chunkScope },
            uri: 'https://example.org/handbook/benefits',
          }))
          .slice(0, take);
      },
    },
  } as unknown as PrismaClient;
  return new PrismaKnowledgeMapRepository(db);
}

void test('locates old map references by the current published version and exact section key', async () => {
  const links = new SourceLinkService(
    { resolveSource: async () => null },
    async () => ['hr'],
    new KnowledgeMapService(createMapSourceRepository()),
  );
  const result = await links.resolveSources(
    [
      {
        id: 'handbook',
        title: 'Handbook',
        excerpt: PERSISTED_SOURCE_EXCERPT,
        metadata: { sourceVersionId: 'v2', sectionKey: 'leave-key' },
      },
    ],
    'user',
  );
  assert.equal(result.sources[0]?.excerpt, 'Current leave policy.');
  assert.equal(result.sources[0]?.href, '/api/sources/handbook?version=v2&section=leave-key');
  assert.equal(result.sources[0]?.uri, 'https://example.org/handbook/benefits');
});

void test('an ambiguous published heading cannot fall through to a plausible vector hit', async () => {
  let fallbacks = 0;
  const links = new SourceLinkService(
    {
      resolveSource: async () => {
        fallbacks++;
        return {
          id: 'handbook',
          title: 'Handbook',
          excerpt: 'A different policy.',
          metadata: { sourceVersionId: 'v2', sectionKey: 'Leave' },
        };
      },
    },
    async () => ['hr'],
    new KnowledgeMapService(createMapSourceRepository(true, 'hr', true)),
  );
  const locator = { sourceVersionId: 'v2', sectionKey: 'Leave' };
  assert.equal(await links.resolveSource('handbook', 'user', locator), null);
  assert.equal(fallbacks, 0);
  const exact = await links.resolveSource('handbook', 'user', {
    ...locator,
    sectionKey: 'leave-key',
  });
  assert.equal(exact?.excerpt, 'Current leave policy.');
});

void test('rejects disabled, inaccessible or removed map sections instead of using another passage', async () => {
  const active = createMapSourceRepository();
  assert.equal(await active.resolveSource('handbook', ['hr'], 'obsolete'), null);
  assert.equal(await active.resolveSource('handbook', ['all_users']), null);
  assert.equal(await createMapSourceRepository(false).resolveSource('handbook', ['hr']), null);
  assert.equal(
    await createMapSourceRepository(true, 'private').resolveSource('handbook', ['hr']),
    null,
  );
});

void test('knowledge map proposals group current source versions into grounded domains', async () => {
  const sources = [
    {
      id: 'source-a',
      title: 'Access setup',
      owner: 'IT',
      currentVersion: { id: 'version-a' },
    },
    {
      id: 'source-b',
      title: 'First workflow',
      owner: 'Operations',
      currentVersion: { id: 'version-b' },
    },
  ];
  const excerpts: Record<string, string> = {
    'source-a': 'Request access and confirm the approved systems.',
    'source-b': 'Complete the first reviewed workflow.',
  };
  let chunkIndex = 0;
  const db = {
    knowledgeSource: { findMany: async () => sources },
    knowledgeChunk: {
      findFirst: async () => ({ excerpt: excerpts[sources[chunkIndex++]?.id ?? ''] }),
    },
  } as unknown as PrismaClient;

  const draft = await new PrismaKnowledgeMapRepository(db).proposeFromSources('First week', [
    'source-a',
    'source-b',
  ]);

  assert.equal(draft.nodes.length, 4);
  assert.deepEqual(
    draft.nodes.filter((node) => !node.clientKey.includes('-source-')).map((node) => node.title),
    ['Tools & Access', 'Workflows & Operations'],
  );
  const accessNode = draft.nodes.find((node) => node.title === 'Access setup');
  assert.equal(accessNode?.evidence[0]?.sourceVersionId, 'version-a');
  assert.equal(accessNode?.evidence[0]?.role, 'authoritative');
  assert.equal(draft.edges.length, 2);
  assert.ok(draft.edges.every((edge) => edge.relationship === 'contains'));
});
