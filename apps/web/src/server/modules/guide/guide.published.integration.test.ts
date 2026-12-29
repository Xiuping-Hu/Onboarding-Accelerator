import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPrismaClient } from '../../infrastructure/prisma/prismaClient';
import { KnowledgeMapNotFoundError, PrismaKnowledgeMapRepository } from '../../knowledgeMapService';
import { PrismaSessionRepository } from '../../postgresSessionRepository';
import { SessionNotFoundError } from '../../sessionRepository';
import { withMigratedDatabase } from '../../testing/migratedDatabase';
import { KnowledgeMapService } from '../knowledge-maps/knowledgeMap.application.service';
import { GuideFeedbackBodySchema } from './guide.dto';
import { GuideService } from './guide.service';

void test('published guide reads and feedback follow the authorized version without saving the projection', async (t) => {
  await withMigratedDatabase(async (connectionString) => {
    const db = createPrismaClient({ connectionString, max: 1, ssl: false });
    try {
      const { id: owner } = await db.user.create({
        data: { email: 'guide@example.invalid', displayName: 'Guide owner' },
      });
      await db.knowledgeAudienceMembership.createMany({
        data: ['all_users', 'staff'].map((accessScope) => ({ accountId: owner, accessScope })),
      });
      const sessions = new PrismaSessionRepository(db);
      const session = await sessions.create({}, owner);
      const repository = new PrismaKnowledgeMapRepository(db, ['all_users', 'staff']);
      const maps = new KnowledgeMapService(repository);
      const service = new GuideService(sessions, maps);
      const mapId = randomUUID();
      await db.knowledgeMap.create({
        data: { id: mapId, slug: 'access', title: 'Access', defaultAccessScope: 'staff' },
      });
      const publish = async (versionNumber: number) => {
        const versionId = randomUUID();
        const nodeId = randomUUID();
        const hidden = randomUUID();
        await db.knowledgeMapVersion.create({
          data: { id: versionId, mapId, versionNumber, status: 'published', createdBy: owner },
        });
        await db.knowledgeMapNode.createMany({
          data: [
            {
              id: nodeId,
              mapVersionId: versionId,
              stableKey: 'access',
              kind: 'resource',
              title: 'Access ' + versionNumber,
              summary: 'Staff guide',
              accessScope: 'all_users',
            },
            {
              id: hidden,
              mapVersionId: versionId,
              stableKey: 'hidden',
              kind: 'resource',
              title: 'Access hidden',
              summary: 'Restricted',
              accessScope: 'restricted',
            },
          ],
        });
        await db.knowledgeMap.update({
          where: { id: mapId },
          data: { currentVersionId: versionId },
        });
        return { nodeId, versionId, hidden };
      };
      const feedback = (nodeId: string, userId = owner) =>
        service.submitFeedback(session.id, { nodeId, category: 'stale' }, userId);
      const report = (body: object) =>
        service.submitFeedback(
          session.id,
          GuideFeedbackBodySchema.parse({ category: 'missing', ...body }),
          owner,
        );
      const first = await publish(1);
      const root = await service.generateRoot(session.id, {}, owner);
      assert.deepEqual(root.rootNodeIds, [first.nodeId]);
      assert.equal(root.session.guide.knowledgeMapVersionId, first.versionId);
      assert.deepEqual(await sessions.get(session.id, owner), session);
      await t.test('new sessions can follow the root without a stored version', async () => {
        const detail = await service.getNodeDetail(session.id, first.nodeId, owner);
        const matches = await service.search(session.id, 'access', owner);
        const submitted = await feedback(first.nodeId);
        assert.deepEqual(
          {
            detail: detail.enabled && detail.value.id === first.nodeId,
            matches: matches.enabled && matches.value.map((node) => node.id),
            feedback: submitted.enabled,
          },
          { detail: true, matches: [first.nodeId], feedback: true },
        );
        assert.deepEqual(await sessions.get(session.id, owner), session);
        const stranger = randomUUID();
        await assert.rejects(
          service.getNodeDetail(session.id, first.nodeId, stranger),
          SessionNotFoundError,
        );
        await assert.rejects(service.search(session.id, 'access', stranger), SessionNotFoundError);
        await assert.rejects(feedback(first.nodeId, stranger), SessionNotFoundError);
        assert.equal((await report({})).enabled, false);
        assert.equal((await report({ mapVersionId: first.versionId })).enabled, true);
      });

      // A legacy session retained a projection. The old version is still marked
      // published, and nodes in both versions deliberately have the same stable key.
      const messageId = randomUUID();
      const stored = await sessions.save(
        {
          ...root.session,
          chatHistory: [
            {
              id: messageId,
              role: 'user',
              content: 'What is this?',
              createdAt: session.createdAt,
              guideNodeIds: [first.nodeId],
            },
          ],
        },
        owner,
      );
      assert.equal((await report({ messageId })).enabled, true);
      assert.equal((await report({})).enabled, true);
      await t.test(
        'changes committed after the service check cannot authorize a stale insert',
        async () => {
          const previous = repository.submitFeedback.bind(repository);
          const before = await db.knowledgeMapFeedback.count();
          const accepted: string[] = [];
          // Interleave a real committed change between GuideService validating the
          // target and Prisma running the write, without relying on a timer.
          const race = async (
            name: string,
            body: object,
            change: () => Promise<unknown>,
            restore: () => Promise<unknown>,
          ) => {
            let reachedRepository = false;
            repository.submitFeedback = async (...args) => {
              reachedRepository = true;
              await change();
              return previous(...args);
            };
            try {
              if ((await report(body)).enabled) accepted.push(name);
              assert.ok(reachedRepository, name);
            } finally {
              repository.submitFeedback = previous;
              await restore();
            }
          };
          const target = { nodeId: first.nodeId };
          const publication = (currentVersionId: string | null) => () =>
            db.knowledgeMap.update({ where: { id: mapId }, data: { currentVersionId } });
          const status = (status: string) => () =>
            db.knowledgeMapVersion.update({ where: { id: first.versionId }, data: { status } });
          const active = (isActive: boolean) => () =>
            db.user.update({ where: { id: owner }, data: { isActive } });
          const scope = (accessScope: string) => () =>
            db.knowledgeMapNode.update({ where: { id: first.nodeId }, data: { accessScope } });
          const membership =
            (validUntil: Date | null, tenantId: string | null = null) =>
            () =>
              db.knowledgeAudienceMembership.updateMany({
                where: { accountId: owner, accessScope: 'staff' },
                data: { validUntil, tenantId },
              });
          const reassign = (ownerId: string) => () =>
            db.onboardingSession.update({ where: { id: session.id }, data: { ownerId } });
          const replacement = await db.knowledgeMapVersion.create({
            data: {
              id: randomUUID(),
              mapId,
              versionNumber: 3,
              status: 'published',
              createdBy: owner,
            },
          });
          await race('replaced', target, publication(replacement.id), publication(first.versionId));
          await race('unpublished', target, publication(null), publication(first.versionId));
          await race('archived', target, status('archived'), status('published'));
          await race('inactive', target, active(false), active(true));
          await race(
            'expired grant',
            { mapVersionId: first.versionId },
            membership(new Date(0)),
            membership(null),
          );
          await race('tenant changed', target, membership(null, 'other'), membership(null));
          await race('hidden node', target, scope('restricted'), scope('all_users'));
          await race(
            'hidden message reference',
            { messageId },
            scope('restricted'),
            scope('all_users'),
          );
          await race('reassigned session', target, reassign(randomUUID()), reassign(owner));
          await race(
            'edited message',
            { messageId },
            () =>
              db.onboardingSession.update({
                where: { id: session.id },
                data: { revision: { increment: 1 }, chatHistory: [] },
              }),
            () =>
              db.onboardingSession.update({
                where: { id: session.id },
                data: {
                  revision: stored.revision,
                  chatHistory: JSON.parse(JSON.stringify(stored.chatHistory)),
                },
              }),
          );
          assert.deepEqual(accepted, []);
          assert.equal(await db.knowledgeMapFeedback.count(), before);
        },
      );
      const next = await publish(2);
      await t.test(
        'an older projection cannot select the version for reads or feedback',
        async () => {
          const newFeedback = await feedback(next.nodeId);
          assert.equal(newFeedback.enabled, true);
          const saved = await db.knowledgeMapFeedback.findFirst({ where: { nodeId: next.nodeId } });
          assert.equal(saved?.mapVersionId, next.versionId);
          const newer = await service.search(session.id, 'access', owner);
          assert.deepEqual(newer.enabled && newer.value.map((node) => node.id), [next.nodeId]);
          assert.equal(
            (await service.getNodeDetail(session.id, first.nodeId, owner)).enabled,
            false,
          );
          assert.equal((await service.getNodeDetail(session.id, next.nodeId, owner)).enabled, true);
          assert.equal(
            (await service.getNodeDetail(session.id, next.hidden, owner)).enabled,
            false,
          );
          assert.equal((await feedback(first.nodeId)).enabled, false);
          assert.equal((await feedback(next.hidden)).enabled, false);
          assert.equal(
            (await report({ nodeId: next.nodeId, mapVersionId: first.versionId })).enabled,
            false,
          );
          assert.equal((await report({ messageId })).enabled, false);
          assert.equal(
            (await report({ messageId: randomUUID(), nodeId: next.nodeId })).enabled,
            false,
          );
          assert.equal((await report({})).enabled, false);
        },
      );

      // Losing the map-level scope must also hide nodes with a broader node-level grant.
      await db.knowledgeAudienceMembership.deleteMany({
        where: { accountId: owner, accessScope: 'staff' },
      });
      assert.deepEqual(await maps.accessScopesFor(owner), ['all_users']);
      await t.test(
        'revoked map grants block saved nodes even if their own scope remains',
        async () => {
          const revoked = await service.generateRoot(session.id, {}, owner);
          assert.deepEqual(revoked.rootNodeIds, []);
          assert.deepEqual(revoked.session.guide.nodes, {});
          assert.equal(revoked.session.guide.knowledgeMapVersionId, undefined);
          assert.equal(
            (await service.getNodeDetail(session.id, first.nodeId, owner)).enabled,
            false,
          );
          assert.deepEqual(await service.search(session.id, 'access', owner), {
            enabled: true,
            value: [],
          });
          assert.equal((await feedback(next.nodeId)).enabled, false);
          assert.deepEqual(await sessions.get(session.id, owner), stored);
        },
      );
      const rows = await db.knowledgeMapFeedback.findMany({
        select: { mapVersionId: true, nodeId: true, createdBy: true, messageId: true },
      });
      assert.equal(rows.length, 5);
      assert.equal(rows.find((row) => row.messageId === messageId)?.mapVersionId, first.versionId);
      assert.deepEqual(
        rows.filter((row) => !row.messageId && !row.nodeId).map((row) => row.mapVersionId),
        [first.versionId, first.versionId],
      );
      for (const { nodeId, versionId } of [first, next]) {
        assert.deepEqual(
          rows.find((row) => row.nodeId === nodeId),
          {
            mapVersionId: versionId,
            nodeId,
            createdBy: owner,
            messageId: null,
          },
        );
      }
      await t.test(
        'direct writes preserve default audience rules and reject cross-version nodes',
        async () => {
          await db.knowledgeMap.update({
            where: { id: mapId },
            data: { defaultAccessScope: 'all_users' },
          });
          await db.knowledgeAudienceMembership.deleteMany({ where: { accountId: owner } });
          const input = { mapVersionId: next.versionId, nodeId: next.nodeId, category: 'other' };
          await repository.submitFeedback(input, owner);
          await assert.rejects(
            repository.submitFeedback({ ...input, nodeId: first.nodeId }, owner),
            KnowledgeMapNotFoundError,
          );
          const before = await db.knowledgeMapFeedback.count();
          for (const grant of [
            { accessScope: 'disabled' },
            { accessScope: 'staff', tenantId: 'foreign' },
          ]) {
            await db.knowledgeAudienceMembership.create({ data: { accountId: owner, ...grant } });
            assert.deepEqual(await maps.accessScopesFor(owner), []);
            await assert.rejects(
              repository.submitFeedback(input, owner),
              KnowledgeMapNotFoundError,
            );
            await db.knowledgeAudienceMembership.deleteMany({ where: { accountId: owner } });
          }
          assert.equal(await db.knowledgeMapFeedback.count(), before);
        },
      );
    } finally {
      await db.$disconnect();
    }
  });
});
