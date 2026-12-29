import assert from 'node:assert/strict';
import test from 'node:test';
import type { OnboardingSession, SourceProvenance } from '@onboarding/shared';
import { SessionService } from './modules/sessions/session.service';
import { InMemorySessionRepository } from './sessionRepository';
import {
  DirectSourceLinkResolver,
  PERSISTED_SOURCE_EXCERPT,
  SourceLinkService,
} from './sourceLinkService';

const resolvedKnowledgeSource: SourceProvenance = {
  id: 'handbook',
  title: 'Employee handbook',
  excerpt: 'Approved handbook excerpt.',
  uri: 'kb://handbook',
  sourceType: 'knowledge_base',
};

function createService(resolved: SourceProvenance | null = resolvedKnowledgeSource) {
  return new SourceLinkService({ resolveSource: async () => resolved }, async () => ['all_users']);
}

const section: SourceProvenance = {
  id: 'v1:handbook#chunk-2',
  title: 'Employee handbook',
  excerpt: 'Submit leave requests through HR.',
  uri: 'https://example.org/handbook',
  sourceType: 'knowledge_base',
  metadata: {
    rootSourceId: 'handbook',
    sourceId: 'handbook',
    sourceVersionId: 'v1',
    sectionKey: 'leave',
    section: 'Benefits > Leave',
    accessScope: 'all_users',
  },
};

void test('hides an entire revoked answer on list, read and update while retaining the stored transcript', async () => {
  const sessions = new InMemorySessionRepository();
  const stored = await sessions.create({ title: 'Account questions' }, 'owner');
  const createdAt = stored.createdAt;
  stored.chatHistory = [
    { id: 'question', role: 'user', content: 'What is the process?', createdAt },
    {
      id: 'answer',
      role: 'assistant',
      content: 'Restricted response body.',
      createdAt,
      citationSegments: [
        { markdown: 'First claim', sourceIds: ['handbook'] },
        { markdown: 'Restricted passage.', sourceIds: [section.id] },
      ],
      sources: [resolvedKnowledgeSource, { ...section, excerpt: PERSISTED_SOURCE_EXCERPT }],
      guideNodeIds: ['restricted-step'],
      focusStepIds: ['restricted-step'],
      roadmapReferences: [{ nodeId: 'restricted-step', title: 'Restricted title' }],
    },
    { id: 'later', role: 'assistant', content: 'How can I help?', createdAt },
  ];
  await sessions.save(stored, 'owner');
  let permitted = false;
  const service = new SessionService(
    sessions,
    new SourceLinkService(
      {
        resolveSource: async (id) =>
          id === 'handbook' ? resolvedKnowledgeSource : permitted ? section : null,
      },
      async () => ['all_users'],
    ),
  );
  const reads = [
    (await service.list('owner'))[0]!,
    await service.get(stored.id, 'owner'),
    await service.update(stored.id, { title: 'Updated title' }, 'owner'),
  ];
  for (const read of reads) {
    const answer = read.chatHistory[1]!;
    assert.doesNotMatch(JSON.stringify(answer), /restricted|First claim|handbook|leave/i);
    assert.equal(answer.sourceLinkStatus, 'unavailable');
    assert.equal(answer.id, 'answer');
    assert.match(answer.content, /unavailable/i);
    assert.deepEqual(read.chatHistory[0], stored.chatHistory[0]);
    assert.deepEqual(read.chatHistory[2], stored.chatHistory[2]);
  }
  assert.deepEqual((await sessions.get(stored.id, 'owner')).chatHistory, stored.chatHistory);
  permitted = true;
  const restored = (await service.get(stored.id, 'owner')).chatHistory[1]!;
  assert.equal(restored.content, 'Restricted response body.');
  assert.deepEqual(restored.citationSegments, stored.chatHistory[1]?.citationSegments);
  assert.equal(restored.sourceLinkStatus, undefined);
});

void test('hides unresolved historical citations but preserves the current answer when a source link failed', async () => {
  const session = await new InMemorySessionRepository().create({}, 'owner');
  session.chatHistory = ['unbound', 'partial', 'current'].map((id) => ({
    id,
    role: 'assistant',
    content: 'This is a new answer.',
    createdAt: session.createdAt,
    citationSegments: [{ markdown: 'Restricted text.', sourceIds: ['unknown'] }],
    sources: id === 'partial' ? [resolvedKnowledgeSource] : [],
  }));
  session.chatHistory[2]!.sourceLinkStatus = 'unavailable';
  const result = await createService().hydrateSession(session, 'owner', ['all_users'], 'current');
  assert.deepEqual(result.chatHistory[2], session.chatHistory[2]);
  assert.doesNotMatch(
    JSON.stringify(result.chatHistory.slice(0, 2)),
    /new answer|Restricted|unknown/,
  );
  assert.ok(
    result.chatHistory.slice(0, 2).every((item) => item.sourceLinkStatus === 'unavailable'),
  );
});

void test('scope lookup failure cannot expose prior text or private source references', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const session = await new InMemorySessionRepository().create({}, 'owner');
  session.chatHistory = [
    {
      id: 'turn',
      role: 'assistant',
      content: 'Restricted answer.',
      createdAt: session.createdAt,
      sources: [section],
    },
  ];
  const links = new SourceLinkService({ resolveSource: async () => section }, async () => {
    throw new Error('Permission storage unavailable');
  });
  const result = await links.hydrateSession(session, 'owner');
  assert.doesNotMatch(JSON.stringify(result), /Restricted|handbook/);
  assert.equal(result.chatHistory[0]?.sourceLinkStatus, 'unavailable');
});

void test('routes each cited chunk to an authenticated preview even with an HTTP document URL', async () => {
  const sources = [
    section,
    {
      ...section,
      id: 'v1:handbook#chunk-3',
      metadata: { ...section.metadata, sectionKey: 'payroll' },
    },
  ];
  const live = await createService().resolveSources(sources, 'user-1', ['all_users']);
  const direct = await new DirectSourceLinkResolver().resolveSources(sources);
  for (const result of [live, direct]) {
    assert.deepEqual(
      result.sources.map((item) => item.href),
      [
        '/api/sources/v1%3Ahandbook%23chunk-2?version=v1&section=leave',
        '/api/sources/v1%3Ahandbook%23chunk-3?version=v1&section=payroll',
      ],
    );
  }
});

void test('reauthorizes the persisted chunk ID, preserving the citation ID and replacing old fields', async () => {
  const service = new SourceLinkService(
    {
      resolveSource: async (id, options) =>
        id === 'v1:handbook#chunk-2' && options.allowedAccessScopes?.includes('all_users')
          ? section
          : null,
    },
    async () => ['all_users'],
  );
  const restored = await service.resolveSources(
    [
      {
        ...section,
        title: 'Former title',
        excerpt: PERSISTED_SOURCE_EXCERPT,
        uri: 'https://old.example.org/stale',
        href: 'https://old.example.org/stale',
      },
    ],
    'user-1',
  );
  assert.equal(restored.status, 'ready');
  assert.equal(restored.sources[0]?.id, 'v1:handbook#chunk-2');
  assert.equal(restored.sources[0]?.excerpt, 'Submit leave requests through HR.');
  assert.equal(
    restored.sources[0]?.href,
    '/api/sources/v1%3Ahandbook%23chunk-2?version=v1&section=leave',
  );
  assert.doesNotMatch(JSON.stringify(restored), /old\.example|Former title/);
});

void test('rejects another chunk, version, section, parent or unauthorized scope instead of showing stale evidence', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const stored = { ...section, uri: undefined, excerpt: PERSISTED_SOURCE_EXCERPT };
  for (const candidate of [
    { ...section, id: 'v1:handbook#chunk-1' },
    { ...section, metadata: { ...section.metadata, sourceVersionId: 'v2' } },
    { ...section, metadata: { ...section.metadata, sectionKey: 'payroll' } },
    { ...section, metadata: { ...section.metadata, rootSourceId: 'benefits' } },
    { ...section, metadata: { ...section.metadata, accessScope: 'admin' } },
    { ...section, metadata: undefined },
    null,
  ]) {
    const result = await createService(candidate).resolveSources([stored], 'user-1');
    assert.deepEqual(result, { sources: [], status: 'unavailable' });
  }
});

void test('revalidates older unredacted session links and hides the entire set after revocation', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const session: OnboardingSession = {
    id: 'history',
    title: 'Plan',
    createdAt: '2026-07-28T00:00:00.000Z',
    updatedAt: '2026-07-28T00:00:00.000Z',
    settings: { webSearchEnabled: false },
    guide: { rootNodeIds: [], nodes: {}, expandedNodeIds: [] },
    chatHistory: [
      {
        id: 'earlier',
        role: 'assistant',
        content: 'See HR.',
        createdAt: '2026-07-28T00:00:00.000Z',
        sources: [resolvedKnowledgeSource, { ...section, href: 'https://example.org/handbook' }],
      },
    ],
  };
  const hydrated = await createService(null).hydrateSession(session, 'user-1');
  assert.deepEqual(hydrated.chatHistory[0]?.sources, []);
  assert.equal(hydrated.chatHistory[0]?.sourceLinkStatus, 'unavailable');
});

void test('keeps a legacy root citation ID when an authorized current chunk belongs to that root', async () => {
  const restored = await createService(section).resolveSources(
    [
      {
        id: 'handbook',
        title: 'Employee handbook',
        excerpt: PERSISTED_SOURCE_EXCERPT,
      },
    ],
    'user-1',
  );
  assert.equal(restored.sources[0]?.id, 'handbook');
  assert.equal(
    restored.sources[0]?.href,
    '/api/sources/v1%3Ahandbook%23chunk-2?version=v1&section=leave',
  );
});

void test('does not trust already populated company links outside an authorized retrieval', async () => {
  const result = await createService(null).resolveSources([section], 'user-1');
  assert.deepEqual(result, { sources: [], status: 'unavailable' });
});

void test('rechecks a live knowledge-map binding before displaying a versioned section', async () => {
  const stale = {
    id: 'handbook',
    title: 'Employee handbook',
    excerpt: 'Section: leave',
    metadata: { sourceVersionId: 'retired', sectionKey: 'leave' },
  };
  const result = await createService(section).resolveSources([stale], 'user-1', ['all_users']);
  assert.deepEqual(result, { sources: [], status: 'unavailable' });
});

void test('uses direct HTTP links and internal routes for resolved company sources', async () => {
  const service = createService();
  const result = await service.resolveSources(
    [
      {
        id: 'web',
        title: 'Web policy',
        excerpt: 'Public policy',
        uri: 'https://example.com/policy',
        sourceType: 'web',
      },
      resolvedKnowledgeSource,
    ],
    'user-1',
  );

  assert.equal(result.status, 'ready');
  assert.equal(result.sources[0]?.href, 'https://example.com/policy');
  assert.equal(result.sources[1]?.href, '/api/sources/handbook');
});

void test('reuses access scopes already authorized for the live chat retrieval', async () => {
  let accessScopeLookups = 0;
  const service = new SourceLinkService({ resolveSource: async () => null }, async () => {
    accessScopeLookups += 1;
    throw new Error('live responses must reuse the retrieval authorization');
  });

  const result = await service.resolveSources([resolvedKnowledgeSource], 'user-1', ['engineering']);

  assert.equal(accessScopeLookups, 0);
  assert.equal(result.status, 'ready');
  assert.equal(result.sources[0]?.href, '/api/sources/handbook');
});

void test('reauthorizes and hydrates redacted historical source references', async () => {
  const service = createService();
  const session: OnboardingSession = {
    id: 'session-1',
    title: 'Plan',
    createdAt: '2026-07-28T00:00:00.000Z',
    updatedAt: '2026-07-28T00:00:00.000Z',
    settings: { webSearchEnabled: false },
    guide: { rootNodeIds: [], nodes: {}, expandedNodeIds: [] },
    chatHistory: [
      {
        id: 'message-1',
        role: 'assistant',
        content: 'Read the handbook.',
        createdAt: '2026-07-28T00:00:00.000Z',
        sourceLinkStatus: 'unavailable',
        sources: [
          {
            id: 'handbook',
            title: 'Stored title',
            excerpt: PERSISTED_SOURCE_EXCERPT,
            sourceType: 'knowledge_base',
          },
        ],
      },
    ],
  };

  const hydrated = await service.hydrateSession(session, 'user-1');
  const source = hydrated.chatHistory[0]?.sources?.[0];

  assert.equal(source?.title, 'Employee handbook');
  assert.equal(source?.excerpt, 'Approved handbook excerpt.');
  assert.equal(source?.href, '/api/sources/handbook');
  assert.equal(hydrated.chatHistory[0]?.sourceLinkStatus, undefined);
});

void test('resolves access scopes once while hydrating an entire chat history', async () => {
  let accessScopeLookups = 0;
  const service = new SourceLinkService(
    { resolveSource: async () => resolvedKnowledgeSource },
    async () => {
      accessScopeLookups += 1;
      return ['all_users'];
    },
  );
  const session: OnboardingSession = {
    id: 'session-1',
    title: 'Plan',
    createdAt: '2026-07-28T00:00:00.000Z',
    updatedAt: '2026-07-28T00:00:00.000Z',
    settings: { webSearchEnabled: false },
    guide: { rootNodeIds: [], nodes: {}, expandedNodeIds: [] },
    chatHistory: ['message-1', 'message-2'].map((id) => ({
      id,
      role: 'assistant' as const,
      content: 'Read the handbook.',
      createdAt: '2026-07-28T00:00:00.000Z',
      sources: [
        {
          id: 'handbook',
          title: 'Stored title',
          excerpt: PERSISTED_SOURCE_EXCERPT,
          sourceType: 'knowledge_base' as const,
        },
      ],
    })),
  };

  const hydrated = await service.hydrateSession(session, 'user-1');

  assert.equal(accessScopeLookups, 1);
  assert.ok(
    hydrated.chatHistory.every((message) => message.sources?.[0]?.href === '/api/sources/handbook'),
  );
});

void test('a history read shares exact source lookups across turns without reusing authority', async () => {
  const session = await new InMemorySessionRepository().create({}, 'owner');
  const lookups: string[] = [];
  let active = true;
  const links = new SourceLinkService(
    {
      resolveSource: async (id, _options, key) => {
        lookups.push(String(key));
        if (!active) return null;
        return {
          ...section,
          id,
          excerpt: 'Published ' + key,
          metadata: { ...section.metadata, sectionKey: key },
        };
      },
    },
    async () => ['all_users'],
  );
  const history = (id: string, key = 'leave', version = 'v1', root = 'handbook') => ({
    id,
    role: 'assistant' as const,
    createdAt: session.createdAt,
    content: 'See ' + key,
    sources: [
      {
        ...section,
        id: 'handbook',
        excerpt: PERSISTED_SOURCE_EXCERPT,
        metadata: {
          ...section.metadata,
          sectionKey: key,
          sourceVersionId: version,
          rootSourceId: root,
        },
      },
    ],
  });
  session.chatHistory = [
    ...Array.from({ length: 20 }, (_, i) => history(String(i))),
    history('other', 'pay'),
    history('obsolete', 'leave', 'v0'),
    history('wrong-root', 'leave', 'v1', 'old-handbook'),
  ];
  const next: OnboardingSession = {
    ...session,
    id: 'second-session',
    chatHistory: [history('again')],
  };
  const [first, second] = await links.hydrateSessions([session, next], 'owner');
  assert.equal(lookups.length, 4);
  assert.equal(first?.chatHistory[0]?.sources?.[0]?.excerpt, 'Published leave');
  assert.equal(first?.chatHistory[20]?.sources?.[0]?.excerpt, 'Published pay');
  assert.equal(first?.chatHistory[21]?.sourceLinkStatus, 'unavailable');
  assert.equal(first?.chatHistory[22]?.sourceLinkStatus, 'unavailable');
  assert.equal(second?.chatHistory[0]?.sources?.[0]?.excerpt, 'Published leave');
  active = false;
  const revoked = await links.hydrateSession(next, 'owner');
  assert.equal(lookups.length, 5);
  assert.equal(revoked.chatHistory[0]?.sourceLinkStatus, 'unavailable');
  assert.equal(next.chatHistory[0]?.sources?.[0]?.excerpt, PERSISTED_SOURCE_EXCERPT);
});

void test('fails closed without returning source metadata when resolution fails', async () => {
  const originalConsoleError = console.error;
  console.error = () => undefined;
  let result;
  try {
    result = await createService(null).resolveSources(
      [
        {
          id: 'missing',
          title: 'Stored title',
          excerpt: PERSISTED_SOURCE_EXCERPT,
        },
      ],
      'user-1',
    );
  } finally {
    console.error = originalConsoleError;
  }

  assert.deepEqual(result, { sources: [], status: 'unavailable' });
});
