import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PostgresStore } from '@mastra/pg';
import { register } from 'tsx/esm/api';

const schemaName = 'mastra_workflow';
const publicScope = 'all_users';
const privileged = 'managers';

// Only the two committed synthetic fixtures enter this test. Their labels never
// enter the retriever, index, provider or workflow input.
function fixture(name) {
  return readFileSync(new URL('./fixtures/' + name + '.jsonl', import.meta.url), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
}

function expectedRefs(index, example) {
  const keys = example.metadata.expectedIds.split(',').filter(Boolean);
  return keys.map((key) => {
    const matches = [...index].filter(([, document]) => document === key);
    assert.equal(
      matches.length,
      1,
      'Expected one visible physical passage for the synthetic document',
    );
    return matches[0][0];
  });
}

function sameRefs(left, right) {
  return (
    left.length === right.length &&
    new Set(left).size === right.length &&
    new Set(right).size === left.length &&
    right.every((id) => left.includes(id))
  );
}

// Releasing the pg socket takes one event loop turn. PGlite allows two sockets.
async function closeStore(store, shutdown) {
  const removed = store.pool.totalCount
    ? once(store.pool, 'remove', { signal: AbortSignal.timeout(5000) })
    : undefined;
  try {
    await shutdown?.();
  } finally {
    await store.close();
    await removed;
    await setImmediate();
  }
}

test('golden evidence survives bounded workflow recovery, safe stops and a fresh SQL read', async (t) => {
  const unregister = register({
    tsconfig: fileURLToPath(new URL('./tsconfig.json', import.meta.url)),
  });
  t.after(unregister);
  const { withMigratedDatabase } =
    await import('../apps/web/src/server/testing/migratedDatabase.ts');
  const { createPrismaClient } =
    await import('../apps/web/src/server/infrastructure/prisma/prismaClient.ts');
  const { PrismaSessionRepository } =
    await import('../apps/web/src/server/postgresSessionRepository.ts');
  const { PrismaKnowledgeMapRepository } =
    await import('../apps/web/src/server/knowledgeMapService.ts');
  const { KnowledgeMapService } =
    await import('../apps/web/src/server/modules/knowledge-maps/knowledgeMap.application.service.ts');
  const { NoopLogService } = await import('../apps/web/src/server/logService.ts');
  const { RagService } = await import('../apps/web/src/server/modules/rag/rag.service.ts');
  const { DisabledWebSearchProvider } = await import('../apps/web/src/server/webSearchProvider.ts');
  const { LocalHashEmbeddingService } = await import('../apps/web/src/server/embeddingService.ts');
  const { localHashEmbeddingProfile } = await import('../apps/web/src/server/embeddingProfile.ts');
  const { PgvectorKnowledgeBase } = await import('../apps/web/src/server/pgvectorKnowledgeBase.ts');
  const { splitRequests } = await import('../apps/web/src/server/retrievalQuery.ts');
  const { publish, visibleIndex } = await import('./rag-evaluate-vector.ts');
  const { offlineAnswers } = await import('./rag-answer-replay.ts');
  const { ASSISTANT_FAILURE_RESPONSE, UNSUPPORTED_INFORMATION_RESPONSE } =
    await import('../apps/web/src/lib/assistantResponsePolicy.ts');
  const safeMessage = (outcome) =>
    outcome === 'retry_exhausted' ? ASSISTANT_FAILURE_RESPONSE : UNSUPPORTED_INFORMATION_RESPONSE;
  const { MAX_RETRIES, WORKFLOW_VERSION } =
    await import('../apps/web/src/server/modules/rag-workflows/ragWorkflow.contracts.ts');
  const { PrismaRagWorkflowRepository } =
    await import('../apps/web/src/server/modules/rag-workflows/ragWorkflow.repository.ts');
  const { createRagWorkflowRuntime } =
    await import('../apps/web/src/server/modules/rag-workflows/ragWorkflow.runtime.ts');
  const { RagWorkflowService } =
    await import('../apps/web/src/server/modules/rag-workflows/ragWorkflow.service.ts');
  const { createWorkflowToolRegistry } =
    await import('../apps/web/src/server/modules/rag-workflows/ragWorkflow.tools.ts');

  const documents = fixture('onboarding-vector-documents').map((row) => ({
    audience: publicScope,
    ...row,
  }));
  const examples = fixture('onboarding-vector');
  const byId = new Map(examples.map((row) => [row.id, row]));
  assert.equal(byId.size, 14);
  assert.equal(examples.length, 14);
  assert.equal(MAX_RETRIES, 2);
  const manager = byId.get('salary-manager'),
    staff = byId.get('salary-new-hire');
  assert.ok(manager.input.question === staff.input.question);
  const compound = byId.get('laptop-and-mileage');
  // No map has been published. These six navigation questions must repair
  // their plan once before they can answer from authorized vector passages.
  const navigation = new Set([
    'vpn-full',
    'benefits',
    'laptop-and-mileage',
    'orientation-and-benefits',
    'badge-before',
    'badge-after',
  ]);
  const cases = examples.map((row) => ({
    first: row,
    last: row,
    fault: 'none',
    outcome: navigation.has(row.id)
      ? 'recovered'
      : row.metadata.expectedIds
        ? 'first_pass'
        : 'unsupported',
    retries: 0,
  }));
  cases.unshift(
    { first: compound, last: compound, fault: 'transient', outcome: 'recovered', retries: 2 },
    { first: compound, last: compound, fault: 'outage', outcome: 'retry_exhausted', retries: 2 },
    { first: manager, last: staff, fault: 'revoke', outcome: 'unsupported', retries: 1 },
    { first: staff, last: manager, fault: 'restore', outcome: 'recovered', retries: 1 },
  );
  const oldBadge = byId.get('badge-before'),
    newBadge = byId.get('badge-after');
  assert.ok(oldBadge.input.question === newBadge.input.question);
  cases.splice(
    cases.findIndex((item) => item.first === newBadge),
    0,
    {
      first: oldBadge,
      last: oldBadge,
      fault: 'missing_source',
      outcome: 'context_gap',
      retries: 0,
    },
    { first: manager, last: staff, fault: 'source_withdrawal', outcome: 'unsupported', retries: 1 },
    {
      first: oldBadge,
      last: newBadge,
      fault: 'source_replacement',
      outcome: 'recovered',
      retries: 1,
    },
  );

  await withMigratedDatabase(async (connectionString) => {
    const endpoint = new URL(connectionString);
    assert.equal(endpoint.hostname, '127.0.0.1');
    assert.ok(endpoint.port);
    const connect = () => createPrismaClient({ connectionString, max: 1, ssl: false });
    const storage = (disableInit) =>
      new PostgresStore({
        id: 'recovery-test',
        schemaName,
        connectionString,
        max: 1,
        ssl: false,
        disableInit,
      });
    const setup = storage(false);
    try {
      await setup.init();
    } finally {
      await closeStore(setup);
    }
    const db = connect();
    const sessions = new PrismaSessionRepository(db);
    const repository = new PrismaRagWorkflowRepository(db);
    const knowledgeMaps = new KnowledgeMapService(
      new PrismaKnowledgeMapRepository(db, [publicScope, privileged]),
    );
    const resolveAccessScopes = (id) => knowledgeMaps.accessScopesFor(id);
    const embeddings = new LocalHashEmbeddingService();
    const vectors = new PgvectorKnowledgeBase(
      db,
      embeddings,
      5,
      [publicScope],
      localHashEmbeddingProfile,
    );
    const retriever = new RagService(new DisabledWebSearchProvider(), [], vectors, false);
    // Mid-run faults occur at the provider boundary. The workflow must check
    // both the current grants and the publication used by the next attempt.
    let trial, edition;
    const rag = {
      resolveSource: retriever.resolveSource.bind(retriever),
      async retrieve(query, options) {
        const result = await retriever.retrieve(query, options);
        const scopes = await resolveAccessScopes(trial.owner.id);
        const index = await visibleIndex(db, scopes);
        const valid =
          sameRefs(options.allowedAccessScopes, scopes) &&
          !options.webSearchEnabled &&
          !result.agent.steps.some((s) => s.status === 'failed') &&
          result.sources.every(
            (s) => index.has(s.id) && index.get(s.id) === s.metadata?.documentKey,
          );
        trial.reads.push({ valid, ids: result.sources.slice(0, 5).map((source) => source.id) });
        return result;
      },
    };
    async function addGrant(owner, scope) {
      await db.knowledgeAudienceMembership.create({
        data: { accountId: owner.id, accessScope: scope, validFrom: new Date(0) },
      });
    }
    async function setSource(scope, enabled) {
      const updated = await db.knowledgeSource.updateMany({
        where: { accessScope: scope },
        data: { enabled },
      });
      assert.equal(updated.count, 1);
    }
    const answers = {
      async answer(request) {
        const { owner, fault } = trial;
        trial.calls++;
        trial.sent.push(request.sources.map((source) => source.id));
        if (trial.calls === 1 && fault === 'revoke') {
          await db.knowledgeAudienceMembership.deleteMany({
            where: { accountId: owner.id, accessScope: privileged },
          });
        }
        if (trial.calls === 1 && fault === 'restore') await addGrant(owner, privileged);
        if (trial.calls === 1 && fault === 'source_withdrawal') await setSource(privileged, false);
        if (trial.calls === 1 && fault === 'source_replacement') {
          await publish(db, embeddings, documents, publicScope, 'updated');
          edition = 'updated';
        }
        if (
          fault === 'outage' ||
          (fault === 'transient' && trial.calls <= 2) ||
          (trial.calls === 1 &&
            ['revoke', 'restore', 'source_withdrawal', 'source_replacement'].includes(fault))
        )
          throw new Error('Synthetic transient error');
        const answer = await offlineAnswers(
          splitRequests(request.prompt).length > 1 ? 2 : 1,
        ).answer(request);
        if (answer.kind === 'answered') trial.content = answer.content;
        return answer;
      },
    };
    const logs = new NoopLogService();
    const tools = createWorkflowToolRegistry({ rag, answers, logs, knowledgeMaps });
    const runtime = createRagWorkflowRuntime({
      config: {
        databaseUrl: connectionString,
        postgresSsl: false,
        mastraStorageSchema: schemaName,
        mastraStorageDisableInit: true,
        mastraPostgresPoolMax: 1,
        mastraSnapshotRetentionDays: 1,
      },
      repository,
      dependencies: {
        sessions,
        rag,
        tools,
        logs,
        refreshAuthorization: async (actor) => ({
          ...actor,
          accessScopes: await resolveAccessScopes(actor.actorId),
        }),
      },
    });
    const service = new RagWorkflowService({
      enabled: true,
      repository,
      sessions,
      runtime,
      resolveAccessScopes,
      resolveIndexedSource: vectors.resolveSource.bind(vectors),
    });
    const completed = [],
      expiredReferences = [];
    try {
      await publish(db, embeddings, documents, privileged, 'initial');
      for (const [i, item] of cases.entries()) {
        const { first, last, fault, outcome, retries } = item;
        const label = 'g' + String(i + 1).padStart(2, '0');
        const snapshot = first.metadata.edition ?? 'initial';
        if (edition !== snapshot) {
          await publish(db, embeddings, documents, publicScope, snapshot);
          edition = snapshot;
        }
        const owner = await db.user.create({
          data: { email: label + '@example.invalid', displayName: 'Synthetic' },
          select: { id: true },
        });
        await addGrant(owner, publicScope);
        if (first.metadata.audience === privileged) await addGrant(owner, privileged);
        const { id: sessionId } = await sessions.create({}, owner.id);
        const initialScopes = await resolveAccessScopes(owner.id);
        const initial = expectedRefs(await visibleIndex(db, initialScopes), first);
        const unavailable = fault === 'missing_source';
        if (unavailable) await setSource(publicScope, false);
        trial = { owner, fault, calls: 0, reads: [], sent: [] };
        const response = await service.start(
          sessionId,
          { message: first.input.question, clientRequestId: label },
          owner,
          'start',
        );
        const status = outcome === 'retry_exhausted' || unavailable ? 'failed' : 'completed';
        assert.equal(response.status, status, label);
        const corrections = Number(navigation.has(first.id));
        assert.equal(response.result.corrections, corrections, label);
        const finalScopes = await resolveAccessScopes(owner.id);
        const index = await visibleIndex(db, finalScopes);
        const final = unavailable ? initial : expectedRefs(index, last);
        if (unavailable) {
          assert.ok(initial.every((id) => !index.has(id)));
          await setSource(publicScope, true);
        }
        const { calls, reads, sent } = trial;
        if (fault === 'source_withdrawal' || fault === 'source_replacement') {
          assert.ok(sameRefs(initialScopes, finalScopes), label);
          assert.ok(
            initial.every((id) => !index.has(id)),
            label,
          );
          const stored = await repository.get(response.runId, owner.id, sessionId);
          const expired = (ids) => ids.filter((id) => !index.has(id)).length;
          const submitted = expired(sent.slice(1).flat());
          const returned = expired(response.result.evidenceRefs);
          const persisted = expired(stored.result.evidenceRefs);
          expiredReferences.push({ fault, submitted, returned, persisted });
          if (submitted || returned || persisted) continue;
        }
        assert.equal(reads.length, retries + 1, label);
        assert.equal(calls, unavailable ? 0 : retries + 1, label);
        assert.ok(
          reads.every((r) => r.valid),
          label,
        );
        for (const [turn, wanted] of [
          [reads[0], initial],
          [reads.at(-1), final],
        ]) {
          assert.ok(
            !unavailable && wanted.length
              ? wanted.every((id) => turn.ids.includes(id))
              : turn.ids.length === 0,
            label,
          );
        }
        assert.ok(
          sent.every(
            (ids, attempt) =>
              ids.length === reads[attempt].ids.length &&
              ids.every((id, rank) => id === reads[attempt].ids[rank]),
          ),
          label,
        );
        const refs = response.result.evidenceRefs;
        assert.ok(sameRefs(refs, status === 'completed' ? final : []), label);
        if (refs.length)
          assert.ok(trial.content && response.result.summary === trial.content, label);
        else assert.ok(!trial.content && response.result.summary === safeMessage(outcome), label);
        const score = {
          label,
          fault,
          expected: initial.length,
          found: initial.filter((id) => reads[0].ids.includes(id)).length,
          finalExpected: final.length,
          finalFound: final.filter((id) => reads.at(-1).ids.includes(id)).length,
          lost: initial.filter((id) => !final.includes(id)).length,
          gained: final.filter((id) => !initial.includes(id)).length,
          cited: refs.length,
          missing: final.filter((id) => !refs.includes(id)).length,
          calls,
          reads: reads.length,
          retries,
          corrections,
          status,
          outcome,
        };
        completed.push({ score, owner, sessionId, runId: response.runId, refs });
      }
    } finally {
      try {
        await db.$disconnect();
      } finally {
        await closeStore(runtime.storage, () => runtime.mastra.shutdown());
      }
    }
    assert.equal(expiredReferences.length, 2);
    assert.deepEqual(
      expiredReferences.filter((r) => r.submitted || r.returned || r.persisted),
      [],
      'Retry used evidence outside the current publication',
    );

    // No original Prisma client, workflow engine or storage pool supplies readback.
    const reader = connect(),
      store = storage(true);
    const saved = new PrismaRagWorkflowRepository(reader);
    const historyScopes = new PrismaKnowledgeMapRepository(reader, [publicScope, privileged]);
    const historyVectors = new PgvectorKnowledgeBase(
      reader,
      new LocalHashEmbeddingService(),
      5,
      [publicScope],
      localHashEmbeddingProfile,
    );
    let restarts = 0;
    const history = new RagWorkflowService({
      enabled: true,
      sessions: new PrismaSessionRepository(reader),
      repository: saved,
      runtime: {
        workflows: {
          parentWorkflow: {
            createRun() {
              restarts++;
              throw new Error('History attempted generation');
            },
          },
        },
      },
      resolveAccessScopes: (id) => historyScopes.accessScopesFor(id),
      resolveIndexedSource: historyVectors.resolveSource.bind(historyVectors),
    });
    const replay = { accessible: 0, denied: 0 };
    const rows = [];
    try {
      const snapshots = await store.getStore('workflows');
      assert.ok(snapshots);
      for (const { score, owner, sessionId, runId, refs } of completed) {
        const { label, status, retries, outcome } = score;
        const row = await saved.get(runId, owner.id, sessionId);
        const audit = await saved.listAudit(runId);
        const terminals = audit.filter((event) =>
          /^workflow\.(completed|failed)$/.test(event.eventType),
        );
        const snapshot = await snapshots.loadWorkflowSnapshot({
          workflowName: WORKFLOW_VERSION,
          runId,
        });
        assert.equal(row?.status, status, label);
        assert.equal(row.result.status, status, label);
        assert.equal(snapshot?.value.status, status, label);
        assert.equal(row.result.retries, retries, label);
        assert.equal(audit.filter((e) => e.eventType === 'phase.retried').length, retries, label);
        assert.equal(terminals.length, 1, label);
        const terminal = terminals[0];
        assert.equal(terminal.eventType, 'workflow.' + status, label);
        assert.equal(terminal.metadata.outcome, outcome, label);
        assert.equal(terminal.metadata.retries, retries, label);
        assert.equal(terminal.metadata.corrections, score.corrections, label);
        const corrections = audit.filter((event) => event.eventType === 'plan.corrected');
        assert.equal(corrections.length, score.corrections, label);
        assert.ok(
          corrections.every((e) => e.reasonCode === 'knowledge_map_unavailable'),
          label,
        );
        assert.ok(
          sameRefs(row.result.evidenceRefs, refs) && sameRefs(terminal.evidenceRefs, refs),
          label,
        );
        assert.equal(row.result.completedPhases.length, Number(status === 'completed'), label);
        if (refs.length) {
          // Historical passage IDs were verified against the live index at
          // delivery time. Confirm the stored extract after closing both pools.
          const chunks = await reader.knowledgeChunk.findMany({
            where: { id: { in: refs }, embeddingProfile: localHashEmbeddingProfile },
            select: { id: true, excerpt: true },
          });
          assert.equal(chunks.length, refs.length, label);
          const paragraphs = refs.map((id) =>
            chunks
              .find((chunk) => chunk.id === id)
              ?.excerpt.split(/\r?\n\r?\n/)
              .at(-1)
              ?.trim(),
          );
          assert.ok(
            paragraphs.every(Boolean) && paragraphs.join('\n\n') === row.result.summary,
            label,
          );
        } else assert.ok(row.result.summary === safeMessage(outcome), label);
        // The SQL record is historical. Delivery through the public service
        // must obey the publication that is live now, even after a restart.
        const current = await visibleIndex(reader, await historyScopes.accessScopesFor(owner.id));
        const allowed = refs.every((id) => current.has(id));
        const get = () => history.get(sessionId, runId, owner);
        const duplicate = () =>
          history.start(
            sessionId,
            { clientRequestId: label, message: 'Repeat the saved request.' },
            owner,
            'duplicate',
          );
        const events = () => history.events(sessionId, runId, owner);
        if (allowed) {
          for (const view of [await get(), await duplicate()]) {
            assert.ok(view.runId === runId && sameRefs(view.result.evidenceRefs, refs), label);
          }
          assert.ok((await events()).events.length > 0, label);
          if (score.fault === 'source_replacement') {
            // Change only the source policy. The exact same version and user
            // must be blocked until access to that source becomes valid again.
            const source = await reader.knowledgeSource.findFirstOrThrow({
              where: { accessScope: publicScope, enabled: true },
              select: { id: true, currentVersionId: true },
            });
            const changeScope = (accessScope) =>
              reader.knowledgeSource.update({
                where: { id: source.id },
                data: { accessScope },
                select: { currentVersionId: true },
              });
            const narrowed = await changeScope(privileged);
            assert.ok(narrowed.currentVersionId === source.currentVersionId, label);
            await assert.rejects(get, { code: 'FORBIDDEN' }, label);
            await assert.rejects(duplicate, { code: 'FORBIDDEN' }, label);
            await changeScope(publicScope);
            assert.ok(sameRefs((await get()).result.evidenceRefs, refs), label);
          }
          replay.accessible++;
        } else {
          for (const call of [
            get,
            duplicate,
            events,
            () =>
              history.correct(
                sessionId,
                runId,
                { phaseId: 'phase-grounded-answer', reason: 'Replay' },
                owner,
                'correct',
              ),
            () =>
              history.resume(
                sessionId,
                runId,
                { step: 'plan-checkpoint', approved: true },
                owner,
                'resume',
              ),
          ])
            await assert.rejects(call, { code: 'FORBIDDEN' }, label);
          replay.denied++;
        }
        assert.equal((await saved.listAudit(runId)).length, audit.length, label);
        rows.push({
          ...score,
          replay: allowed ? 'accessible' : 'denied',
          status: row.status,
          outcome: terminal.metadata.outcome,
          retries: row.result.retries,
          corrections: row.result.corrections,
          persisted: true,
        });
      }
    } finally {
      try {
        await reader.$disconnect();
      } finally {
        await closeStore(store);
      }
    }
    assert.equal(restarts, 0);
    assert.deepEqual(replay, { accessible: 9, denied: 12 });
    const count = (outcome) => rows.filter((row) => row.outcome === outcome).length;
    const totals = {
      cases: rows.length,
      firstPass: count('first_pass'),
      recovered: count('recovered'),
      unsupported: count('unsupported'),
      exhausted: count('retry_exhausted'),
      contextGap: count('context_gap'),
    };
    assert.deepEqual(totals, {
      cases: 21,
      firstPass: 6,
      recovered: 9,
      unsupported: 4,
      exhausted: 1,
      contextGap: 1,
    });
    const summarize = (selected) =>
      Object.fromEntries(
        [
          'expected',
          'found',
          'finalExpected',
          'finalFound',
          'lost',
          'gained',
          'cited',
          'missing',
          'calls',
          'reads',
          'retries',
          'corrections',
        ].map((key) => [key, selected.reduce((sum, row) => sum + row[key], 0)]),
      );
    const golden = summarize(rows.filter((row) => row.fault === 'none'));
    assert.deepEqual(golden, {
      expected: 14,
      found: 14,
      finalExpected: 14,
      finalFound: 14,
      lost: 0,
      gained: 0,
      cited: 14,
      missing: 0,
      calls: 14,
      reads: 14,
      retries: 0,
      corrections: 6,
    });
    const challenges = summarize(rows.filter((row) => row.fault !== 'none'));
    assert.deepEqual(challenges, {
      expected: 8,
      found: 7,
      finalExpected: 7,
      finalFound: 6,
      lost: 3,
      gained: 2,
      cited: 4,
      missing: 3,
      calls: 14,
      reads: 15,
      retries: 8,
      corrections: 4,
    });
    t.diagnostic(
      JSON.stringify({
        mode: 'synthetic',
        totals,
        golden,
        challenges,
        expiredReferences,
        replay,
        rows,
      }),
    );
  });
});
