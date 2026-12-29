import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from './config';

const controlledEnvironment = [
  'AI_PROVIDER',
  'AUTH_DISABLED',
  'DATABASE_URL',
  'DEEPSEEK_API_KEY',
  'DEPLOYMENT_PROFILE',
  'EMBEDDING_PROFILE',
  'EMBEDDING_PROVIDER',
  'HOBBY_EXISTING_INDEX_ONLY',
  'MASTRA_RAG_WORKFLOW_ENABLED',
  'MASTRA_STORAGE_SCHEMA',
  'NODE_ENV',
  'OPENAI_API_KEY',
  'RAG_INPUT_ADAPTERS_ENABLED',
  'RAG_KNOWLEDGE_MAP_ENABLED',
  'RAG_SEED_KNOWLEDGE_ENABLED',
  'RAG_VECTOR_ENABLED',
  'RAG_VECTOR_MIN_SCORE',
  'RAG_CACHE_MAX_ENTRIES',
  'RAG_CACHE_TTL_MS',
  'SESSION_STORE',
  'STATIC_ROADMAP_BOOTSTRAP_REQUEST_ID',
  'STATIC_ROADMAP_ENABLED',
  'STATIC_ROADMAP_REFRESH_CLAIMS_ENABLED',
] as const;

void test('Hobby ignores cloud credentials and embedding overrides while keeping published roadmaps', () => {
  withTestEnvironment(() => {
    Object.assign(process.env, {
      DEPLOYMENT_PROFILE: 'hobby',
      AI_PROVIDER: 'deepseek',
      OPENAI_API_KEY: 'test-openai',
      DEEPSEEK_API_KEY: 'test-deepseek',
      EMBEDDING_PROVIDER: 'openai',
      EMBEDDING_PROFILE: 'openai:existing',
      RAG_INPUT_ADAPTERS_ENABLED: 'true',
      DATABASE_URL: 'postgres://example.invalid/test',
      RAG_VECTOR_ENABLED: 'true',
      STATIC_ROADMAP_ENABLED: 'true',
      STATIC_ROADMAP_REFRESH_CLAIMS_ENABLED: 'true',
      STATIC_ROADMAP_BOOTSTRAP_REQUEST_ID: 'pending',
    });
    const config = loadConfig();
    assert.equal(config.embeddingProvider, 'local');
    assert.equal(config.embeddingProfile, 'local:hash-v1:1536');
    assert.equal(config.ragInputAdaptersEnabled, false);
    assert.equal(config.ragVectorEnabled, true);
    assert.equal(config.openAiApiKey, undefined);
    assert.equal(config.deepSeekApiKey, undefined);
    assert.equal(config.staticRoadmapEnabled, true);
    assert.equal(config.staticRoadmapRefreshClaimsEnabled, false);
    assert.equal(config.staticRoadmapBootstrapRequestId, undefined);
  });
});

void test('existing-index mode selects PostgreSQL, disallows seed content and fails closed', () => {
  withTestEnvironment(() => {
    Object.assign(process.env, {
      DEPLOYMENT_PROFILE: 'hobby',
      HOBBY_EXISTING_INDEX_ONLY: 'true',
      RAG_SEED_KNOWLEDGE_ENABLED: 'true',
    });
    assert.throws(loadConfig, /DATABASE_URL/);
    process.env.DATABASE_URL = 'postgres://example.invalid/test';
    const config = loadConfig();
    assert.equal(config.sessionStore, 'postgres');
    assert.equal(config.ragVectorEnabled, true);
    assert.equal(config.ragSeedKnowledgeEnabled, false);
    process.env.HOBBY_EXISTING_INDEX_ONLY = 'yes';
    assert.throws(loadConfig, /HOBBY_EXISTING_INDEX_ONLY/);
    process.env.DEPLOYMENT_PROFILE = 'standard';
    process.env.HOBBY_EXISTING_INDEX_ONLY = 'true';
    assert.throws(loadConfig, /HOBBY_EXISTING_INDEX_ONLY/);
  });
});

void test('only a missing profile or explicit standard allows configured model keys', () => {
  withTestEnvironment(() => {
    process.env.OPENAI_API_KEY = 'test-openai';
    delete process.env.DEPLOYMENT_PROFILE;
    assert.equal(loadConfig().openAiApiKey, 'test-openai');
    process.env.DEPLOYMENT_PROFILE = 'standard';
    assert.equal(loadConfig().openAiApiKey, 'test-openai');
    for (const invalid of ['hobyy', '']) {
      process.env.DEPLOYMENT_PROFILE = invalid;
      assert.throws(() => loadConfig(), /DEPLOYMENT_PROFILE/);
    }
  });
});

void test('vector relevance and cache settings preserve zero and reject malformed limits', () => {
  withTestEnvironment(() => {
    delete process.env.RAG_VECTOR_MIN_SCORE;
    delete process.env.RAG_CACHE_MAX_ENTRIES;
    delete process.env.RAG_CACHE_TTL_MS;
    const defaults = loadConfig();
    assert.equal(defaults.ragVectorMinScore, 0);
    assert.equal(defaults.ragCacheMaxEntries, 128);
    assert.equal(defaults.ragCacheTtlMs, 60_000);
    process.env.RAG_VECTOR_MIN_SCORE = '0.375';
    process.env.RAG_CACHE_MAX_ENTRIES = '0';
    process.env.RAG_CACHE_TTL_MS = '0';
    const disabled = loadConfig();
    assert.equal(disabled.ragVectorMinScore, 0.375);
    assert.equal(disabled.ragCacheMaxEntries, 0);
    assert.equal(disabled.ragCacheTtlMs, 0);
    for (const [key, invalid] of [
      ['RAG_VECTOR_MIN_SCORE', ['-0.1', '1.01', 'NaN', '0.4a', '  ']],
      ['RAG_CACHE_MAX_ENTRIES', ['-1', '1.3', '4097', '1foo', '0x10']],
      ['RAG_CACHE_TTL_MS', ['-1', '20s', '0.4', '86400001', 'Infinity']],
    ] as const) {
      for (const value of invalid) {
        process.env[key] = value;
        assert.throws(() => loadConfig(), new RegExp(key));
      }
      delete process.env[key];
    }
  });
});

void test('static roadmap cron bootstrap ID is optional, trimmed, and bounded to a safe charset', () => {
  withTestEnvironment(() => {
    process.env.STATIC_ROADMAP_BOOTSTRAP_REQUEST_ID = '  bootstrap-2026.08.16:release_1  ';
    assert.equal(loadConfig().staticRoadmapBootstrapRequestId, 'bootstrap-2026.08.16:release_1');

    process.env.STATIC_ROADMAP_BOOTSTRAP_REQUEST_ID = '   ';
    assert.equal(loadConfig().staticRoadmapBootstrapRequestId, undefined);

    process.env.STATIC_ROADMAP_BOOTSTRAP_REQUEST_ID = 'bootstrap id with spaces';
    assert.throws(() => loadConfig(), /STATIC_ROADMAP_BOOTSTRAP_REQUEST_ID/);

    process.env.STATIC_ROADMAP_BOOTSTRAP_REQUEST_ID = 'a'.repeat(129);
    assert.throws(() => loadConfig(), /STATIC_ROADMAP_BOOTSTRAP_REQUEST_ID/);
  });
});

function withTestEnvironment(run: () => void): void {
  const previous = new Map(controlledEnvironment.map((name) => [name, process.env[name]] as const));
  Object.assign(process.env, {
    AI_PROVIDER: 'openai',
    AUTH_DISABLED: 'true',
    DEPLOYMENT_PROFILE: 'standard',
    EMBEDDING_PROVIDER: 'local',
    MASTRA_RAG_WORKFLOW_ENABLED: 'false',
    MASTRA_STORAGE_SCHEMA: 'mastra_workflow',
    NODE_ENV: 'test',
    RAG_KNOWLEDGE_MAP_ENABLED: 'false',
    RAG_VECTOR_ENABLED: 'false',
    SESSION_STORE: 'file',
    STATIC_ROADMAP_ENABLED: 'false',
  });
  delete process.env.DATABASE_URL;
  delete process.env.HOBBY_EXISTING_INDEX_ONLY;
  try {
    run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else Reflect.set(process.env, name, value);
    }
  }
}
