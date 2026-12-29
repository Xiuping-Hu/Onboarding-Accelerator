import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrismaClient } from './infrastructure/prisma/prismaClient';
import { PrismaKnowledgeMapRepository } from './knowledgeMapService';
import { withMigratedDatabase } from './testing/migratedDatabase';

void test('configured audiences cap current account grants and never grant an entire deployment', async () => {
  await withMigratedDatabase(async (connectionString) => {
    const db = createPrismaClient({ connectionString, max: 2 });
    try {
      const account = await db.user.create({
        data: {
          email: 'learner@example.invalid',
          displayName: 'Learner',
          microsoftTenantId: 'north',
          microsoftObjectId: 'a1',
        },
      });
      const accountId = account.id;
      const access = new PrismaKnowledgeMapRepository(db, [
        'all_users',
        'north-hr',
        'south-hr',
        'past',
        'future',
      ]);
      const restricted = new PrismaKnowledgeMapRepository(db, ['north-hr']);
      assert.deepEqual(await access.accessScopesFor(accountId), ['all_users']);
      assert.deepEqual(await restricted.accessScopesFor(accountId), []);
      await db.knowledgeAudienceMembership.createMany({
        data: [
          { accountId, accessScope: 'north-hr', tenantId: 'north' },
          { accountId, accessScope: 'south-hr', tenantId: 'south' },
          { accountId, accessScope: 'past', validUntil: new Date(Date.now() - 60000) },
          { accountId, accessScope: 'future', validFrom: new Date(Date.now() + 60000) },
          { accountId, accessScope: 'not-configured' },
        ],
      });
      assert.deepEqual(await access.accessScopesFor(accountId), ['north-hr']);
      await db.knowledgeAudienceMembership.deleteMany({
        where: { accountId, accessScope: 'north-hr' },
      });
      assert.deepEqual(await restricted.accessScopesFor(accountId), []);
      assert.deepEqual(await access.accessScopesFor(accountId), []);
      await db.knowledgeAudienceMembership.deleteMany({ where: { accountId } });
      assert.deepEqual(await access.accessScopesFor(accountId), ['all_users']);
      await db.knowledgeAudienceMembership.create({ data: { accountId, accessScope: 'north-hr' } });
      assert.deepEqual(await access.accessScopesFor(accountId), ['north-hr']);
      await db.user.update({ where: { id: accountId }, data: { isActive: false } });
      assert.deepEqual(await access.accessScopesFor(accountId), []);
    } finally {
      await db.$disconnect();
    }
  });
});
