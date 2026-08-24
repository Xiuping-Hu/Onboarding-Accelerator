import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { AppError } from '../../core/errors/appError';
import { NoopLogService } from '../../logService';
import { createLogController } from './log.controller';
import { LogQueryService } from './log.service';

void test('rejects authenticated members from recent and summary log queries', async () => {
  const controller = createLogController(new LogQueryService(new NoopLogService()));
  const member = {
    request: new NextRequest('http://localhost/api/logs/recent?limit=10'),
    params: {},
    requestId: 'request-1',
    user: { id: 'member-1', role: 'user' },
  };

  for (const query of [controller.recent, controller.summary]) {
    await assert.rejects(
      async () => query(member),
      (error: unknown) => error instanceof AppError && error.status === 403,
    );
  }
});

void test('allows administrators to query recent logs and the summary', async () => {
  const controller = createLogController(new LogQueryService(new NoopLogService()));
  const admin = {
    request: new NextRequest('http://localhost/api/logs/recent?limit=10'),
    params: {},
    requestId: 'request-1',
    user: { id: 'admin-1', role: 'admin' },
  };

  const recent = await controller.recent(admin);
  const summary = await controller.summary(admin);

  assert.equal(recent.status, 200);
  assert.equal(summary.status, 200);
});
