import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourceProvenance } from '@onboarding/shared';
import type { RagInputAdapter } from '../../ragAdapters/types';
import type { WebSearchProvider } from '../../webSearchProvider';
import { RagService } from './rag.service';

void test('RagService merges seed knowledge, adaptor results, and web search results', async () => {
  const adapterSource: SourceProvenance = {
    id: 'shared:first-week-plan',
    title: 'Shared first week plan',
    excerpt: 'Shared directory plan names the onboarding buddy and first week checklist.',
    uri: 'file:///shared/first-week.md',
    sourceType: 'knowledge_base',
    score: 0.9,
  };
  const webSearchSource: SourceProvenance = {
    id: 'web:policy',
    title: 'Policy search result',
    excerpt: 'Search result for current policy.',
    uri: 'https://example.com/policy',
    sourceType: 'web',
    score: 0.6,
  };
  const adapter = {
    id: 'test-adapter',
    sourceKind: 'shared_directory_document',
    canHandle: () => true,
    load: async () => [],
    retrieve: async () => [adapterSource],
  } satisfies RagInputAdapter;
  const webSearchProvider = {
    search: async () => [webSearchSource],
  } satisfies WebSearchProvider;
  const rag = new RagService(webSearchProvider, [adapter]);

  const retrieval = await rag.retrieve('first week onboarding policy', { webSearchEnabled: true });

  assert.ok(retrieval.knowledgeBaseSources.some((source) => source.id === 'first-week'));
  assert.ok(retrieval.knowledgeBaseSources.some((source) => source.id === adapterSource.id));
  assert.ok(retrieval.webSources.some((source) => source.id === webSearchSource.id));
  assert.ok(retrieval.sources.some((source) => source.id === adapterSource.id));
});

void test('RagService plans agent retrieval steps and annotates source provenance', async () => {
  const adapterSource: SourceProvenance = {
    id: 'shared:benefits-owner',
    title: 'Benefits owner row',
    excerpt: 'Benefits checklist owner is the People Team.',
    uri: 'file:///shared/checklist.csv',
    sourceType: 'knowledge_base',
    score: 0.92,
  };
  const adapter = {
    id: 'test-sheet-adapter',
    sourceKind: 'shared_directory_sheet',
    canHandle: () => true,
    load: async () => [],
    retrieve: async () => [adapterSource],
  } satisfies RagInputAdapter;
  let webSearchCalls = 0;
  const webSearchProvider = {
    search: async () => {
      webSearchCalls += 1;
      return [];
    },
  } satisfies WebSearchProvider;
  const vectorKnowledgeBase = {
    retrieve: async (query: string) => [
      {
        id: `vector:${query}`,
        title: 'Vector benefits policy',
        excerpt: 'Semantic policy chunk for benefits ownership.',
        uri: 'db://knowledge_chunks/benefits-policy',
        sourceType: 'knowledge_base' as const,
        score: 0.74,
      },
    ],
  };
  const rag = new RagService(webSearchProvider, [adapter], vectorKnowledgeBase);

  const retrieval = await rag.retrieve('Who owns benefits checklist rows?', {
    webSearchEnabled: false,
  });

  assert.equal(retrieval.agent?.strategy, 'agentic-rag-v1');
  assert.deepEqual(retrieval.agent?.subqueries, [
    'Who owns benefits checklist rows?',
    'owns benefits checklist rows',
  ]);
  assert.equal(webSearchCalls, 0);
  assert.ok(
    retrieval.agent?.steps.some((step) => step.tool === 'web_search' && step.status === 'skipped'),
  );
  assert.ok(
    retrieval.agent?.steps.some(
      (step) => step.tool === 'vector_knowledge' && step.status === 'completed',
    ),
  );
  assert.equal(
    retrieval.sources.find((source) => source.id === adapterSource.id)?.metadata?.retrievalTool,
    'input_adapter',
  );
});

void test('RagService skips mock seed knowledge when it is disabled', async () => {
  const rag = new RagService({ search: async () => [] }, [], undefined, false);

  const retrieval = await rag.retrieve('first week', { webSearchEnabled: false });

  assert.equal(
    retrieval.knowledgeBaseSources.some((source) => source.id === 'first-week'),
    false,
  );
  assert.ok(
    retrieval.agent?.steps.some(
      (step) => step.tool === 'seed_knowledge' && step.status === 'skipped',
    ),
  );
});

void test('an explicit empty scope list prevents retrieval and source resolution', async () => {
  let calls = 0;
  const lookup = async () => {
    calls++;
    return [{ id: 'private', title: 'Restricted', excerpt: 'No access' }];
  };
  const rag = new RagService(
    { search: lookup },
    [
      {
        id: 'dir',
        sourceKind: 'shared_directory_document',
        canHandle: () => true,
        load: lookup,
        retrieve: lookup,
      },
    ],
    { retrieve: lookup },
  );
  const options = { webSearchEnabled: true, allowedAccessScopes: [] };
  const result = await rag.retrieve('benefits', options);
  assert.deepEqual(result.sources, []);
  assert.deepEqual(result.knowledgeBaseSources, []);
  assert.deepEqual(result.webSources, []);
  assert.equal(await rag.resolveSource('benefits', options), null);
  assert.equal(calls, 0);
});

void test('adapter authorization filters apply before reranking and to source lookups', async () => {
  const retrieve = async () => [
    {
      id: 'public',
      title: 'Public',
      excerpt: 'A',
      metadata: { sourceKind: 'shared_directory_document' },
    },
    { id: 'staff', title: 'Staff', excerpt: 'B', metadata: { accessScope: 'staff' } },
    {
      id: 'staff-web',
      title: 'Staff',
      excerpt: 'C',
      sourceType: 'web' as const,
      metadata: { accessScope: 'staff' },
    },
  ];
  const rag = new RagService(
    { search: async () => [] },
    [
      {
        id: 'dir',
        sourceKind: 'shared_directory_document',
        canHandle: () => true,
        load: retrieve,
        retrieve,
      },
    ],
    undefined,
    false,
  );
  const options = { webSearchEnabled: false, allowedAccessScopes: ['staff'] };
  const result = await rag.retrieve('directory', options);
  assert.deepEqual(
    result.sources.map((source) => source.id),
    ['staff', 'staff-web'],
  );
  assert.deepEqual(
    result.knowledgeBaseSources.map((source) => source.id),
    ['staff'],
  );
  const publicOptions = { webSearchEnabled: false, allowedAccessScopes: ['all_users'] };
  const publicResult = await rag.retrieve('directory', publicOptions);
  assert.deepEqual(
    publicResult.sources.map((source) => source.id),
    ['public'],
  );
  assert.equal(await rag.resolveSource('staff', publicOptions), null);
  assert.equal(await rag.resolveSource('staff-web', publicOptions), null);
});

void test('vector sources and root aliases always reauthorize without an adapter fallback', async () => {
  const source: SourceProvenance = {
    id: 'chunk-a',
    title: 'Restricted',
    excerpt: 'First version',
    metadata: { accessScope: 'staff', rootSourceId: 'guide' },
  };
  let current: SourceProvenance | null = { ...source, excerpt: 'New version' };
  const lookups: string[] = [];
  const rag = new RagService(
    { search: async () => [] },
    [
      {
        id: 'local',
        sourceKind: 'shared_directory_document',
        canHandle: () => true,
        load: async () => [],
        retrieve: async (query) => (query ? [] : [source]),
      },
    ],
    {
      retrieve: async () => [source],
      resolveSource: async (id, scopes) => {
        lookups.push(id);
        assert.deepEqual(scopes, ['staff']);
        return current;
      },
    },
    false,
  );
  const options = { webSearchEnabled: false, allowedAccessScopes: ['staff'] };
  await rag.retrieve('access', options);
  assert.equal((await rag.resolveSource('chunk-a', options))?.excerpt, 'New version');
  current = null;
  assert.equal(await rag.resolveSource('chunk-a', options), null);
  assert.equal(await rag.resolveSource('guide', options), null);
  assert.deepEqual(lookups, ['chunk-a', 'chunk-a', 'guide']);
});

void test('a failed logger does not affect successful retrieval or expose the original error', async () => {
  const events: unknown[] = [];
  const rag = new RagService(
    { search: async () => [] },
    [],
    {
      retrieve: async () => {
        throw new Error('Private document and private question');
      },
    },
    true,
    (event) => {
      events.push(event);
      throw new Error('Private logger error');
    },
  );
  const result = await rag.retrieve('benefits', { webSearchEnabled: false });
  assert.equal(result.sources[0]?.id, 'benefits');
  assert.equal(events.length, 2);
  assert.ok(result.agent?.steps.some((step) => step.status === 'failed'));
  assert.doesNotMatch(JSON.stringify(events), /private|benefits/i);
  assert.doesNotMatch(JSON.stringify(result.agent?.steps), /private/i);
});

void test('a versioned source alias takes precedence over a similarly named adapter entry', async () => {
  const stale = {
    id: 'dir:old',
    title: 'Old',
    excerpt: 'Retired',
    metadata: { accessScope: 'staff', rootSourceId: 'dir:guide' },
  };
  const rag = new RagService(
    { search: async () => [] },
    [
      {
        id: 'dir',
        sourceKind: 'shared_directory_document',
        canHandle: () => true,
        load: async () => [],
        retrieve: async () => [stale],
      },
    ],
    {
      retrieve: async () => [
        {
          ...stale,
          id: 'v5:rag:doc',
          metadata: { ...stale.metadata, sourceVersionId: 'v5' },
        },
      ],
      resolveSource: async () => null,
    },
    false,
  );
  const options = { webSearchEnabled: false, allowedAccessScopes: ['staff'] };
  await rag.retrieve('guide', options);
  assert.equal(await rag.resolveSource('dir:guide', options), null);
});
