import assert from 'node:assert/strict';
import test from 'node:test';
import type { PublishedKnowledgeMap } from '@onboarding/shared';
import { InMemorySessionRepository } from './sessionRepository';
import { SessionService } from './modules/sessions/session.service';
import { projectKnowledgeMapToGuide } from './knowledgeMapProjection';
import { SourceLinkService } from './sourceLinkService';
import { ChatService } from './modules/chat/chat.service';

function published(title: string): PublishedKnowledgeMap {
  return {
    id: 'team-map',
    versionId: 'v1',
    versionNumber: 1,
    title: 'Roadmap',
    nodes: [
      {
        id: 'team-step',
        kind: 'task',
        stableKey: 'step',
        title,
        summary: title + ' description',
        controllingDocumentRequired: false,
        evidenceHealth: 'current',
        sources: [],
      },
    ],
    edges: [],
  };
}

async function fixture() {
  const sessions = new InMemorySessionRepository();
  const stored = await sessions.create({}, 'owner');
  stored.chatHistory = [
    {
      id: 'question',
      role: 'user',
      content: 'Which step comes next?',
      createdAt: stored.createdAt,
      roadmapReferences: [
        { nodeId: 'team-step', title: 'Previous team', summary: 'Private description' },
      ],
      guideNodeIds: ['team-step'],
    },
    {
      id: 'answer',
      role: 'assistant',
      content: 'Which process do you mean?',
      createdAt: stored.createdAt,
      guideNodeIds: ['team-step'],
      focusStepIds: ['team-step'],
    },
  ];
  await sessions.save(stored, 'owner');
  return { sessions, stored };
}

void test('history filters detached roadmap references, including on user messages and summary reads', async () => {
  const { sessions, stored } = await fixture();
  const service = new SessionService(
    sessions,
    new SourceLinkService({ resolveSource: async () => null }, async () => []),
  );
  const reads = [
    (await service.list('owner'))[0]!,
    await service.get(stored.id, 'owner'),
    await service.update(stored.id, { title: 'Updated' }, 'owner'),
  ];
  for (const view of reads) {
    assert.doesNotMatch(JSON.stringify(view), /Previous team|Private description|team-step/);
    assert.equal(view.chatHistory[0]!.content, stored.chatHistory[0]!.content);
    assert.equal(view.chatHistory[1]!.content, stored.chatHistory[1]!.content);
  }
  assert.deepEqual((await sessions.get(stored.id, 'owner')).chatHistory, stored.chatHistory);
});

void test('a list shares one current authorized map and never copies old detached labels', async () => {
  const { sessions, stored } = await fixture();
  const second = await sessions.create({}, 'owner');
  await sessions.save({ ...second, chatHistory: structuredClone(stored.chatHistory) }, 'owner');
  let allowed = true;
  let scopes = 0;
  let reads = 0;
  const maps = {
    resolveSource: async () => null,
    getPublished: async (access: string[]) => {
      reads++;
      assert.deepEqual(access, ['all_users']);
      if (!allowed) throw new Error('Private error');
      return published('Current title');
    },
  };
  const service = new SessionService(
    sessions,
    new SourceLinkService(
      { resolveSource: async () => null },
      async () => {
        scopes++;
        return ['all_users'];
      },
      maps,
    ),
  );
  const list = await service.list('owner');
  assert.equal(list.length, 2);
  for (const session of list) {
    assert.deepEqual(session.chatHistory[0]?.roadmapReferences, [
      { nodeId: 'team-step', title: 'Current title', summary: 'Current title description' },
    ]);
    assert.deepEqual(session.chatHistory[1]?.focusStepIds, ['team-step']);
  }
  assert.equal(scopes, 1);
  assert.equal(reads, 1);
  allowed = false;
  const denied = await service.list('owner');
  assert.doesNotMatch(JSON.stringify(denied), /Previous team|Private|team-step|Current title/);
  assert.equal(scopes, 2);
  assert.equal(reads, 2);
});

void test('projected nodes with no source excerpts still require a visible published node', async () => {
  const { sessions, stored } = await fixture();
  stored.guide = projectKnowledgeMapToGuide(published('Previous team'));
  await sessions.save(stored, 'owner');
  const maps = {
    resolveSource: async () => null,
    getPublished: async () => ({ ...published('Current'), nodes: [] }),
  };
  const service = new SessionService(
    sessions,
    new SourceLinkService({ resolveSource: async () => null }, async () => ['all_users'], maps),
  );
  const view = (await service.list('owner'))[0]!;
  assert.equal(view.guideNodeCount, 0);
  assert.doesNotMatch(JSON.stringify(view), /Previous team|Private description|team-step/);
  assert.ok((await sessions.get(stored.id, 'owner')).guide.nodes['team-step']);
});

void test('an archived map node cannot be offered as current guidance to the answer provider', async () => {
  const { sessions, stored } = await fixture();
  stored.guide = projectKnowledgeMapToGuide(published('Previous team'));
  await sessions.save(stored, 'owner');
  const sent: string[][] = [];
  const links = new SourceLinkService({ resolveSource: async () => null }, async () => [
    'all_users',
  ]);
  const service = new ChatService(
    sessions,
    {
      retrieve: async (query) => ({ query, sources: [], knowledgeBaseSources: [], webSources: [] }),
    },
    {
      answer: async (request) => {
        sent.push(request.guideNodeIds ?? []);
        return { kind: 'unsupported', subject: 'information' };
      },
    },
    undefined,
    undefined,
    links,
    async () => ['all_users'],
  );
  const response = await service.chat(
    stored.id,
    {
      sessionId: stored.id,
      message: 'What should my previous team do?',
      webSearchEnabled: false,
      referencedNodeId: 'team-step',
    },
    'owner',
  );
  assert.deepEqual(sent, [[]]);
  assert.doesNotMatch(JSON.stringify(response), /Previous team|Private description|team-step/);
  const saved = await sessions.get(stored.id, 'owner');
  assert.doesNotMatch(JSON.stringify(saved.chatHistory.slice(-2)), /Previous team|team-step/);
});
