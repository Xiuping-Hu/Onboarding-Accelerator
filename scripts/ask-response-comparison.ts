import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { NextRequest } from 'next/server';
import type { Prisma } from '@/generated/prisma/client';
import { UNSUPPORTED_INFORMATION_RESPONSE } from '@/lib/assistantResponsePolicy';
import { authenticateRequest, AuthError, type AuthDependencies } from '@/server/auth';
import { localHashEmbeddingProfile } from '@/server/embeddingProfile';
import { LocalHashEmbeddingService } from '@/server/embeddingService';
import type { PrismaDatabase } from '@/server/infrastructure/prisma/prismaTypes';
import { NoopLogService } from '@/server/logService';
import { createAskController } from '@/server/modules/ask/ask.controller';
import { AskService } from '@/server/modules/ask/ask.service';
import { GroundedAnswerCache } from '@/server/modules/assistant/answerCache';
import { RagService } from '@/server/modules/rag/rag.service';
import { formatVector, PgvectorKnowledgeBase } from '@/server/pgvectorKnowledgeBase';
import { createSessionToken } from '@/server/sessionTokens';
import { SourceLinkService } from '@/server/sourceLinkService';
import { DisabledWebSearchProvider } from '@/server/webSearchProvider';
import { askAssistant, AskError } from '../packages/assistant-sdk/ask';
import { latencyPercentiles } from './rag-retrieval-benchmark';

const concurrency = 16;
const warmupPairs = 2;
const pairs = 12;
const phases = ['cold', 'warm', 'secondUser'] as const;
const question = 'What is on the first week checklist?';
const passage = 'During the first week confirm account access with the blue desk.';
const embeddings = new LocalHashEmbeddingService();

// The same in-memory SQL adapter as pgvectorKnowledgeBase.integration.test.ts.
// Only the source and chunk columns used by retrieval and link resolution are needed.
async function seed(pg: PGlite) {
  await pg.exec(`
    CREATE EXTENSION vector;
    CREATE TABLE knowledge_sources (
      id text PRIMARY KEY, current_version_id text, enabled boolean, access_scope text,
      updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE knowledge_chunks (
      id text PRIMARY KEY, embedding_profile text, source_id text, source_version_id text,
      section_key text, title text, excerpt text, uri text, source_type text, metadata jsonb,
      embedding vector(1536), updated_at timestamptz DEFAULT now()
    );
    INSERT INTO knowledge_sources VALUES ('guide', 'v1', true, 'all_users');
  `);
  await pg.query(
    `INSERT INTO knowledge_chunks
       (id, embedding_profile, source_id, source_version_id, section_key, title, excerpt,
        source_type, metadata, embedding)
     VALUES ('v1:rag:orientation', $1, 'guide', 'v1', 'orientation', 'First week checklist', $2,
       'knowledge_base', '{"accessScope":"all_users","rootSourceId":"guide","sectionKey":"orientation"}',
       $3::vector)`,
    [localHashEmbeddingProfile, passage, formatVector(await embeddings.embed(passage))],
  );
}

const actors = [createSessionToken(), createSessionToken()];
const cookieName = 'offline_session';
const auth: AuthDependencies = {
  config: { authCookieName: cookieName, authDisabled: false } as AuthDependencies['config'],
  authSessions: {
    async findActiveByTokenHash(hash, now) {
      const index = actors.findIndex((actor) => actor.tokenHash === hash);
      if (index < 0) return;
      return {
        id: String(index),
        userId: String(index),
        sessionTokenHash: hash,
        createdAt: now.toISOString(),
        lastSeenAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      };
    },
    async touch() {},
    async revokeByTokenHash() {},
    async create() {
      throw Error('No session creation');
    },
  },
  users: {
    async findById(id) {
      return {
        id,
        email: 'local@example.invalid',
        displayName: 'Learner',
        role: 'user',
        isActive: true,
        createdAt: '',
        updatedAt: '',
      };
    },
    async findByEmail() {
      return undefined;
    },
    async updateLastLogin() {},
  },
};

function counters() {
  return {
    authenticated: 0,
    providerCalls: 0,
    embeddings: 0,
    sqlReads: 0,
    hit: 0,
    coalesced: 0,
    miss: 0,
    bypass: 0,
  };
}

function client(pg: PGlite, enabled: boolean) {
  let counts = counters();
  const db = {
    async $queryRaw(query: Prisma.Sql) {
      counts.sqlReads++;
      return (await pg.query(query.text, query.values)).rows;
    },
  } as unknown as PrismaDatabase;
  const scopes = async () => ['all_users'];
  const limits = { maxEntries: enabled ? 64 : 0, ttlMs: 120_000 };
  const kb = new PgvectorKnowledgeBase(
    db,
    {
      async embed(input) {
        counts.embeddings++;
        return embeddings.embed(input);
      },
    },
    5,
    ['all_users'],
    localHashEmbeddingProfile,
    limits,
  );
  const rag = new RagService(new DisabledWebSearchProvider(), [], kb, false);
  const links = new SourceLinkService(rag, scopes);
  const cache = new GroundedAnswerCache(limits, async ({ cacheStatus }) => {
    counts[cacheStatus]++;
  });
  const service = new AskService(
    rag,
    {
      async answer({ sources }) {
        counts.providerCalls++;
        const source = sources[0];
        if (!source) return { kind: 'unsupported', subject: 'information' };
        return {
          kind: 'answered',
          content: source.excerpt,
          citationSegments: [{ markdown: source.excerpt, sourceIds: [source.id] }],
        };
      },
    },
    new NoopLogService(),
    scopes,
    links,
    cache,
  );
  const controller = createAskController(service);

  function ask(index: number) {
    return askAssistant(
      { question },
      {
        async fetch(path, init) {
          if (
            path !== '/api/ask' ||
            init?.method !== 'POST' ||
            init.credentials !== 'same-origin'
          ) {
            throw Error('Unexpected SDK request');
          }
          const headers = new Headers(init?.headers);
          const actor = actors[index];
          if (actor) headers.set('cookie', cookieName + '=' + actor.token);
          const request = new NextRequest('https://offline.invalid' + path, {
            ...init,
            headers,
            signal: init.signal ?? undefined,
          });
          try {
            const user = await authenticateRequest(request, auth);
            counts.authenticated++;
            const result = await controller.ask({
              request,
              user,
              requestId: 'offline',
              params: {},
            });
            if (result.kind !== 'json') throw Error('Unexpected response type');
            return Response.json(result.body, { status: result.status, headers: result.headers });
          } catch (error) {
            if (error instanceof AuthError) return new Response(null, { status: 401 });
            throw error;
          }
        },
      },
    );
  }

  async function wave(phase: (typeof phases)[number]) {
    counts = counters();
    const replies = await Promise.all(
      Array.from({ length: concurrency }, async () => {
        const start = performance.now();
        const response = await ask(phase === 'secondUser' ? 1 : 0);
        return { response, ms: performance.now() - start };
      }),
    );
    for (const { response } of replies) {
      assert.equal(response.answer, passage);
      assert.equal(response.sources.length, 1);
      const source = response.sources[0]!;
      assert.equal(source.id, 'v1:rag:orientation');
      assert.equal(source.excerpt, passage);
      assert.equal(
        new URL(source.href!, 'https://offline.invalid').searchParams.get('version'),
        'v1',
      );
      assert.deepEqual(response.citationSegments, [{ markdown: passage, sourceIds: [source.id] }]);
    }
    assert.equal(counts.authenticated, concurrency);
    assert.equal(counts.providerCalls, enabled ? (phase === 'warm' ? 0 : 1) : concurrency);
    return { ...counts, times: replies.map(({ ms }) => ms) };
  }

  async function probes() {
    counts = counters();
    await assert.rejects(ask(-1), (error) => error instanceof AskError && error.status === 401);
    assert.deepEqual(counts, counters());
    for (const index of [0, 1]) {
      const response = await ask(index);
      assert.equal(response.sources.length, 0);
      assert.equal(response.answer, UNSUPPORTED_INFORMATION_RESPONSE);
      assert.ok(!response.citationSegments?.some((segment) => segment.sourceIds.length));
    }
    assert.equal(counts.authenticated, actors.length);
    assert.equal(counts.bypass, actors.length);
    return counts.authenticated;
  }
  return { wave, probes };
}

type Wave = Awaited<ReturnType<ReturnType<typeof client>['wave']>>;

function summarize(waves: Wave[]) {
  const totals = counters();
  for (const wave of waves) {
    for (const field of Object.keys(totals) as (keyof typeof totals)[])
      totals[field] += wave[field];
  }
  const times = waves.flatMap(({ times }) => times);
  return { requests: times.length, ...totals, ...latencyPercentiles(times) };
}

function compare(off: Wave[], on: Wave[]) {
  const baseline = summarize(off);
  const cached = summarize(on);
  const p95LowerPairs = on.filter(
    (wave, index) => latencyPercentiles(wave.times).p95 < latencyPercentiles(off[index]!.times).p95,
  ).length;
  return {
    off: baseline,
    on: cached,
    p95LowerPairs,
    p50DeltaMs: Number((cached.p50 - baseline.p50).toFixed(3)),
    p95DeltaMs: Number((cached.p95 - baseline.p95).toFixed(3)),
  };
}

async function run() {
  const pg = await PGlite.create({ extensions: { vector } });
  try {
    await seed(pg);
    const samples = () => ({ off: [] as Wave[], on: [] as Wave[] });
    const results = { cold: samples(), warm: samples(), secondUser: samples() };
    const first = { on: 0, off: 0 };
    const probes = { anonymousDenied: 0, withdrawn: 0 };
    for (let pair = -warmupPairs; pair < pairs; pair++) {
      const clients = { off: client(pg, false), on: client(pg, true) };
      const order = pair % 2 === 0 ? (['off', 'on'] as const) : (['on', 'off'] as const);
      if (pair >= 0) first[order[0]]++;
      for (const phase of phases) {
        for (const mode of order) {
          const sample = await clients[mode].wave(phase);
          if (pair >= 0) results[phase][mode].push(sample);
        }
      }
      if (pair === pairs - 1) {
        await pg.exec('UPDATE knowledge_sources SET enabled = false');
        for (const mode of order) {
          probes.withdrawn += await clients[mode].probes();
          probes.anonymousDenied++;
        }
      }
    }
    const waves = Object.fromEntries(
      phases.map((phase) => [phase, compare(results[phase].off, results[phase].on)]),
    );
    return { pairs, warmupPairs, concurrency, first, probes, waves };
  } finally {
    await pg.close();
  }
}

if (process.argv.length !== 3 || process.argv[2] !== '--check') {
  process.stderr.write('Expected --check\n');
  process.exitCode = 2;
} else {
  void run().then((report) => process.stdout.write(JSON.stringify(report) + '\n'));
}
