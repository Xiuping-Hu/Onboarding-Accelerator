import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { SourceProvenance } from '@onboarding/shared';
import type { RagInputAdapter } from '../../ragAdapters/types';
import { WebsiteAdapter } from '../../ragAdapters/websiteAdapter';
import { RagService, type RetrievalMetric } from './rag.service';

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

function adapter(id: string, retrieve: RagInputAdapter['retrieve']): RagInputAdapter {
  return {
    id,
    sourceKind: 'shared_directory_document',
    retrieve,
    canHandle: () => true,
    load: async () => [],
  };
}

function passage(id: string, excerpt = id, accessScope = 'all_users'): SourceProvenance {
  return {
    id,
    title: 'Guide',
    excerpt,
    sourceType: 'knowledge_base',
    score: 0.8,
    metadata: { accessScope },
  };
}

void test('independent lookups overlap and commit ties, traces and metrics in planned order', async () => {
  const vector = gate();
  const directory = gate();
  const web = gate();
  const log = gate();
  const started: string[] = [];
  const events: RetrievalMetric[] = [];
  const rag = new RagService(
    {
      search: async () => {
        started.push('web');
        await web.wait;
        return [
          { ...passage('web'), sourceType: 'web', score: 0.5 },
          { ...passage('private-web', 'Hidden', 'staff'), sourceType: 'web' },
        ];
      },
    },
    [
      adapter('a', async () => {
        started.push('a');
        await directory.wait;
        return [
          passage('tie', 'From adapter'),
          passage('a'),
          passage('private', 'Hidden', 'staff'),
        ];
      }),
      adapter('b', async () => {
        started.push('b');
        return [passage('b')];
      }),
    ],
    {
      retrieve: async () => {
        throw new Error('Unexpected fallback');
      },
      retrieveWithStats: async (_query, scopes) => {
        started.push('vector');
        assert.deepEqual(scopes, ['all_users']);
        await vector.wait;
        return { cacheStatus: 'hit', sources: [passage('tie', 'From vector'), passage('v')] };
      },
    },
    true,
    async (metric) => {
      events.push(metric);
      if (metric.tool === 'seed_knowledge') await log.wait;
    },
  );
  const pending = rag.retrieve('benefits', {
    webSearchEnabled: true,
    allowedAccessScopes: ['all_users'],
  });
  try {
    await nextTurn();
    assert.deepEqual(started, ['vector', 'a', 'web']);
    assert.deepEqual(
      events.map((event) => event.tool),
      ['seed_knowledge'],
    );
    web.open();
    directory.open();
    await nextTurn();
    assert.deepEqual(started, ['vector', 'a', 'web', 'b']);
  } finally {
    vector.open();
    web.open();
    directory.open();
    log.open();
  }
  const result = await pending;
  assert.deepEqual(
    result.agent?.steps.map((s) => [s.id, s.tool, s.sourceCount]),
    [
      ['step-1', 'seed_knowledge', 1],
      ['step-2', 'vector_knowledge', 2],
      ['step-3', 'input_adapter', 2],
      ['step-4', 'input_adapter', 1],
      ['step-5', 'web_search', 1],
    ],
  );
  assert.deepEqual(
    events.map((e) => e.tool),
    result.agent?.steps.map((s) => s.tool),
  );
  assert.equal(events[1]?.cacheHit, true);
  assert.deepEqual(
    result.sources.map((s) => [s.id, s.metadata?.retrievalStepId]),
    [
      ['tie', 'step-2'],
      ['v', 'step-2'],
      ['a', 'step-3'],
      ['b', 'step-4'],
      ['benefits', 'step-1'],
      ['web', 'step-5'],
    ],
  );
  assert.equal(result.sources[0]?.excerpt, 'From vector');
  assert.deepEqual(
    result.knowledgeBaseSources.map((s) => s.id),
    ['tie', 'v', 'a', 'b', 'benefits'],
  );
  assert.deepEqual(
    result.webSources.map((s) => s.id),
    ['web'],
  );
});

void test('a compound query never fans out requests to the same backend or shared directory', async () => {
  const active = new Set<string>();
  const calls: string[] = [];
  const queryOrder: string[] = [];
  const overlaps: string[] = [];
  let peak = 0;
  const retrieve = (lane: string, name: string) => async (query: string) => {
    calls.push(`${name}:${query}`);
    if (query !== queryOrder.at(-1)) queryOrder.push(query);
    if (active.has(lane)) overlaps.push(lane);
    active.add(lane);
    peak = Math.max(peak, active.size);
    await nextTurn();
    active.delete(lane);
    return [];
  };
  const adapters = Array.from({ length: 9 }, (_, i) =>
    adapter(String(i), retrieve('directory', String(i))),
  );
  const rag = new RagService(
    { search: retrieve('web', 'web') },
    adapters,
    { retrieve: retrieve('db', 'db') },
    false,
  );
  const query = 'Where is VPN? What is MFA?';
  const parts = [query, 'Where is VPN', 'What is MFA'];
  const result = await rag.retrieve(query, { webSearchEnabled: true });
  assert.equal(peak, 3);
  assert.deepEqual(overlaps, []);
  assert.deepEqual(result.agent?.subqueries, parts);
  assert.deepEqual(queryOrder, parts);
  assert.equal(calls.length, parts.length * (adapters.length + 2));
  for (const name of ['db', ...adapters.map((item) => item.id), 'web']) {
    assert.deepEqual(
      calls.filter((item) => item.startsWith(name + ':')),
      parts.map((q) => name + ':' + q),
    );
  }
  const steps = result.agent!.steps;
  assert.equal(steps.length, parts.length * (adapters.length + 3));
  for (const [index, step] of steps.entries()) {
    assert.equal(step.id, 'step-' + (index + 1));
    assert.equal(step.query, parts[Math.floor(index / (adapters.length + 3))]);
  }
});

void test('a single provider object reused across roles is never entered concurrently', async () => {
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const retrieve = async () => {
    calls++;
    maxActive = Math.max(maxActive, ++active);
    await nextTurn();
    active--;
    return [];
  };
  const shared = { ...adapter('shared', retrieve), search: retrieve };
  const rag = new RagService(shared, [shared], shared, false);
  await rag.retrieve('access', { webSearchEnabled: true });
  assert.equal(maxActive, 1);
  assert.equal(calls, 3);
});

void test('failed providers and loggers cannot discard authorized evidence or retry outside policy', async () => {
  const calls: string[] = [];
  const events: RetrievalMetric[] = [];
  const rag = new RagService(
    {
      search: async () => {
        calls.push('web');
        return [];
      },
    },
    [
      adapter('failed', () => {
        calls.push('failed');
        throw new Error('Confidential adapter failure');
      }),
      adapter('good', async () => {
        calls.push('good');
        return [passage('approved'), passage('hidden', 'Secret', 'staff')];
      }),
    ],
    {
      retrieve: async () => {
        calls.push('fallback');
        return [];
      },
      retrieveWithStats: async () => {
        calls.push('vector');
        await nextTurn();
        throw new Error('Confidential vector failure');
      },
    },
    false,
    (event) => {
      events.push(event);
      if (event.status === 'failed') throw new Error('Confidential logger failure');
      return Promise.reject(new Error('Confidential logger rejection'));
    },
  );
  const result = await rag.retrieve('access', {
    webSearchEnabled: false,
    allowedAccessScopes: ['all_users'],
  });
  assert.deepEqual(calls, ['vector', 'failed', 'good']);
  assert.deepEqual(
    result.sources.map((s) => s.id),
    ['approved'],
  );
  assert.deepEqual(
    result.agent?.steps.map((s) => [s.id, s.status]),
    [
      ['step-1', 'skipped'],
      ['step-2', 'failed'],
      ['step-3', 'failed'],
      ['step-4', 'completed'],
      ['step-5', 'skipped'],
    ],
  );
  assert.deepEqual(
    events.map((e) => [e.tool, e.sourceCount]),
    [
      ['vector_knowledge', 0],
      ['input_adapter', 0],
      ['input_adapter', 1],
    ],
  );
  assert.doesNotMatch(JSON.stringify([events, result]), /Confidential|Secret/);
});

void test('a web failure leaves the configured adapter usable without repeated URL fetches', async () => {
  const urls: string[] = [];
  const searches: string[] = [];
  const url = 'https://guides.example.invalid/access';
  const site = new WebsiteAdapter({
    allowlist: [url],
    maxPageBytes: 1000,
    maxChunksPerSource: 3,
    fetch: async (input) => {
      urls.push(input);
      await nextTurn();
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => '<html><body>Access help</body></html>',
      };
    },
  });
  const rag = new RagService(
    {
      search: async (query) => {
        searches.push(query);
        throw new Error('Confidential web provider failure');
      },
    },
    [site],
    undefined,
    false,
  );
  const result = await rag.retrieve(`Read (${url}) for access? Who owns support?`, {
    webSearchEnabled: true,
  });
  assert.equal(result.agent?.subqueries.length, 3);
  assert.deepEqual(searches, result.agent?.subqueries);
  assert.deepEqual(urls, [url]);
  assert.deepEqual(
    result.webSources.map((source) => source.uri),
    [url],
  );
  assert.deepEqual(
    result.agent?.steps.filter((step) => step.status === 'failed').map((step) => step.id),
    ['step-4', 'step-8', 'step-12'],
  );
  assert.doesNotMatch(JSON.stringify(result.agent), /Confidential/);
});
