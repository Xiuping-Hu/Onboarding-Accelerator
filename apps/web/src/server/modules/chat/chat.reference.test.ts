import assert from 'node:assert/strict';
import test from 'node:test';
import type { KnowledgeMapNodeDetail, SourceProvenance } from '@onboarding/shared';
import type { AnswerRequest } from '../../core/ports/answerProvider';
import { InMemorySessionRepository } from '../../sessionRepository';
import { SourceLinkService } from '../../sourceLinkService';
import { KnowledgeMapService } from '../knowledge-maps/knowledgeMap.application.service';
import { ChatService } from './chat.service';

const stored: SourceProvenance = {
  id: 'restricted-chunk',
  title: 'Restricted policy',
  excerpt: 'Archived confidential instructions.',
  sourceType: 'knowledge_base',
  metadata: { rootSourceId: 'restricted', sourceVersionId: 'v1', sectionKey: 'pay' },
};
const current: SourceProvenance = {
  id: 'handbook',
  title: 'Handbook',
  excerpt: 'Use the general help desk.',
};

async function chatWithGuide(
  resolved: SourceProvenance | null,
  message: string,
  referencedNodeId?: string,
  direct = false,
  maps?: KnowledgeMapService,
) {
  const sessions = new InMemorySessionRepository();
  const session = await sessions.create({}, 'owner');
  const nodeId = 'restricted-step';
  session.guide.rootNodeIds = [nodeId];
  session.guide.nodes[nodeId] = {
    id: nodeId,
    title: 'Restricted payroll',
    summary: 'Restricted details',
    sources: [stored],
    depth: 0,
    maxDepth: 0,
    children: [],
    status: 'generated',
    canExpand: false,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
  await sessions.save(session, 'owner');
  const requests: AnswerRequest[] = [];
  const scopes: (string[] | undefined)[] = [];
  let lookupsBeforeAnswer = 0;
  const links = new SourceLinkService(
    {
      resolveSource: async (id, options) => {
        scopes.push(options.allowedAccessScopes);
        return id === stored.id ? resolved : null;
      },
    },
    async () => [],
  );
  const chat = new ChatService(
    sessions,
    {
      retrieve: async (query) => ({
        query,
        sources: [current],
        knowledgeBaseSources: [current],
        webSources: [],
      }),
    },
    {
      answer: async (request) => {
        lookupsBeforeAnswer = scopes.length;
        requests.push(request);
        const source = request.sources[0]!;
        return {
          kind: 'answered',
          content: source.excerpt,
          citationSegments: [{ markdown: source.excerpt, sourceIds: [source.id] }],
        };
      },
    },
    undefined,
    maps,
    direct ? undefined : links,
    async (userId) => (userId === 'owner' ? ['all_users'] : []),
  );
  const response = await chat.chat(
    session.id,
    { sessionId: session.id, message, referencedNodeId, webSearchEnabled: false },
    'owner',
  );
  const saved = await sessions.get(session.id, 'owner');
  assert.deepEqual(saved.guide, session.guide);
  assert.equal(requests.length, 1);
  if (!direct) assert.ok(scopes.length > 0);
  for (const scope of scopes) assert.deepEqual(scope, ['all_users']);
  return { request: requests[0]!, response, transcript: saved.chatHistory, lookupsBeforeAnswer };
}

for (const [scenario, message, nodeId, direct] of [
  ['explicit node', 'Who approves this?', 'restricted-step', false],
  ['title match', 'What about payroll?', undefined, false],
  ['both paths', 'What about payroll?', 'restricted-step', false],
  ['no authority', 'What about payroll?', 'restricted-step', true],
] as const) {
  void test('chat cannot forward a revoked legacy guide through ' + scenario, async () => {
    const result = await chatWithGuide(null, message, nodeId, direct);
    assert.equal(result.lookupsBeforeAnswer, direct ? 0 : 1);
    assert.doesNotMatch(JSON.stringify(result.request), /restricted|archived/i);
    assert.doesNotMatch(JSON.stringify(result.response), /restricted|archived/i);
    assert.doesNotMatch(JSON.stringify(result.transcript), /restricted|archived/i);
    assert.equal(result.response.message.content, current.excerpt);
    assert.deepEqual(result.response.guideNodeIds, []);
    assert.deepEqual(
      result.response.sources.map((source) => source.id),
      [current.id],
    );
  });
}

void test('chat uses only the authorized passage from the original version and section', async () => {
  const fresh = { ...stored, excerpt: 'Current instructions.' };
  const result = await chatWithGuide(fresh, 'What about payroll?', 'restricted-step');
  assert.equal(result.lookupsBeforeAnswer, 1);
  assert.doesNotMatch(JSON.stringify(result), /archived/i);
  assert.equal(result.request.sources[0]?.excerpt, fresh.excerpt);
  assert.deepEqual(result.request.guideNodeIds, ['restricted-step']);
  assert.deepEqual(result.response.focusStepIds, ['restricted-step']);
  assert.equal(
    result.response.session?.chatHistory[0]?.roadmapReferences?.[0]?.title,
    'Restricted payroll',
  );
  for (const metadata of [
    { ...stored.metadata, sectionKey: 'different' },
    { ...stored.metadata, sourceVersionId: 'v2' },
    { ...stored.metadata, accessScope: 'finance' },
  ]) {
    const denied = await chatWithGuide(
      { ...fresh, metadata },
      'What about payroll?',
      'restricted-step',
    );
    assert.doesNotMatch(JSON.stringify(denied), /restricted|archived|current instructions/i);
  }
});

void test('a published map reference uses current node detail and skips the stored node with the same ID', async () => {
  const node: KnowledgeMapNodeDetail = {
    id: 'restricted-step',
    stableKey: 'step',
    title: 'Current stage',
    summary: 'Approved details',
    kind: 'task',
    evidenceHealth: 'current',
    controllingDocumentRequired: false,
    sources: [{ id: 'published', title: 'Published policy', excerpt: 'Current guidance.' }],
  };
  const unexpected = async () => assert.fail('Unexpected map operation');
  const maps = new KnowledgeMapService({
    getPublished: async (scopes) => {
      assert.deepEqual(scopes, ['all_users']);
      return {
        id: 'map',
        versionId: 'published-v2',
        versionNumber: 2,
        title: 'Current map',
        nodes: [node],
        edges: [],
      };
    },
    getNodeDetail: async (versionId, id, scopes) => {
      assert.equal(versionId, 'published-v2');
      assert.equal(id, node.id);
      assert.deepEqual(scopes, ['all_users']);
      return node;
    },
    accessScopesFor: unexpected,
    proposeFromSources: unexpected,
    search: unexpected,
    createDraft: unexpected,
    publish: unexpected,
    submitFeedback: unexpected,
    resolveSource: unexpected,
  });
  const result = await chatWithGuide(null, 'Who approves this?', node.id, false, maps);
  assert.equal(result.lookupsBeforeAnswer, 0);
  assert.equal(result.request.sources[0]?.id, 'published');
  assert.equal(result.response.message.content, 'Current guidance.');
  assert.equal(result.transcript[0]?.roadmapReferences?.[0]?.title, node.title);
  assert.doesNotMatch(JSON.stringify(result), /restricted payroll|archived|restricted-chunk/i);
});
