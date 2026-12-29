import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

function run(input) {
  const args = [
    fileURLToPath(import.meta.resolve('tsx/cli')),
    '--tsconfig',
    'scripts/tsconfig.json',
    'scripts/rag-evaluate-vector.ts',
  ];
  if (input !== undefined) args.push('--stdin');
  return spawnSync(process.execPath, args, {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    timeout: 90000,
    input,
    env: {
      ...process.env,
      DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
      TEST_DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
      EMBEDDING_PROVIDER: 'openai',
      OPENAI_API_KEY: '',
      RAG_VECTOR_ENABLED: 'false',
      RAG_CACHE_MAX_ENTRIES: '0',
    },
  });
}

test('offline pgvector replay ranks real authorized snapshots and outputs only evaluator fields', () => {
  const result = run();
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const rows = JSON.parse(result.stdout);
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.equal(byId.size, rows.length);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['expectedIds', 'id', 'indexedIds', 'rankedIds']);
    assert.ok(row.indexedIds.length > 5);
    assert.ok(row.rankedIds.every((id) => row.indexedIds.includes(id)));
    assert.ok(
      row.expectedIds.every((id) => row.rankedIds.slice(0, 5).includes(id)),
      row.id,
    );
    if (!row.expectedIds.length) assert.deepEqual(row.rankedIds, []);
  }
  for (const id of ['vpn-short', 'vpn-full']) {
    assert.equal(byId.get(id).rankedIds[0], 'network-setup');
  }
  assert.equal(byId.get('sso').rankedIds[0], 'sign-in');
  assert.equal(byId.get('mfa').rankedIds[0], 'verification');
  const compound = byId.get('laptop-and-mileage');
  assert.deepEqual(compound.expectedIds, ['laptop-collection', 'mileage-claims']);
  assert.deepEqual(new Set(compound.rankedIds.slice(0, 2)), new Set(compound.expectedIds));
  // "Company" alone no longer admits unrelated sign-in and network instructions.
  assert.ok(
    compound.rankedIds.every((id) => compound.expectedIds.includes(id) || id === 'orientation'),
  );
  assert.equal(byId.get('salary-manager').rankedIds[0], 'payroll-review');
  assert.ok(!byId.get('salary-new-hire').indexedIds.includes('payroll-review'));
  assert.deepEqual(byId.get('salary-new-hire').rankedIds, []);
  assert.deepEqual(byId.get('passport').rankedIds, []);
  const before = byId.get('badge-before');
  const after = byId.get('badge-after');
  assert.equal(before.rankedIds[0], 'badge-reception');
  assert.equal(after.rankedIds[0], 'badge-kiosk');
  assert.ok(!before.indexedIds.includes('badge-kiosk'));
  assert.ok(!after.indexedIds.includes('badge-reception'));
});

test('seven relevant candidates move the second answer inside the five-source window before truncation', async (t) => {
  const unregister = register({
    tsconfig: fileURLToPath(new URL('./tsconfig.json', import.meta.url)),
  });
  t.after(unregister);
  const { publish, visibleIndex, withVectorFixture } = await import('./rag-evaluate-vector.ts');
  const { LocalHashEmbeddingService } = await import('../apps/web/src/server/embeddingService.ts');
  const { localHashEmbeddingProfile } = await import('../apps/web/src/server/embeddingProfile.ts');
  const { PgvectorKnowledgeBase } = await import('../apps/web/src/server/pgvectorKnowledgeBase.ts');
  const { RagService } = await import('../apps/web/src/server/modules/rag/rag.service.ts');
  const { DisabledWebSearchProvider } = await import('../apps/web/src/server/webSearchProvider.ts');

  await withVectorFixture(async (db) => {
    const material = (id, title, text) => ({ id, title, text, audience: 'all_users' });
    const locations = ['north', 'east', 'south', 'west', 'central'];
    const documents = [
      ...locations.map((site) =>
        material(
          site,
          'Calibration toolkit',
          `# Calibration toolkit\n\nCollect the calibration toolkit at the ${site} workshop.`,
        ),
      ),
      material(
        'correction',
        'Editorial review',
        '# Corrections\n\nUse the draft review page to report a typo in a handbook. Select the sentence and record your proposed replacement in the notes before sending the request.',
      ),
      material(
        'proof',
        'Editorial review',
        '# Copy review\n\nMark the location of the typo and keep the proposed correction in a separate note until the editor reviews that chapter.',
      ),
    ];
    const embeddings = new LocalHashEmbeddingService();
    await publish(db, embeddings, documents, 'all_users', 'initial');
    const scopes = ['all_users'];
    const index = await visibleIndex(db, scopes);
    assert.equal(index.size, 7);
    const vectors = new PgvectorKnowledgeBase(db, embeddings, 5, scopes, localHashEmbeddingProfile);
    const rag = new RagService(new DisabledWebSearchProvider(), [], vectors, false);
    const question = 'Where is the calibration toolkit? How do I report a typo?';
    const key = (source) => index.get(source.id);
    let previous;
    for (const status of ['miss', 'hit']) {
      const result = await rag.retrieve(question, {
        webSearchEnabled: false,
        allowedAccessScopes: scopes,
      });
      const steps = result.agent.steps.filter((step) => step.tool === 'vector_knowledge');
      assert.deepEqual(
        steps.map((step) => [step.cacheStatus, step.sourceCount]),
        [
          [status, 5],
          [status, 5],
          [status, 2],
        ],
      );
      const raw = result.knowledgeBaseSources.map(key);
      assert.deepEqual(new Set(raw.slice(0, 5)), new Set(locations));
      assert.deepEqual(raw.slice(5), ['correction', 'proof']);
      const ranked = result.sources.map(key);
      assert.ok(ranked.length > 5);
      // The first four stay in order, the fifth moves down, and the seventh is dropped.
      assert.deepEqual(ranked, [...raw.slice(0, 4), 'correction', raw[4]]);
      if (previous) assert.deepEqual(ranked, previous);
      previous = ranked;
    }
  }, false);
});

test('custom labels cannot supply rankings or create indexed passages', () => {
  const result = run(
    JSON.stringify({
      id: 'intentional-miss',
      input: { question: 'What is the virtual private network?' },
      expectedOutput: 'This private text stays out of the report.',
      metadata: { expectedIds: 'invented-document' },
    }),
  );
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  const [row] = JSON.parse(result.stdout);
  assert.deepEqual(row.expectedIds, ['invented-document']);
  assert.equal(row.rankedIds[0], 'network-setup');
  assert.ok(!row.indexedIds.includes('invented-document'));
  assert.doesNotMatch(result.stdout, /private text|virtual private network/i);
});

test('invalid JSONL produces no raw input or partial report', () => {
  const result = run('{"private":"this must not leak"}');
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /line 1/);
  assert.doesNotMatch(result.stderr, /must not leak/);
});
