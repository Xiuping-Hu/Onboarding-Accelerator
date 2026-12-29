import assert from 'node:assert/strict';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import type { Prisma } from '@/generated/prisma/client';
import { localHashEmbeddingProfile } from './embeddingProfile';
import { LocalHashEmbeddingService } from './embeddingService';
import { ExcerptAnswerProvider } from './infrastructure/ai/excerptAnswerProvider';
import type { PrismaDatabase } from './infrastructure/prisma/prismaTypes';
import { NoopLogService } from './logService';
import { AskService } from './modules/ask/ask.service';
import { RagService, type RetrievalMetric } from './modules/rag/rag.service';
import { PgvectorKnowledgeBase } from './pgvectorKnowledgeBase';
import { chunkDocument } from './ragIngestion/chunker';
import { embedKnowledgeChunks, writeKnowledgeChunks } from './ragIngestion/knowledgeChunkWriter';
import { InMemorySessionRepository } from './sessionRepository';
import { SourceLinkService } from './sourceLinkService';

const pg = new PGlite({ extensions: { vector } });
const profile = 'openai:test';
const question = 'confidential';

before(async () => {
  await pg.exec(`
    create extension vector;
    create table knowledge_sources (
      id text primary key, current_version_id text, enabled boolean not null default true,
      access_scope text not null default 'all_users', updated_at timestamptz not null default now()
    );
    create table knowledge_source_versions (
      id text primary key, source_id text not null, status text not null
    );
    create table knowledge_chunks (
      id text not null, embedding_profile text not null default 'openai:test',
      source_id text, source_version_id text, section_key text, title text not null default 'Private title',
      excerpt text not null, uri text, source_type text not null default 'knowledge_base',
      metadata jsonb not null default '{}', embedding vector not null default '[1,0]',
      updated_at timestamptz not null default now(), primary key (id, embedding_profile)
    );
    create index on knowledge_chunks(source_id, source_version_id);
  `);
});

after(async () => pg.close());

beforeEach(async () => {
  await pg.exec(`
    truncate knowledge_sources, knowledge_chunks, knowledge_source_versions;
    insert into knowledge_sources (id, current_version_id) values ('guide', 'v1');
    insert into knowledge_source_versions values ('v1', 'guide', 'published'), ('v2', 'guide', 'candidate');
    insert into knowledge_chunks (id, source_id, source_version_id, excerpt, metadata)
      values ('v1:rag:access', 'guide', 'v1', 'Private excerpt one',
              '{"accessScope":"all_users","rootSourceId":"guide","sectionKey":"access"}'),
             ('v2:rag:access', 'guide', 'v2', 'Private excerpt two',
              '{"accessScope":"all_users","rootSourceId":"guide","sectionKey":"access"}');
  `);
});

function fixture(
  options: { maxEntries?: number; ttlMs?: number; minScore?: number } = {},
  embeddingProfile = profile,
) {
  const counts = { embeddings: 0, searches: 0, reads: 0 };
  const metrics: RetrievalMetric[] = [];
  const db = {
    async $queryRaw(query: Prisma.Sql) {
      counts.reads++;
      if (query.text.includes('<=>')) counts.searches++;
      return (await pg.query(query.text, query.values)).rows;
    },
  } as unknown as PrismaDatabase;
  const kb = new PgvectorKnowledgeBase(
    db,
    {
      embed: async () => {
        counts.embeddings++;
        return [1, 0];
      },
    },
    5,
    ['all_users'],
    embeddingProfile,
    options,
  );
  const rag = new RagService({ search: async () => [] }, [], kb, false, (metric) => {
    if (metric.tool === 'vector_knowledge') metrics.push(metric);
  });
  const retrieve = async (scopes?: string[]) =>
    (await rag.retrieve(question, { webSearchEnabled: false, allowedAccessScopes: scopes }))
      .sources;
  return { db, kb, rag, counts, metrics, retrieve };
}

function hobbyFixture(t: TestContext, limit = 5) {
  const previous = process.env;
  process.env = { NODE_ENV: 'test', DEPLOYMENT_PROFILE: 'hobby' };
  t.after(() => {
    process.env = previous;
  });
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected network access');
  });
  const { db } = fixture();
  const kb = new PgvectorKnowledgeBase(
    db,
    new LocalHashEmbeddingService(),
    limit,
    ['all_users'],
    localHashEmbeddingProfile,
  );
  const rag = new RagService({ search: async () => [] }, [], kb, false);
  return { db, kb, rag };
}

void test('Hobby reads published text across profiles without comparing foreign vectors', async (t) => {
  const { kb, db } = hobbyFixture(t);
  await pg.exec(`
    update knowledge_chunks set embedding = '[1,0,0]', excerpt = 'Return your library book in the blue box.' where source_version_id = 'v1';
    insert into knowledge_chunks (id, embedding_profile, source_id, source_version_id, excerpt)
      values ('v1:rag:extras','other:cloud','guide','v1','Use the virtual private network.'),
             ('orphan','openai:test',null,null,'Unmanaged library book'),
             ('incomplete','openai:test','guide',null,'Unversioned library book');
  `);
  const first = await kb.retrieveWithStats('library book');
  assert.deepEqual(
    first.sources.map((source) => source.id),
    ['v1:rag:access'],
  );
  assert.equal(first.cacheStatus, 'miss');
  assert.equal((await kb.retrieveWithStats('library book')).cacheStatus, 'hit');
  assert.equal((await kb.retrieve('VPN'))[0]?.id, 'v1:rag:extras');
  assert.deepEqual(await kb.retrieve('how from libra'), []);
  assert.equal(await kb.resolveSource('orphan'), null);
  assert.equal((await kb.resolveSource('guide', ['all_users'], 'access'))?.id, 'v1:rag:access');
  const unexpected = t.mock.fn(async () => {
    throw new Error('Cloud embedding attempted');
  });
  const stale = new PgvectorKnowledgeBase(db, { embed: unexpected }, 5, ['all_users'], profile);
  assert.equal((await stale.retrieve('library book'))[0]?.id, 'v1:rag:access');
  assert.equal(unexpected.mock.callCount(), 0);
});

void test('Hobby prefers local evidence, deduplicates profiles and rechecks cached bindings', async (t) => {
  const { kb } = hobbyFixture(t);
  await pg.exec(`
    insert into knowledge_chunks (id, embedding_profile, source_id, source_version_id, excerpt, metadata)
      select id, 'other:profile', source_id, source_version_id, excerpt, metadata from knowledge_chunks;
  `);
  assert.equal((await kb.retrieve('excerpt')).length, 1);
  assert.equal((await kb.resolveSource('guide', ['all_users'], 'access'))?.id, 'v1:rag:access');
  await pg.exec(`
    insert into knowledge_chunks (id,embedding_profile,source_id,source_version_id,excerpt,metadata,embedding)
      values ('v1:rag:access','local:hash-v1:1536','guide','v1','Local excerpt replaces the original.',
              '{"accessScope":"all_users","sectionKey":"access"}',array_fill(1::real,array[1536])::vector),
             ('v1:rag:other','openai:test','guide','v1','Cloud excerpt in another section.', '{"sectionKey":"other"}', '[1,0]');
  `);
  assert.deepEqual(
    (await kb.retrieve('excerpt')).map((source) => source.excerpt),
    ['Local excerpt replaces the original.'],
  );
  assert.equal(
    (await kb.resolveSource('guide', ['all_users'], 'access'))?.excerpt,
    'Local excerpt replaces the original.',
  );
  await pg.exec(
    'update knowledge_chunks set metadata = \'{"accessScope":"staff"}\' where embedding_profile = \'local:hash-v1:1536\'',
  );
  assert.equal(await kb.resolveSource('v1:rag:access'), null);
  assert.deepEqual(
    (await kb.retrieve('excerpt')).map((source) => source.id),
    ['v1:rag:other'],
  );
  await pg.exec(
    "update knowledge_chunks set metadata = '{\"sectionKey\":\"other\"}' where id = 'v1:rag:access' and embedding_profile = 'local:hash-v1:1536'",
  );
  assert.equal(await kb.resolveSource('guide', ['all_users'], 'other'), null);
});

void test('Hobby drops a cached fallback when a different local chunk starts matching', async (t) => {
  const { kb } = hobbyFixture(t);
  await pg.exec(`
    insert into knowledge_chunks (id,embedding_profile,source_id,source_version_id,excerpt,embedding)
      values ('v1:rag:other','local:hash-v1:1536','guide','v1','Other topic.',array_fill(1::real,array[1536])::vector);
  `);
  assert.equal((await kb.retrieve('excerpt'))[0]?.id, 'v1:rag:access');
  assert.equal((await kb.retrieveWithStats('excerpt')).cacheStatus, 'hit');
  await pg.exec(`
    insert into knowledge_chunks (id,embedding_profile,source_id,source_version_id,excerpt,embedding)
      values ('v1:rag:new','local:hash-v1:1536','guide','v1','New local excerpt.',array_fill(1::real,array[1536])::vector);
  `);
  assert.deepEqual(
    (await kb.retrieve('excerpt')).map((source) => source.id),
    ['v1:rag:new'],
  );
});

void test('Hobby hides ambiguous permissions across duplicate nonlocal profiles', async (t) => {
  const { kb } = hobbyFixture(t);
  assert.equal((await kb.retrieve('one'))[0]?.id, 'v1:rag:access');
  await pg.exec(`
    insert into knowledge_chunks (id, embedding_profile, source_id, source_version_id, excerpt, metadata)
      select id, 'other:profile', source_id, source_version_id, excerpt, '{"accessScope":"staff"}'
        from knowledge_chunks where source_version_id = 'v1';
  `);
  assert.deepEqual(await kb.retrieve('one'), []);
  assert.equal(await kb.resolveSource('v1:rag:access'), null);
});

void test('Hobby checks current publication, source ownership and both ACLs on every fallback read', async (t) => {
  const { kb } = hobbyFixture(t);
  const exact = 'v1:rag:access';
  const checkHidden = async () => {
    assert.deepEqual(await kb.retrieve('one'), []);
    assert.equal(await kb.resolveSource(exact), null);
  };
  assert.equal((await kb.retrieve('one'))[0]?.id, exact);
  await pg.exec(
    'update knowledge_chunks set metadata = \'{"accessScope":"staff"}\' where id = \'v1:rag:access\'',
  );
  await checkHidden();
  assert.deepEqual(await kb.retrieve('one', ['staff']), []);
  assert.equal((await kb.retrieve('one', ['staff', 'all_users']))[0]?.id, exact);
  await pg.exec(
    "update knowledge_chunks set metadata = '{}'; update knowledge_sources set access_scope = 'staff'",
  );
  await checkHidden();
  assert.equal((await kb.retrieve('one', ['staff']))[0]?.id, exact);
  await pg.exec("update knowledge_sources set access_scope = 'all_users', enabled = false");
  await checkHidden();
  await pg.exec(
    "update knowledge_sources set enabled = true; update knowledge_source_versions set source_id = 'other' where id = 'v1'",
  );
  await checkHidden();
  await pg.exec("update knowledge_source_versions set source_id = 'guide' where id = 'v1'");
  assert.equal((await kb.retrieve('one'))[0]?.id, exact);
  await pg.exec("update knowledge_sources set current_version_id = 'v2'");
  await checkHidden();
  assert.deepEqual(await kb.retrieve('two'), []);
  assert.equal(await kb.resolveSource('v2:rag:access'), null);
  await pg.exec("update knowledge_source_versions set status = 'published' where id = 'v2'");
  assert.equal((await kb.retrieve('two'))[0]?.id, 'v2:rag:access');
  await pg.exec("update knowledge_source_versions set status = 'rejected' where id = 'v2'");
  assert.deepEqual(await kb.retrieve('two'), []);
  assert.equal(await kb.resolveSource('v2:rag:access'), null);
});

void test('Hobby can cite an existing source and hides the saved answer after revocation', async (t) => {
  const { rag } = hobbyFixture(t);
  const grant = async () => ['all_users'];
  const links = new SourceLinkService(rag, grant);
  const ask = new AskService(rag, new ExcerptAnswerProvider(), new NoopLogService(), grant, links);
  const reply = await ask.ask({ question: 'Private excerpt one' }, 'reader');
  assert.match(reply.answer, /Private excerpt one/);
  assert.deepEqual(reply.citationSegments?.[0]?.sourceIds, ['v1:rag:access']);
  const session = await new InMemorySessionRepository().create({}, 'reader');
  session.chatHistory.push({
    id: 'answer',
    role: 'assistant',
    createdAt: session.createdAt,
    content: reply.answer,
    sources: reply.sources,
    citationSegments: reply.citationSegments,
  });
  const history = async () => (await links.hydrateSession(session, 'reader')).chatHistory[0]!;
  assert.equal((await history()).content, reply.answer);
  await pg.exec('update knowledge_sources set enabled = false');
  const revoked = await history();
  assert.equal(revoked.sourceLinkStatus, 'unavailable');
  assert.doesNotMatch(JSON.stringify(revoked), /Private excerpt one/);
});

void test('Hobby bounds fallback terms and passages even with a large configured limit', async (t) => {
  const { kb } = hobbyFixture(t, 1000);
  await pg.exec(`
    insert into knowledge_chunks (id,source_id,source_version_id,excerpt)
      select 'more-' || n, 'guide','v1','handbook' from generate_series(1, 150) n;
  `);
  assert.equal((await kb.retrieve('handbook')).length, 5);
  const tokens = Array.from({ length: 32 }, (_, i) => 'word' + i);
  assert.deepEqual(await kb.retrieve([...tokens, 'handbook'].join(' ')), []);
  await pg.exec(
    "update knowledge_chunks set title = 'X', excerpt = repeat(' ', 4090) || 'shipping' where id = 'v1:rag:access'",
  );
  assert.deepEqual(await kb.retrieve('ship'), []);
  assert.deepEqual(await kb.retrieve('shipping'), []);
});

void test('Hobby existing-index mode excludes the sample and unversioned local snapshots from every read', async (t) => {
  const { db, kb: demo } = hobbyFixture(t);
  await pg.exec(`
    insert into knowledge_sources (id, current_version_id) values ('hobby-handbook','sample'),('pending',null);
    insert into knowledge_source_versions values ('sample','hobby-handbook','published');
    insert into knowledge_chunks (id, embedding_profile, source_id, source_version_id, excerpt, embedding)
      values ('sample:rag:local','local:hash-v1:1536','hobby-handbook','sample','Library sample',array_fill(1::real,array[1536])::vector),
             ('sample:rag:cloud','openai:test','hobby-handbook','sample','Library cloudcopy','[1,0]'),
             ('standalone','local:hash-v1:1536',null,null,'Library snapshot',array_fill(1::real,array[1536])::vector),
             ('pending:rag:legacy','local:hash-v1:1536','pending',null,'Library legacy',array_fill(1::real,array[1536])::vector);
  `);
  assert.equal((await demo.retrieve('library')).length, 3);
  assert.equal((await demo.retrieve('cloudcopy'))[0]?.id, 'sample:rag:cloud');
  process.env.HOBBY_EXISTING_INDEX_ONLY = 'true';
  const kb = new PgvectorKnowledgeBase(db, new LocalHashEmbeddingService());
  assert.deepEqual(await kb.retrieve('library'), []);
  assert.deepEqual(await kb.retrieve('cloudcopy'), []);
  for (const id of [
    'hobby-handbook',
    'sample:rag:local',
    'sample:rag:cloud',
    'standalone',
    'pending',
    'pending:rag:legacy',
  ]) {
    assert.equal(await kb.resolveSource(id), null);
  }
  assert.equal((await kb.retrieve('one'))[0]?.id, 'v1:rag:access');
  assert.equal((await kb.retrieveWithStats('one')).cacheStatus, 'hit');
  assert.equal((await kb.resolveSource('guide', ['all_users'], 'access'))?.id, 'v1:rag:access');
  await pg.exec("update knowledge_sources set enabled = false where id = 'guide'");
  assert.deepEqual(await kb.retrieve('one'), []);
  assert.equal(await kb.resolveSource('guide', ['all_users'], 'access'), null);
});

void test('Hobby existing-index mode rechecks current publication and permissions on local hits', async (t) => {
  const { db } = hobbyFixture(t);
  process.env.HOBBY_EXISTING_INDEX_ONLY = 'true';
  const kb = new PgvectorKnowledgeBase(db, new LocalHashEmbeddingService());
  await pg.exec(`
    update knowledge_chunks set embedding_profile = 'local:hash-v1:1536', embedding = array_fill(1::real,array[1536])::vector;
  `);
  assert.equal((await kb.retrieve('one'))[0]?.id, 'v1:rag:access');
  assert.equal((await kb.retrieveWithStats('one')).cacheStatus, 'hit');
  await pg.exec(
    'update knowledge_chunks set metadata = \'{"accessScope":"staff"}\' where source_version_id = \'v1\'',
  );
  assert.deepEqual(await kb.retrieve('one'), []);
  assert.equal(await kb.resolveSource('v1:rag:access'), null);
  await pg.exec("update knowledge_sources set current_version_id = 'v2'");
  assert.deepEqual(await kb.retrieve('two'), []);
  assert.equal(await kb.resolveSource('v2:rag:access'), null);
});

void test('existing-index resources list each authorized document once and recheck links on every read', async (t) => {
  const { db, kb: demo } = hobbyFixture(t);
  const scopes = ['all_users'];
  assert.deepEqual(await demo.listAuthorizedResources(scopes), []);
  process.env.HOBBY_EXISTING_INDEX_ONLY = 'true';
  const kb = new PgvectorKnowledgeBase(db, new LocalHashEmbeddingService());
  await pg.exec(`
    update knowledge_chunks
      set title = 'Handbook', excerpt = 'Getting started', uri = 'https://internal.invalid/guide',
          metadata = metadata || '{"sourceId":"child","documentKey":"handbook","chunkIndex":0,"owner":"private-owner","sourceUri":"kb://internal"}'::jsonb;
    insert into knowledge_sources (id,current_version_id) values ('hobby-handbook','sample'), ('other','ov');
    insert into knowledge_source_versions values ('sample','hobby-handbook','published'), ('ov','other','published');
    insert into knowledge_chunks (id,source_id,source_version_id,title,excerpt,metadata)
      values ('v1:rag:000','guide','v1','Handbook','Later section','{"documentKey":"handbook","chunkIndex":1}'),
             ('v1:rag:policy','guide','v1','Policy','Policy text','{"sourceId":"child","documentKey":"policy"}'),
             ('v1:rag:restricted','guide','v1','Restricted','Not public','{"accessScope":"staff"}'),
             ('sample:rag:demo','hobby-handbook','sample','Example','Sample text','{}'),
             ('ov:rag:other','other','ov','Other document','Other text','{"documentKey":"handbook"}');
    insert into knowledge_chunks (id,embedding_profile,source_id,source_version_id,title,excerpt,metadata)
      select id,'local:hash-v1:1536',source_id,source_version_id,title,'Local policy',metadata
        from knowledge_chunks where id = 'v1:rag:policy';
    insert into knowledge_chunks (id,embedding_profile,excerpt) values ('orphan','local:hash-v1:1536','Legacy');
  `);
  assert.deepEqual(await kb.listAuthorizedResources([]), []);
  assert.deepEqual(await kb.listAuthorizedResources(['staff']), []);
  const resources = await kb.listAuthorizedResources(scopes);
  assert.deepEqual(resources.map((r) => r.id).sort(), [
    'ov:rag:other',
    'v1:rag:access',
    'v1:rag:policy',
  ]);
  assert.deepEqual(
    resources.find((r) => r.id === 'v1:rag:access'),
    {
      id: 'v1:rag:access',
      title: 'Handbook',
      excerpt: 'Getting started',
      href: '/api/sources/v1%3Arag%3Aaccess?version=v1',
      sourceType: 'knowledge_base',
    },
  );
  assert.equal(resources.find((r) => r.id === 'v1:rag:policy')?.excerpt, 'Local policy');
  assert.doesNotMatch(
    JSON.stringify(resources),
    /private-owner|internal|metadata|sourceUri|documentKey/,
  );
  assert.equal((await kb.listAuthorizedResources([...scopes, 'staff'])).length, 4);
  const links = new SourceLinkService(
    new RagService({ search: async () => [] }, [], kb, false),
    async () => scopes,
  );
  const open = () => links.resolveSource('v1:rag:access', 'reader', { sourceVersionId: 'v1' });
  assert.equal((await open())?.id, 'v1:rag:access');
  await pg.exec("update knowledge_sources set access_scope = 'staff' where id = 'guide'");
  assert.deepEqual(
    (await kb.listAuthorizedResources(scopes)).map((r) => r.id),
    ['ov:rag:other'],
  );
  assert.equal(await open(), null);
  await pg.exec(
    "update knowledge_sources set access_scope = 'all_users', current_version_id = 'v2' where id = 'guide'; update knowledge_sources set enabled = false where id = 'other'",
  );
  assert.deepEqual(await kb.listAuthorizedResources(scopes), []);
  assert.equal(await open(), null);
});

void test('existing-index resources cap the page and never send internal document locations', async (t) => {
  const { db } = hobbyFixture(t);
  process.env.HOBBY_EXISTING_INDEX_ONLY = 'true';
  const kb = new PgvectorKnowledgeBase(db, new LocalHashEmbeddingService());
  await pg.exec(`
    insert into knowledge_chunks (id,source_id,source_version_id,title,excerpt,metadata)
      select 'v1:rag:' || n,'guide','v1','Manual ' || n,'Read https://internal.invalid/' || n,
        jsonb_build_object('sourceId','file-' || n,'sourceUri','kb://private') from generate_series(1, 14) n;
  `);
  const resources = await kb.listAuthorizedResources(['all_users']);
  assert.equal(resources.length, 8);
  assert.equal(new Set(resources.map((r) => r.id)).size, 8);
  assert.doesNotMatch(JSON.stringify(resources), /internal.invalid|kb:\/\/private/);
});

void test('standard local retrieval remains isolated from published foreign profiles', async () => {
  const { kb } = fixture({}, localHashEmbeddingProfile);
  assert.deepEqual(await kb.retrieve('excerpt'), []);
  assert.equal(await kb.resolveSource('v1:rag:access'), null);
});

void test('a root section link resolves the unique SQL or metadata key on cold and remembered routes', async () => {
  const { rag, retrieve } = fixture();
  const options = { webSearchEnabled: false, allowedAccessScopes: ['all_users'] };
  await pg.exec(`
    insert into knowledge_chunks (id, source_id, source_version_id, section_key, excerpt, metadata)
      values ('v1:rag:second', 'guide', 'v1', 'Next steps', 'Second passage',
              '{"rootSourceId":"guide","sectionKey":"steps-2"}');
  `);
  for (const key of ['Next steps', 'steps-2']) {
    const source = await rag.resolveSource('guide', options, key);
    assert.equal(source?.id, 'v1:rag:second');
    assert.equal(source.metadata?.sectionKey, key);
    assert.equal(source.metadata?.sourceVersionId, 'v1');
    await retrieve();
  }
  assert.equal(await rag.resolveSource('guide', options, 'missing'), null);
  assert.equal(await rag.resolveSource('guide', options, ' '), null);
  assert.equal(await rag.resolveSource('v1:rag:second', options, 'access'), null);
});

void test('SQL-only bindings and unversioned snapshot aliases preserve their actual root and section', async () => {
  const { kb } = fixture();
  await pg.exec(`
    insert into knowledge_chunks (id, source_id, source_version_id, section_key, excerpt, metadata)
      values ('sql-only', 'guide', 'v1', 'Chapter 2', 'Second chapter', '{}'),
             ('old-a', null, null, null, 'First', '{"rootSourceId":"old","sectionKey":"first"}'),
             ('old-b', null, null, 'Second', 'Second', '{"rootSourceId":"old","sectionKey":"second"}');
  `);
  const scopes = ['all_users'];
  const chapter = await kb.resolveSource('guide', scopes, 'Chapter 2');
  assert.equal(chapter?.id, 'sql-only');
  assert.deepEqual(chapter.metadata, {
    rootSourceId: 'guide',
    sourceVersionId: 'v1',
    sectionKey: 'Chapter 2',
  });
  assert.equal((await kb.resolveSource('old', scopes, 'first'))?.id, 'old-a');
  assert.equal((await kb.resolveSource('old', scopes, 'Second'))?.id, 'old-b');
  await pg.exec(`update knowledge_chunks set section_key = 'first' where id = 'old-b'`);
  assert.equal(await kb.resolveSource('old', scopes, 'first'), null);
  assert.equal((await kb.resolveSource('old-a', scopes, 'first'))?.excerpt, 'First');
});

void test('shared root section keys across either column fail closed without losing exact chunk links', async () => {
  const { kb } = fixture();
  await pg.exec(`
    update knowledge_chunks set section_key = 'Access', updated_at = now() - interval '1 day'
      where source_version_id = 'v1';
    insert into knowledge_chunks (id, source_id, source_version_id, section_key, excerpt, metadata)
      values ('v1:rag:next', 'guide', 'v1', 'Access', 'Next', '{"sectionKey":"access"}');
  `);
  const scopes = ['all_users'];
  for (const key of ['Access', 'access']) {
    assert.equal(await kb.resolveSource('guide', scopes, key), null);
    const direct = await kb.resolveSource('v1:rag:next', scopes, key);
    assert.equal(direct?.excerpt, 'Next');
    assert.equal(direct.metadata?.sectionKey, key);
  }
  assert.equal((await kb.resolveSource('guide', scopes))?.id, 'v1:rag:next');
  await pg.exec(`update knowledge_chunks set section_key = 'access', metadata = '{}'
                 where id = 'v1:rag:next'`);
  assert.equal(await kb.resolveSource('guide', scopes, 'access'), null);
});

void test('section uniqueness only counts visible chunks in the active version and profile', async () => {
  const { kb } = fixture();
  await pg.exec(`
    update knowledge_chunks set section_key = 'access';
    insert into knowledge_chunks (id, source_id, source_version_id, section_key, excerpt, metadata, embedding_profile)
      values ('v1:rag:staff', 'guide', 'v1', 'access', 'Restricted', '{"accessScope":"staff"}', 'openai:test'),
             ('v1:rag:other', 'guide', 'v1', 'access', 'Other model', '{}', 'other');
  `);
  const scopes = ['all_users'];
  assert.equal((await kb.resolveSource('guide', scopes, 'access'))?.id, 'v1:rag:access');
  assert.equal(await kb.resolveSource('guide', [...scopes, 'staff'], 'access'), null);
  assert.equal(await kb.resolveSource('v1:rag:staff', scopes, 'access'), null);
  assert.equal(await kb.resolveSource('guide', ['staff'], 'access'), null);
  assert.equal(await kb.resolveSource('guide', [], 'access'), null);
  await pg.exec(`update knowledge_sources set current_version_id = 'v2'`);
  assert.equal(await kb.resolveSource('v1:rag:access', scopes, 'access'), null);
  assert.equal((await kb.resolveSource('guide', scopes, 'access'))?.id, 'v2:rag:access');
  await pg.exec(`update knowledge_sources set enabled = false`);
  assert.equal(await kb.resolveSource('guide', scopes, 'access'), null);
});

void test('a real locally embedded ingestion resolves the same authorized section across paraphrases', async () => {
  const embeddings = new LocalHashEmbeddingService(2);
  const { db } = fixture();
  const writer = {
    async $executeRaw(query: Prisma.Sql) {
      return (await pg.query(query.text, query.values)).affectedRows;
    },
  } as unknown as PrismaDatabase;
  const chunks = chunkDocument({
    source: {
      id: 'guide',
      kind: 'document',
      uri: 'kb://guide',
      owner: 'Staff',
      accessScope: 'all_users',
    },
    title: 'Remote work',
    text: '# Network access\n\nConnect using the approved virtual private network.',
    updatedAt: '2026-12-18T08:00:00Z',
  });
  await writeKnowledgeChunks(
    writer,
    'local:demo',
    'guide',
    await embedKnowledgeChunks(embeddings, chunks),
    'v1',
  );
  const kb = new PgvectorKnowledgeBase(db, embeddings, 5, ['all_users'], 'local:demo');
  const rag = new RagService({ search: async () => [] }, [], kb, false);
  const options = { webSearchEnabled: false, allowedAccessScopes: ['all_users'] };
  const first = await rag.retrieve('VPN', options);
  const repeated = await rag.retrieve('virtual private network', options);
  const id = `v1:${chunks[0]!.id}`;
  assert.deepEqual(
    first.sources.map((source) => source.id),
    [id],
  );
  assert.deepEqual(
    repeated.sources.map((source) => source.id),
    [id],
  );
  assert.ok(repeated.agent?.steps.some((step) => step.cacheHit));
  assert.equal((await rag.resolveSource(id, options))?.metadata?.section, 'Network access');
  await pg.exec('update knowledge_sources set enabled = false');
  assert.deepEqual((await rag.retrieve('VPN', options)).sources, []);
  assert.equal(await rag.resolveSource(id, options), null);
});

void test('a failed refresh does not return cached data and a later request can retry', async (t) => {
  const { db, kb } = fixture();
  await kb.retrieve(question);
  const unavailable = t.mock.method(db, '$queryRaw', async () => {
    throw new Error('Temporary database outage');
  });
  const result = await Promise.allSettled([kb.retrieve(question), kb.retrieve(question)]);
  assert.deepEqual(
    result.map((item) => item.status),
    ['rejected', 'rejected'],
  );
  unavailable.mock.restore();
  const next = await kb.retrieveWithStats(question);
  assert.equal(next.cacheStatus, 'miss');
  assert.equal(next.sources[0]?.id, 'v1:rag:access');
});

void test('cached IDs skip embedding and similarity search but reauthorize and reload the evidence', async () => {
  const { counts, metrics, retrieve } = fixture();
  const first = await retrieve();
  assert.equal(first[0]?.id, 'v1:rag:access');
  first[0]!.excerpt = 'Caller mutation';
  const second = await retrieve();
  assert.deepEqual(counts, { embeddings: 1, searches: 1, reads: 2 });
  assert.equal(second[0]?.excerpt, 'Private excerpt one');
  assert.equal(second[0]?.metadata?.sourceVersionId, 'v1');
  assert.deepEqual(
    metrics.map((metric) => metric.cacheStatus),
    ['miss', 'hit'],
  );
  assert.deepEqual(
    metrics.map((metric) => metric.cacheHit),
    [false, true],
  );
  for (const metric of metrics) {
    assert.equal(metric.sourceCount, 1);
    assert.deepEqual(metric.similarityScores, [0.99]);
    assert.ok(metric.durationMs >= 0);
    assert.doesNotMatch(JSON.stringify(metric), /confidential|private|all_users|access|guide/i);
  }
});

void test('publication, source timestamp, row updates, addition and deletion invalidate results', async () => {
  const { counts, retrieve } = fixture();
  await retrieve();
  await pg.exec("update knowledge_sources set current_version_id = 'v2'");
  assert.equal((await retrieve())[0]?.excerpt, 'Private excerpt two');
  await pg.exec("update knowledge_sources set updated_at = updated_at + interval '1 second'");
  await retrieve();
  await pg.exec(
    "update knowledge_chunks set excerpt = 'Changed', embedding = '[0.8,0.6]' where source_version_id = 'v2'",
  );
  assert.equal((await retrieve())[0]?.excerpt, 'Changed');
  await pg.exec(`
    insert into knowledge_sources (id, current_version_id) values ('other', 'v3');
    insert into knowledge_chunks (id, source_id, source_version_id, excerpt)
      values ('v3:rag:new', 'other', 'v3', 'New content');
  `);
  assert.equal((await retrieve())[0]?.id, 'v3:rag:new');
  await pg.exec("delete from knowledge_chunks where source_id = 'other'");
  assert.equal((await retrieve())[0]?.id, 'v2:rag:access');
  assert.equal(counts.searches, 6);
});

void test('both live source and chunk scopes are required for search, cache replay and links', async () => {
  const { kb, counts, retrieve } = fixture();
  await retrieve();
  assert.deepEqual(await retrieve([]), []);
  assert.equal(await kb.resolveSource('guide', []), null);
  assert.equal(counts.reads, 1);
  await pg.exec("update knowledge_sources set access_scope = 'engineering'");
  assert.deepEqual(await retrieve(), []);
  assert.deepEqual(await retrieve(['engineering']), []);
  assert.equal(await kb.resolveSource('v1:rag:access'), null);
  assert.equal(await kb.resolveSource('guide', ['engineering']), null);
  const scopes = ['engineering', 'all_users'];
  assert.equal((await retrieve(scopes))[0]?.id, 'v1:rag:access');
  assert.equal((await kb.resolveSource('guide', scopes))?.metadata?.sourceVersionId, 'v1');
  await pg.exec('update knowledge_sources set enabled = false');
  assert.deepEqual(await retrieve(scopes), []);
  assert.equal(await kb.resolveSource('guide', scopes), null);
});

void test('cache keys distinguish permission sets and queries, and ignore scope order and repeats', async () => {
  const { kb, counts } = fixture();
  await kb.retrieve(question, ['all_users', 'private,legal']);
  await kb.retrieve(question, ['private,legal', 'all_users', 'private,legal']);
  assert.equal(counts.searches, 1);
  await kb.retrieve(question, ['all_users', 'private', 'legal']);
  await kb.retrieve('other question', ['all_users', 'private', 'legal']);
  assert.equal(counts.searches, 3);
});

void test('an unversioned index bypasses reuse even when mixed with published sources', async () => {
  const { counts, metrics, retrieve } = fixture();
  await retrieve();
  await pg.exec(
    "insert into knowledge_chunks (id, excerpt) values ('legacy', 'Unpublished excerpt')",
  );
  assert.equal((await retrieve()).length, 2);
  await retrieve();
  assert.equal(counts.searches, 3);
  assert.deepEqual(
    metrics.map((metric) => metric.cacheStatus),
    ['miss', 'bypass', 'bypass'],
  );
});

void test('unpublished candidates do not suppress reuse, and publication changes the ranking', async () => {
  const { kb, counts } = fixture();
  await kb.retrieve(question);
  await pg.exec(`
    insert into knowledge_sources (id) values ('pending');
    insert into knowledge_chunks (id, embedding_profile, source_id, source_version_id, excerpt)
      values ('draft', 'local:other', 'pending', 'draft-v1', 'Different profile'),
             ('approved', 'openai:test', 'pending', 'draft-v2', 'Candidate only');
  `);
  const pending = await kb.retrieveWithStats(question);
  assert.equal(pending.cacheStatus, 'hit');
  assert.deepEqual(
    pending.sources.map((source) => source.id),
    ['v1:rag:access'],
  );
  assert.equal(await kb.resolveSource('approved'), null);
  await pg.exec(
    "update knowledge_sources set current_version_id = 'draft-v2' where id = 'pending'",
  );
  const published = await kb.retrieveWithStats(question);
  assert.equal(published.cacheStatus, 'miss');
  assert.deepEqual(
    published.sources.map((source) => source.id),
    ['approved', 'v1:rag:access'],
  );
  assert.equal(counts.searches, 2);
});

void test('only visible legacy rows force a bypass, even if they score below every result', async () => {
  const { kb } = fixture();
  await kb.retrieve(question);
  await pg.exec(`
    insert into knowledge_sources (id) values ('pending');
    insert into knowledge_chunks (id, embedding_profile, source_id, excerpt, metadata, embedding)
      values ('other', 'local:other', 'pending', 'Different profile', '{}', '[1,0]'),
             ('restricted', 'openai:test', 'pending', 'Restricted', '{"accessScope":"staff"}', '[0,1]');
  `);
  assert.equal((await kb.retrieveWithStats(question)).cacheStatus, 'hit');
  const staff = await kb.retrieveWithStats(question, ['all_users', 'staff']);
  assert.deepEqual(
    staff.sources.map((source) => source.id),
    ['v1:rag:access'],
  );
  assert.equal(staff.cacheStatus, 'bypass');
  await pg.exec(`
    update knowledge_chunks set source_id = null, metadata = '{"rootSourceId":"pending"}'
     where id = 'restricted'
  `);
  assert.equal((await kb.retrieveWithStats(question)).cacheStatus, 'bypass');
  await pg.exec("update knowledge_sources set enabled = false where id = 'pending'");
  assert.equal((await kb.retrieveWithStats(question)).cacheStatus, 'miss');
  assert.equal((await kb.retrieveWithStats(question)).cacheStatus, 'hit');
});

void test('unversioned snapshots cannot shadow the live policy or version of a registered source', async () => {
  const { kb, retrieve } = fixture();
  await pg.exec(`
    insert into knowledge_chunks (id, excerpt, metadata)
      values ('snapshot', 'Retired content', '{"rootSourceId":"guide","accessScope":"all_users"}')
  `);
  assert.deepEqual(
    (await retrieve()).map((source) => source.id),
    ['v1:rag:access'],
  );
  assert.equal(await kb.resolveSource('snapshot'), null);
  await pg.exec('update knowledge_sources set enabled = false');
  assert.deepEqual(await retrieve(), []);
  assert.equal(await kb.resolveSource('guide'), null);
});

void test('a retired root cannot expose a child that is now independently managed', async () => {
  const { kb } = fixture();
  await pg.exec(`
    insert into knowledge_chunks (id, excerpt, metadata)
      values ('legacy-child', 'Outdated child', '{"rootSourceId":"retired","sourceId":"team"}');
  `);
  assert.equal((await kb.resolveSource('legacy-child'))?.excerpt, 'Outdated child');
  await pg.exec(`
    insert into knowledge_sources (id, current_version_id, access_scope)
      values ('team', 'team-v1', 'staff');
    insert into knowledge_chunks (id, source_id, source_version_id, excerpt)
      values ('team-v1:rag:team', 'team', 'team-v1', 'Current child');
  `);
  assert.equal(await kb.resolveSource('legacy-child'), null);
  assert.equal(await kb.resolveSource('retired', ['all_users', 'staff']), null);
  assert.deepEqual(
    (await kb.retrieve(question)).map((row) => row.id),
    ['v1:rag:access'],
  );
  assert.equal((await kb.retrieveWithStats(question)).cacheStatus, 'hit');
  assert.deepEqual(
    (await kb.retrieve(question, ['staff'])).map((row) => row.id),
    ['team-v1:rag:team'],
  );
  await pg.exec("insert into knowledge_sources (id) values ('retired')");
  assert.equal(await kb.resolveSource('legacy-child', ['all_users', 'staff']), null);
});

void test('unavailable revision metadata falls back to an authorized search, never cached evidence', async () => {
  const { kb } = fixture();
  await kb.retrieve(question);
  // A database view can expose the ordinary columns without the table's MVCC metadata.
  await pg.exec(`
    alter table knowledge_chunks rename to original_chunks;
    create view knowledge_chunks as select * from original_chunks;
  `);
  try {
    await pg.exec("update knowledge_sources set current_version_id = 'v2'");
    const result = await kb.retrieveWithStats(question);
    assert.equal(result.cacheStatus, 'bypass');
    assert.equal(result.sources[0]?.id, 'v2:rag:access');
    await pg.exec("update knowledge_sources set access_scope = 'staff'");
    assert.deepEqual(await kb.retrieve(question), []);
  } finally {
    await pg.exec(
      'drop view knowledge_chunks; alter table original_chunks rename to knowledge_chunks',
    );
  }
});

void test('same-key bursts coalesce expensive retrieval without sharing mutable source records', async () => {
  const { counts, metrics, retrieve } = fixture();
  const results = await Promise.all(Array.from({ length: 64 }, () => retrieve()));
  assert.equal(counts.embeddings, 1);
  assert.equal(counts.searches, 1);
  assert.equal(metrics.filter((metric) => metric.cacheStatus === 'coalesced').length, 63);
  assert.ok(results.every((result) => result[0]?.id === 'v1:rag:access'));
  results[0]![0]!.excerpt = 'Caller mutation';
  assert.equal(results[1]![0]?.excerpt, 'Private excerpt one');
});

void test('concurrent readers refresh a superseded entry with a single vector search', async () => {
  const { counts, retrieve } = fixture();
  await retrieve();
  await pg.exec("update knowledge_sources set current_version_id = 'v2'");
  const results = await Promise.all(Array.from({ length: 32 }, () => retrieve()));
  assert.ok(results.every((result) => result[0]?.id === 'v2:rag:access'));
  assert.equal(counts.embeddings, 2);
  assert.equal(counts.searches, 2);
});

void test('a superseded physical link cannot be reinterpreted as an alias of another chunk', async () => {
  const { kb } = fixture();
  assert.equal((await kb.resolveSource('v1:rag:access'))?.id, 'v1:rag:access');
  await pg.exec(`
    update knowledge_sources set current_version_id = 'v2';
    update knowledge_chunks set metadata = '{"rootSourceId":"v1:rag:access"}'
      where source_version_id = 'v2';
  `);
  assert.equal(await kb.resolveSource('v1:rag:access'), null);
  assert.equal((await kb.resolveSource('guide'))?.id, 'v2:rag:access');
});

void test('a different embedding profile cannot provide or suppress cached candidates', async () => {
  const { kb, counts } = fixture();
  await kb.retrieve(question);
  await pg.exec(`
    insert into knowledge_chunks (id, embedding_profile, excerpt)
      values ('v1:rag:access', 'local:other', 'Other profile');
  `);
  assert.equal((await kb.retrieve(question))[0]?.excerpt, 'Private excerpt one');
  assert.equal((await kb.resolveSource('v1:rag:access'))?.excerpt, 'Private excerpt one');
  assert.equal(counts.searches, 1);
});

void test('concurrent audiences and identical IDs under two profiles remain isolated', async () => {
  const primary = fixture();
  const alternate = fixture({}, 'openai:alternate');
  await pg.exec(`
    insert into knowledge_sources (id, current_version_id, access_scope)
      values ('team', 'team-v1', 'staff');
    insert into knowledge_chunks (id, embedding_profile, source_id, source_version_id, excerpt)
      values ('team-v1:rag:team', 'openai:test', 'team', 'team-v1', 'Staff only'),
             ('v1:rag:access', 'openai:alternate', 'guide', 'v1', 'Alternate profile');
  `);
  for (const status of ['miss', 'hit']) {
    const [publicResult, staffResult] = await Promise.all([
      primary.kb.retrieveWithStats(question),
      primary.kb.retrieveWithStats(question, ['staff']),
    ]);
    assert.equal(publicResult.cacheStatus, status);
    assert.equal(staffResult.cacheStatus, status);
    assert.deepEqual(
      publicResult.sources.map((row) => row.excerpt),
      ['Private excerpt one'],
    );
    assert.deepEqual(
      staffResult.sources.map((row) => row.excerpt),
      ['Staff only'],
    );
    const [other, restricted] = await Promise.all([
      alternate.kb.retrieveWithStats(question),
      alternate.kb.resolveSource('team-v1:rag:team', ['staff']),
    ]);
    assert.equal(other.cacheStatus, status);
    assert.deepEqual(
      other.sources.map((row) => row.excerpt),
      ['Alternate profile'],
    );
    assert.equal(restricted, null);
  }
  assert.equal(primary.counts.searches, 2);
  assert.equal(alternate.counts.searches, 1);
});

void test('local lexical scoring excludes filler, partial words and invalid cosine distances', async () => {
  await pg.exec(`
    update knowledge_chunks
       set embedding_profile = 'local:test', embedding = '[0,1]',
           excerpt = 'How to request repository access from HR';
    insert into knowledge_chunks (id, embedding_profile, source_id, source_version_id, excerpt, embedding)
      values ('zero', 'local:test', 'guide', 'v1', 'HR access', '[0,0]');
  `);
  const { kb } = fixture({}, 'local:test');
  assert.deepEqual(await kb.retrieve('How from repo'), []);
  const result = await kb.retrieve('How from HR');
  assert.deepEqual(
    result.map((source) => source.id),
    ['v1:rag:access'],
  );
  assert.equal(result[0]?.score, 0.25);
});

void test('a local hash collision is insufficient evidence without any complete query terms', async () => {
  await pg.exec(`
    update knowledge_chunks
       set embedding_profile = 'local:test', excerpt = 'How to request repository access from HR';
  `);
  const { kb, counts } = fixture({}, 'local:test');
  assert.deepEqual(await kb.retrieve('how from'), []);
  assert.equal(counts.embeddings, 0);
  assert.deepEqual(await kb.retrieve('how from repo'), []);
  assert.equal((await kb.retrieve('repository'))[0]?.id, 'v1:rag:access');
  assert.equal((await kb.retrieve('How from repository repository'))[0]?.id, 'v1:rag:access');
  assert.equal(counts.searches, 2);
});

void test('an exact local match outranks a weaker passage even when both public scores are capped', async () => {
  await pg.exec(`
    update knowledge_chunks set embedding_profile = 'local:test', excerpt = 'Repository access';
    insert into knowledge_chunks (id, embedding_profile, source_id, source_version_id, excerpt, embedding)
      values ('a-weak', 'local:test', 'guide', 'v1', 'Repository planning', '[0.8,0.6]');
  `);
  const { kb } = fixture({}, 'local:test');
  const result = await kb.retrieve('repository');
  assert.deepEqual(
    result.map((source) => source.id),
    ['v1:rag:access', 'a-weak'],
  );
  assert.deepEqual(
    result.map((source) => source.score),
    [0.99, 0.99],
  );
});

void test('the minimum score is inclusive and empty or unsupported results are never cached', async () => {
  const matching = fixture({ minScore: 0.99 });
  assert.equal((await matching.retrieve())[0]?.id, 'v1:rag:access');
  const strict = fixture({ minScore: 1 });
  assert.deepEqual(await strict.retrieve(), []);
  assert.deepEqual(await strict.retrieve(), []);
  assert.equal(strict.counts.searches, 2);
  await pg.exec("update knowledge_chunks set embedding = '[0,1]'");
  assert.deepEqual(await fixture().retrieve(), []);
});

void test('a hit does not extend the absolute TTL', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { counts, retrieve } = fixture({ ttlMs: 100 });
  await retrieve();
  now += 90;
  await retrieve();
  now += 10;
  await retrieve();
  assert.equal(counts.searches, 2);
});

void test('LRU eviction and disabling the cache only change the amount of retrieval work', async () => {
  const { kb, counts } = fixture({ maxEntries: 2 });
  for (const query of ['one', 'two', 'one', 'three', 'two']) {
    assert.equal((await kb.retrieve(query))[0]?.id, 'v1:rag:access');
  }
  assert.equal(counts.searches, 4);
  const disabled = fixture({ ttlMs: 0 });
  await disabled.retrieve();
  await disabled.retrieve();
  assert.equal(disabled.counts.searches, 2);
  assert.ok(disabled.metrics.every((metric) => metric.cacheStatus === 'bypass'));
});
