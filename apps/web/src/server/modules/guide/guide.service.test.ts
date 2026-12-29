import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemorySessionRepository } from '../../sessionRepository';
import { KnowledgeMapNotFoundError } from '../../knowledgeMapService';
import { PERSISTED_SOURCE_EXCERPT, SourceLinkService } from '../../sourceLinkService';
import type { KnowledgeMapService } from '../knowledge-maps/knowledgeMap.application.service';
import { GuideService } from './guide.service';

void test('all guide root responses hide inaccessible historical answers and never return raw legacy evidence', async () => {
  const sessions = new InMemorySessionRepository();
  const saved = await sessions.create({}, 'owner');
  const source = { id: 'private-id', title: 'Private handbook', excerpt: PERSISTED_SOURCE_EXCERPT };
  saved.chatHistory = [
    {
      id: 'a1',
      role: 'assistant',
      content: 'Private answer.',
      createdAt: saved.createdAt,
      citationSegments: [{ markdown: 'Private citation.', sourceIds: [source.id] }],
      sources: [source],
    },
    {
      id: 'question',
      role: 'user',
      content: 'Who approves this?',
      createdAt: saved.createdAt,
      roadmapReferences: [
        { nodeId: 'private-node', title: 'Private stage', summary: 'Private summary' },
      ],
      guideNodeIds: ['private-node'],
    },
  ];
  saved.guide = {
    rootNodeIds: ['private-node', 'public-node'],
    expandedNodeIds: ['private-node'],
    selectedNodeId: 'private-node',
    nodes: {},
  };
  for (const id of saved.guide.rootNodeIds) {
    saved.guide.nodes[id] = {
      id,
      title: id,
      summary: id,
      depth: 0,
      maxDepth: 0,
      canExpand: false,
      status: 'generated',
      createdAt: saved.createdAt,
      updatedAt: saved.updatedAt,
      children: [],
      sources:
        id === 'private-node' ? [{ ...source, excerpt: 'Private stored guide excerpt.' }] : [],
    };
  }
  await sessions.save(saved, 'owner');
  const links = new SourceLinkService({ resolveSource: async () => null }, async () => [
    'all_users',
  ]);
  const maps = {
    accessScopesFor: async () => ['all_users'],
    getPublished: async () => ({ id: 'map', versionId: 'v2', nodes: [], edges: [] }),
  };
  for (const map of [
    undefined,
    maps,
    {
      ...maps,
      getPublished: async () => {
        throw new KnowledgeMapNotFoundError();
      },
    },
  ]) {
    const guide = new GuideService(sessions, map as KnowledgeMapService | undefined, links);
    const response = await guide.generateRoot(saved.id, {}, 'owner');
    assert.doesNotMatch(JSON.stringify(response), /private/i);
    assert.equal(response.session?.chatHistory[0]?.sourceLinkStatus, 'unavailable');
    assert.equal(response.session?.chatHistory[1]?.content, 'Who approves this?');
    if (!map) assert.deepEqual(response.rootNodeIds, ['public-node']);
  }
  assert.equal((await sessions.get(saved.id, 'owner')).chatHistory[0]?.content, 'Private answer.');
});

void test('a guide without an authorization resolver cannot echo a stored answer', async () => {
  const sessions = new InMemorySessionRepository();
  const saved = await sessions.create({}, 'owner');
  saved.chatHistory = [
    {
      id: 'old',
      role: 'assistant',
      content: 'Private answer.',
      createdAt: saved.createdAt,
      sources: [
        { id: 'private-source', title: 'Private document', excerpt: PERSISTED_SOURCE_EXCERPT },
      ],
    },
  ];
  await sessions.save(saved, 'owner');
  const response = await new GuideService(sessions).generateRoot(saved.id, {}, 'owner');
  assert.doesNotMatch(JSON.stringify(response), /private/i);
});

void test('root guide reads stored session state without generating nodes', async () => {
  const ownerId = 'test-user';
  const sessions = new InMemorySessionRepository();
  const session = await sessions.create({ title: 'Stored roadmap test' }, ownerId);
  const guide = new GuideService(sessions);

  const root = await guide.generateRoot(session.id, {}, ownerId);
  const saved = await sessions.get(session.id, ownerId);

  assert.deepEqual(root.rootNodeIds, []);
  assert.deepEqual(root.nodes, []);
  assert.equal(root.knowledgeMapEnabled, false);
  assert.equal(Object.keys(saved.guide.nodes).length, 0);
});
