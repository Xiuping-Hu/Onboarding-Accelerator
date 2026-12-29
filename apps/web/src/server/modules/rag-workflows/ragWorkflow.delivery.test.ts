import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourceProvenance } from '@onboarding/shared';
import { NoopLogService } from '../../logService';
import { createWorkflowToolRegistry, WorkflowToolError } from './ragWorkflow.tools';

const chunk: SourceProvenance = {
  id: 'v1:rag:guide',
  title: 'Handbook',
  excerpt: 'PRIVATE_GUIDE',
  metadata: { accessScope: 'staff', sourceVersionId: 'v1', logicalChunkId: 'rag:guide' },
};

function fixture(
  scenario: 'available' | 'removed' | 'replaced' | 'roles' | 'offline' | 'absent' | 'changed',
) {
  const attempts = { reads: 0, calls: 0, scopes: 0 };
  const consent = { enabled: true };
  const rag = {
    async retrieve(query: string) {
      return { query, sources: [chunk], knowledgeBaseSources: [chunk], webSources: [] };
    },
    ...(scenario === 'absent'
      ? {}
      : {
          async resolveSource(
            id: string,
            options: { allowedAccessScopes?: string[]; webSearchEnabled: boolean },
          ) {
            attempts.reads++;
            assert.equal(id, chunk.id);
            assert.deepEqual(options, { allowedAccessScopes: ['staff'], webSearchEnabled: false });
            if (scenario === 'offline') throw new Error('PRIVATE_DB_HOST');
            if (scenario === 'removed') return null;
            if (!consent.enabled && scenario === 'replaced')
              return { ...chunk, id: 'v2:rag:guide', metadata: { sourceVersionId: 'v2' } };
            if (!consent.enabled && scenario === 'changed') return { ...chunk, excerpt: 'UPDATED' };
            return structuredClone(chunk);
          },
        }),
  };
  const tools = createWorkflowToolRegistry({
    rag,
    answers: {
      async answer() {
        attempts.calls++;
        consent.enabled = false;
        return {
          kind: 'answered',
          content: 'PRIVATE_RESULT',
          citationSegments: [{ markdown: 'PRIVATE_RESULT', sourceIds: [chunk.id] }],
        };
      },
    },
    logs: new NoopLogService(),
  });
  const context = {
    runId: 'run',
    sessionId: 'one',
    actorId: 'participant',
    actorRole: 'user' as const,
    requestId: 'question',
    attempt: 0,
    accessScopes: ['staff'],
    idempotencyKey: 'key',
    approved: false,
    webSearchEnabled: false,
    async refreshScopes() {
      attempts.scopes++;
      return scenario === 'roles' && !consent.enabled ? ['public'] : ['staff'];
    },
  };
  return {
    attempts,
    run: () =>
      tools.execute('grounded-answer', { query: 'Who can help with onboarding?' }, context),
  };
}

void test('an indexed answer checks the physical publication before and after generation', async () => {
  const { run, attempts } = fixture('available');
  assert.deepEqual((await run()).evidenceRefs, [chunk.id]);
  assert.deepEqual(attempts, { reads: 2, calls: 1, scopes: 2 });
});

for (const scenario of ['removed', 'absent', 'offline', 'replaced', 'changed', 'roles'] as const) {
  void test(
    'an indexed workflow stops at the first unavailable publication boundary: ' + scenario,
    async () => {
      const { run, attempts } = fixture(scenario);
      await assert.rejects(run(), (error: unknown) => {
        assert.ok(error instanceof WorkflowToolError);
        assert.equal(error.failureClass, 'authorization');
        assert.doesNotMatch(String(error) + JSON.stringify(error), /PRIVATE_|rag:guide/);
        return true;
      });
      assert.equal(attempts.calls, ['replaced', 'changed', 'roles'].includes(scenario) ? 1 : 0);
    },
  );
}
