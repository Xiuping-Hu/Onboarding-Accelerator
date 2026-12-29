import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@/generated/prisma/client';
import type { PrismaDatabase } from './infrastructure/prisma/prismaTypes';
import { reserveHobbyAction } from './hobbyBudget';

const originalEnv = process.env;
const db = new PGlite();
function replica() {
  return {
    async $queryRaw(query: Prisma.Sql) {
      return (await db.query(query.text, query.values)).rows;
    },
  } as unknown as PrismaDatabase;
}

before(async () => {
  const migration = new URL(
    '../../../../prisma/migrations/0013_hobby_usage/migration.sql',
    import.meta.url,
  );
  await db.exec(await readFile(migration, 'utf8'));
});
beforeEach(async () => {
  process.env = {
    NODE_ENV: 'test',
    DEPLOYMENT_PROFILE: 'hobby',
    HOBBY_DAILY_ACTIONS: '20',
    HOBBY_MONTHLY_ACTIONS: '20',
  };
  await db.exec('TRUNCATE hobby_usage');
});
afterEach(() => {
  process.env = originalEnv;
});
after(async () => {
  await db.close();
});

void test('a single shared limit admits exactly 19 of 25 competing actions at the 95% cutoff', async () => {
  const decisions = await Promise.all(
    Array.from({ length: 25 }, () => reserveHobbyAction(replica(), 'interactive')),
  );
  assert.equal(decisions.filter((d) => d?.allowed).length, 19);
  for (const d of decisions.filter((d) => !d?.allowed)) assert.equal(d?.state, 'paused');
  assert.deepEqual((await db.query('SELECT monthly_count, daily_count FROM hobby_usage')).rows, [
    { monthly_count: 19, daily_count: 19 },
  ]);
});

void test('70% warns and 85% defers background work without spending the remaining interactive allowance', async () => {
  for (let i = 0; i < 13; i++) await reserveHobbyAction(replica(), 'interactive');
  assert.equal((await reserveHobbyAction(replica(), 'interactive'))?.state, 'warning');
  for (let i = 0; i < 3; i++) await reserveHobbyAction(replica(), 'interactive');
  const deferred = await reserveHobbyAction(replica(), 'background');
  assert.equal(deferred?.allowed, false);
  assert.equal(deferred?.state, 'limited');
  assert.equal((await reserveHobbyAction(replica(), 'interactive'))?.allowed, true);
  assert.equal((await reserveHobbyAction(replica(), 'interactive'))?.allowed, true);
  assert.equal((await reserveHobbyAction(replica(), 'interactive'))?.allowed, false);
});

void test('changing the UTC day replenishes only the daily limit, changing the month starts a fresh row', async () => {
  await reserveHobbyAction(replica(), 'interactive');
  await db.exec('UPDATE hobby_usage SET daily_count=19, monthly_count=18, usage_day=usage_day-1');
  assert.equal((await reserveHobbyAction(replica(), 'interactive'))?.allowed, true);
  assert.deepEqual((await db.query('SELECT monthly_count, daily_count FROM hobby_usage')).rows, [
    { monthly_count: 19, daily_count: 1 },
  ]);
  assert.equal((await reserveHobbyAction(replica(), 'interactive'))?.allowed, false);
  await db.exec("UPDATE hobby_usage SET usage_month=(usage_month - interval '1 month')::date");
  assert.equal((await reserveHobbyAction(replica(), 'interactive'))?.state, 'normal');
});

void test('the daily cap stops requests even when the monthly budget has room', async () => {
  process.env.HOBBY_DAILY_ACTIONS = '2';
  for (let i = 0; i < 2; i++) await reserveHobbyAction(replica(), 'interactive');
  assert.equal((await reserveHobbyAction(replica(), 'interactive'))?.allowed, false);
});

void test('missing database, broken meters and invalid limits fail closed only in Hobby', async () => {
  assert.equal((await reserveHobbyAction(undefined, 'interactive'))?.state, 'unavailable');
  const broken = {
    $queryRaw: async () => {
      throw new Error('offline');
    },
  } as unknown as PrismaDatabase;
  assert.equal((await reserveHobbyAction(broken, 'interactive'))?.allowed, false);
  for (const value of ['0', '-1', '1.2', '', '1e2', 'NaN', '999999999999999']) {
    process.env.HOBBY_DAILY_ACTIONS = value;
    assert.equal((await reserveHobbyAction(replica(), 'interactive'))?.state, 'unavailable');
  }
  process.env.DEPLOYMENT_PROFILE = 'standard';
  assert.equal(await reserveHobbyAction(undefined, 'interactive'), null);
  assert.deepEqual((await db.query('SELECT * FROM hobby_usage')).rows, []);
});

void test('operator-reported team usage is a floor, never a way to reset a database limit', async () => {
  process.env.HOBBY_USAGE_PERCENT = '85';
  assert.equal((await reserveHobbyAction(undefined, 'background'))?.state, 'limited');
  assert.equal((await reserveHobbyAction(replica(), 'interactive'))?.allowed, true);
  process.env.HOBBY_USAGE_PERCENT = '100';
  assert.equal((await reserveHobbyAction(undefined, 'interactive'))?.state, 'paused');
  process.env.HOBBY_USAGE_PERCENT = 'bogus';
  assert.equal((await reserveHobbyAction(replica(), 'interactive'))?.allowed, false);
});
