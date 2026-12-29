import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { SourceProvenance } from '@onboarding/shared';
import {
  ASSISTANT_FAILURE_RESPONSE,
  UNSUPPORTED_INFORMATION_RESPONSE as referral,
  UNSUPPORTED_SERVICE_RESPONSE,
  UNSUPPORTED_UNKNOWN_RESPONSE,
} from '../../../lib/assistantResponsePolicy';
import { createPrismaClient } from '../../infrastructure/prisma/prismaClient';
import { PrismaSessionRepository } from '../../postgresSessionRepository';
import { withMigratedDatabase } from '../../testing/migratedDatabase';
import { WORKFLOW_VERSION, type WorkflowOutput } from './ragWorkflow.contracts';
import { buildPlan, makeChoice, setGoal } from './ragWorkflow.planning';
import { refineInput, sha256 } from './ragWorkflow.refinement';
import { PrismaRagWorkflowRepository } from './ragWorkflow.repository';
import type { RagWorkflowRuntime } from './ragWorkflow.runtime';
import { RagWorkflowService } from './ragWorkflow.service';

// Same two unsupported replies as the session history regression.
const question = 'How much paid study leave does our company offer each year?';
const allowance = 'Employees receive 17 days of paid study leave each year.';
const procedure =
  'Upload form SL-42 in the staff portal and send it to the department lead for approval.';

void test('workflow history delivery from migrated Prisma storage', async (t) => {
  await withMigratedDatabase(async (connectionString) => {
    const db = createPrismaClient({ connectionString, max: 1, ssl: false });
    try {
      const owner = await db.user.create({
        data: { email: 'history@example.invalid', displayName: 'History' },
        select: { id: true },
      });
      const sessions = new PrismaSessionRepository(db);
      const { id: sessionId } = await sessions.create({}, owner.id);
      const repository = new PrismaRagWorkflowRepository(db);
      const options = {
        enabled: true,
        sessions,
        repository,
        // Neither history route may start an engine or request a new answer.
        runtime: {} as RagWorkflowRuntime,
        resolveAccessScopes: async () => ['staff'],
      };
      const service = new RagWorkflowService(options);
      async function save(message: string, summary: string, evidenceRefs: string[] = []) {
        const runId = randomUUID();
        const clientRequestId = randomUUID();
        const input = { message, sessionId, clientRequestId, webSearchEnabled: false };
        const refined = refineInput(input, {});
        // Retrieved candidates are not citations. Only the final answer's references count.
        const candidates = [
          { id: 'policy', title: 'Guide', sourceType: 'knowledge_base' as const },
        ];
        const plan = buildPlan(
          refined,
          setGoal(refined),
          candidates,
          makeChoice(refined, candidates),
        );
        const now = new Date().toISOString();
        // The v1 result predates the optional completedPhases and retries fields.
        const result: WorkflowOutput = {
          runId,
          status: 'completed',
          summary,
          refined,
          plan,
          completedPhaseIds: [plan.phases[0]!.phaseId],
          evidenceRefs,
          corrections: 0,
        };
        await repository.create({
          id: runId,
          workflowVersion: WORKFLOW_VERSION,
          ownerId: owner.id,
          sessionId,
          clientRequestId,
          requestInput: input,
          refinement: refined,
          plan,
          planRevision: 0,
          status: 'completed',
          currentPartition: 'complete',
          result,
          createdAt: now,
          updatedAt: now,
          completedAt: now,
        });
        const stored = () => repository.get(runId, owner.id, sessionId);
        const get = () => service.get(sessionId, runId, owner);
        const replay = (repeatedMessage = 'Hello') =>
          service.start(sessionId, { message: repeatedMessage, clientRequestId }, owner, 'replay');
        return { stored, get, replay, result };
      }

      await t.test(
        'versioned citations require a fresh, exact, authorized lookup on each read',
        async () => {
          const id = 'v1:rag:paragraph';
          const saved = await save(question, allowance, [id]);
          const { runId } = saved.result;
          const current: SourceProvenance = {
            id,
            title: 'Guide',
            excerpt: allowance,
            sourceType: 'knowledge_base',
            metadata: {
              sourceVersionId: 'v1',
              logicalChunkId: 'rag:paragraph',
              accessScope: 'staff',
            },
          };
          let resolved: SourceProvenance | null = current;
          let reads = 0;
          const guarded = new RagWorkflowService({
            ...options,
            resolveIndexedSource: async (key: string, scopes: string[]) => {
              reads++;
              assert.equal(key, id);
              assert.deepEqual(scopes, ['staff']);
              return resolved;
            },
          });
          const view = () => guarded.get(sessionId, runId, owner);
          const denied = { code: 'FORBIDDEN' };
          await assert.rejects(saved.get(), denied);
          assert.ok((await view()).result?.summary === allowance);
          assert.equal(reads, 1);
          await assert.rejects(guarded.get(sessionId, runId, { id: randomUUID() }), {
            code: 'NOT_FOUND',
          });
          assert.equal(reads, 1);
          for (const changed of [
            null,
            { ...current, id: 'v1:rag:other' },
            { ...current, metadata: { ...current.metadata, accessScope: 'other' } },
            { ...current, metadata: { ...current.metadata, sourceVersionId: 'v2' } },
            { ...current, metadata: { ...current.metadata, sourceVersionId: undefined } },
            { ...current, metadata: { ...current.metadata, logicalChunkId: 'rag:other' } },
            { ...current, sourceType: 'web' as const },
          ]) {
            resolved = changed;
            await assert.rejects(view(), denied);
          }
          resolved = current;
          assert.ok((await view()).result?.summary === allowance);
          const problem = new RagWorkflowService({
            ...options,
            resolveIndexedSource: async () => {
              throw new Error('PRIVATE_RESOLVER');
            },
          });
          await assert.rejects(problem.events(sessionId, runId, owner), denied);
          assert.deepEqual(await repository.listAudit(runId), []);
        },
      );

      await t.test(
        'old snapshot IDs and per-phase references remain protected without looking up unrelated candidates',
        async () => {
          const id = 'rag:legacy';
          const { result } = await save(question, allowance, ['policy']);
          let lookups = 0;
          let active = true;
          const service = new RagWorkflowService({
            ...options,
            resolveIndexedSource: async (key: string) => {
              lookups++;
              assert.equal(key, id);
              return active ? { id, title: 'Guide', excerpt: allowance } : null;
            },
          });
          const get = () => service.get(sessionId, result.runId, owner);
          result.plan.contextAssessment.evidenceRefs = ['rag:unused'];
          await repository.update(result.runId, { result });
          await get();
          assert.equal(lookups, 0);
          const phaseId = result.completedPhaseIds[0]!;
          result.completedPhases = [
            {
              phaseId,
              phaseRevision: 0,
              idempotencyKey: 'phase-0',
              outputHash: sha256(allowance),
              summary: allowance,
              accessScopes: ['staff'],
              evidenceRefs: [id],
            },
          ];
          await repository.update(result.runId, { result });
          await get();
          assert.equal(lookups, 1);
          result.evidenceRefs = [id];
          await repository.update(result.runId, { result });
          await get();
          assert.equal(lookups, 2);
          active = false;
          await assert.rejects(get(), { code: 'FORBIDDEN' });
          assert.equal(lookups, 3);
        },
      );

      for (const [name, prompt, claim] of [
        ['allowance', question, allowance],
        ['procedure', 'How do we apply for study leave at our company?', procedure],
      ] as const) {
        await t.test(
          `get and duplicate start hide a saved uncited ${name} without rewriting it`,
          async () => {
            const { get, replay, stored, result } = await save(prompt, claim);
            const before = await stored();
            assert.deepEqual(before?.result, result);
            const views = [await get(), await replay()];
            for (const view of views) {
              assert.equal(view.runId, result.runId);
              assert.equal(view.status, 'completed');
              assert.equal(view.result?.summary, referral);
              assert.deepEqual(view.result?.evidenceRefs, []);
            }
            assert.doesNotMatch(JSON.stringify(views), /17 days|SL-42/);
            assert.deepEqual(await stored(), before);
            assert.deepEqual(await repository.listAudit(result.runId), []);
          },
        );
      }

      await t.test(
        'uses the saved request when refinement lacks a question and never the replay body',
        async () => {
          const saved = await save(question, procedure);
          saved.result.refined.canonicalRequest = '';
          await repository.update(saved.result.runId, { result: saved.result });
          assert.equal((await saved.replay()).result?.summary, referral);

          const general = await save('What is a leap year?', 'A leap year has 366 days.');
          const replay = await general.replay(question);
          assert.equal(replay.result?.summary, general.result.summary);
        },
      );

      await t.test(
        'keeps cited paragraphs, clarification, general replies and application copy',
        async () => {
          for (const summary of [
            'Which office are you in?',
            ASSISTANT_FAILURE_RESPONSE,
            referral,
            UNSUPPORTED_SERVICE_RESPONSE,
            UNSUPPORTED_UNKNOWN_RESPONSE,
          ]) {
            const saved = await save(question, summary);
            assert.equal((await saved.get()).result?.summary, summary);
          }
          const greeting = await save('Good morning', 'Good morning! What can I help with?');
          assert.equal((await greeting.get()).result?.summary, greeting.result.summary);
          const draft = await save(
            'Draft a note asking our company for study leave.',
            'Dear HR, I would like to request 17 days off.',
          );
          assert.equal((await draft.get()).result?.summary, draft.result.summary);
          const cited = await save(
            question,
            'Read the leave policy.\n\nCheck the eligibility table.',
            ['policy', 'table'],
          );
          const view = await cited.get();
          assert.equal(view.result?.summary, cited.result.summary);
          assert.deepEqual(view.result?.evidenceRefs, cited.result.evidenceRefs);
        },
      );

      await t.test(
        'a resumed cited phase cannot lend its evidence to an earlier uncited phase',
        async () => {
          const supported = 'Check the leave policy.';
          const { get, result, stored } = await save(question, allowance + '\n\n' + supported, [
            'policy',
          ]);
          const previous = result.plan.phases[0]!;
          result.plan.phases.push({
            ...previous,
            phaseId: 'additional-read',
            dependsOn: [previous.phaseId],
          });
          result.plan.planHash = sha256(JSON.stringify({ ...result.plan, planHash: undefined }));
          result.completedPhaseIds = result.plan.phases.map((phase) => phase.phaseId);
          result.completedPhases = result.completedPhaseIds.map((phaseId, index) => {
            const output = {
              summary: index ? supported : allowance,
              evidenceRefs: index ? ['policy'] : [],
            };
            return {
              ...output,
              phaseId,
              phaseRevision: 0,
              idempotencyKey: `${result.runId}:${phaseId}:0`,
              outputHash: sha256(JSON.stringify(output)),
              accessScopes: ['staff'],
            };
          });
          await repository.update(result.runId, { plan: result.plan, result });
          const before = await stored();
          const view = await get();
          assert.equal(view.result?.summary, referral + '\n\n' + supported);
          assert.deepEqual(view.result?.evidenceRefs, ['policy']);
          assert.deepEqual(await stored(), before);
        },
      );
    } finally {
      await db.$disconnect();
    }
  });
});
