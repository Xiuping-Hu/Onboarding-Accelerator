import assert from 'node:assert/strict';
import test from 'node:test';
import type { Prisma } from '@/generated/prisma/client';
import type { PrismaDatabase } from './infrastructure/prisma/prismaTypes';
import { formatVector, PgvectorKnowledgeBase } from './pgvectorKnowledgeBase';

void test('formatVector serializes embeddings for pgvector parameters', () => {
  assert.equal(formatVector([0.1, -2, 3]), '[0.1,-2,3]');
});

void test('PgvectorKnowledgeBase retrieves sources with parameterized Prisma SQL', async () => {
  const queries: Prisma.Sql[] = [];
  const db = {
    $queryRaw: async (query: Prisma.Sql) => {
      queries.push(query);
      return [
        {
          id: 'kb:first',
          title: 'First week',
          excerpt: 'Confirm accounts and meet the team.',
          uri: 'kb://first',
          source_type: 'knowledge_base',
          metadata: { department: 'engineering' },
          score: '0.82',
        },
      ];
    },
  } as unknown as PrismaDatabase;
  const knowledgeBase = new PgvectorKnowledgeBase(db, { embed: async () => [0.25, 0.75] }, 3);

  const sources = await knowledgeBase.retrieve('first week');

  assert.equal(queries.length, 1);
  assert.match(queries[0]?.sql ?? '', /embedding <=> .*::vector/);
  assert.ok(queries[0]?.values.includes('[0.25,0.75]'));
  assert.ok(queries[0]?.values.includes('openai:text-embedding-3-small'));
  assert.match(
    queries[0]?.sql ?? '',
    /source_version_id is not distinct from sources.current_version_id/,
  );
  assert.equal(sources[0]?.id, 'kb:first');
  assert.equal(sources[0]?.score, 0.82);
  assert.deepEqual(sources[0]?.metadata, { department: 'engineering' });
});

void test('PgvectorKnowledgeBase skips database lookup without an embedding', async () => {
  let queryCount = 0;
  const db = {
    $queryRaw: async () => {
      queryCount += 1;
      return [];
    },
  } as unknown as PrismaDatabase;
  const knowledgeBase = new PgvectorKnowledgeBase(db, { embed: async () => undefined });

  assert.deepEqual(await knowledgeBase.retrieve('anything'), []);
  assert.equal(queryCount, 0);
});

void test('invalid query embeddings neither hit the index nor poison subsequent valid requests', async () => {
  let attempts = 0;
  let reads = 0;
  const db = {
    $queryRaw: async () => {
      reads++;
      return [];
    },
  } as unknown as PrismaDatabase;
  const vectors = [
    [0, 0],
    [Number.NaN, 0],
    [Number.POSITIVE_INFINITY, 1],
    [1, 0],
  ];
  const kb = new PgvectorKnowledgeBase(db, { embed: async () => vectors[attempts++] });
  for (let i = 0; i < vectors.length; i++) await kb.retrieve('access');
  assert.equal(reads, 1);
  assert.equal(attempts, 4);
});

void test('PgvectorKnowledgeBase resolves chunk and stable root source identities deterministically', async () => {
  const queries: Prisma.Sql[] = [];
  const db = {
    $queryRaw: async (query: Prisma.Sql) => {
      queries.push(query);
      const id = query.values.includes('chunk-1') ? 'chunk-1' : 'root-source-chunk';
      return [
        {
          id,
          title: 'Employee handbook',
          excerpt: 'Use the approved onboarding checklist.',
          uri: 'kb://employee-handbook',
          source_type: 'knowledge_base',
          metadata: { rootSourceId: 'employee-handbook', accessScope: 'all_users' },
          score: 1,
        },
      ];
    },
  } as unknown as PrismaDatabase;
  const knowledgeBase = new PgvectorKnowledgeBase(db, { embed: async () => [1] });

  const chunk = await knowledgeBase.resolveSource('chunk-1', ['all_users']);
  const root = await knowledgeBase.resolveSource('employee-handbook', ['all_users']);

  assert.equal(chunk?.id, 'chunk-1');
  assert.equal(root?.id, 'root-source-chunk');
  assert.equal(queries.length, 2);
  for (const query of queries) {
    assert.match(query.sql, /chunks\.id = .*or chunks\.source_id =/s);
    assert.match(query.sql, /or chunks\.metadata->>'rootSourceId' =/);
    assert.match(query.sql, /sources\.enabled = true/);
    assert.match(query.sql, /source_version_id is not distinct from sources\.current_version_id/);
    assert.match(
      query.sql,
      /coalesce\(chunks\.metadata->>'accessScope', sources\.access_scope, 'all_users'\).*in/s,
    );
    assert.match(
      query.sql,
      /order by case.*when chunks\.id = .*then 0.*when chunks\.source_id = .*then 1.*chunks\.updated_at desc.*chunks\.id asc/s,
    );
    assert.ok(query.values.includes('all_users'));
  }
  assert.ok(queries[0]?.values.includes('chunk-1'));
  assert.ok(queries[1]?.values.includes('employee-handbook'));
});
