import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { createRagIngestionCronController } from '../rag-ingestion/ragIngestionCron.controller';
import { createSystemController } from './system.controller';
import { SystemService } from './system.service';

void test('health identifies only the effective profile and keeps the original body', async (t) => {
  const saved = process.env;
  t.after(() => {
    process.env = saved;
  });
  const controller = createSystemController(
    new SystemService({ startedAt: 'test', requestsTotal: 0, responsesTotal: 0 }),
  );
  const request = new NextRequest('https://example.invalid/health');
  for (const profile of ['hobby', 'standard']) {
    process.env = { DEPLOYMENT_PROFILE: profile };
    const result = await controller.health({ request, params: {}, requestId: 'health' });
    assert.equal(result.kind, 'json');
    assert.deepEqual(result.body, { status: 'ok', service: 'onboarding-web' });
    assert.equal(result.headers?.['x-deployment-profile'], profile);
  }
});

void test('existing-index cron authenticates before skipping and never needs a database', async (t) => {
  const saved = process.env;
  t.after(() => {
    process.env = saved;
  });
  process.env = {
    DEPLOYMENT_PROFILE: 'hobby',
    HOBBY_EXISTING_INDEX_ONLY: 'true',
    CRON_SECRET: 'test-only',
  };
  const cron = createRagIngestionCronController();
  const call = (authorization: string) =>
    cron.run({
      request: new NextRequest('https://example.invalid/api/internal/rag/cron', {
        headers: { authorization },
      }),
      params: {},
      requestId: 'cron',
    });
  assert.equal((await call('')).status, 401);
  const result = await call('Bearer test-only');
  assert.equal(result.kind, 'json');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, skipped: 'existing_index_only' });
});
