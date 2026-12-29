import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { measureChatTiming } from './chat-stream-timing.mjs';

test('both formats wait for the same save, only SSE delivers status and a heartbeat first', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network'));
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  let finished = false;
  const pending = measureChatTiming().finally(() => {
    finished = true;
  });
  await setImmediate();
  t.mock.timers.tick(14_999);
  await setImmediate();
  assert.equal(finished, false);
  // Cross the real producer's 15 s interval, then drive the SDK's bounded polling delays.
  t.mock.timers.tick(1);
  for (let i = 0; i < 20 && !finished; i++) {
    await setImmediate();
    t.mock.timers.tick(250);
  }
  const result = await pending;
  const { sse, json } = result;
  assert.equal(result.mode, 'synthetic-in-memory');
  assert.deepEqual(sse.order, ['status', 'heartbeat', 'saved', 'message', 'confirmed']);
  assert.deepEqual(json.order, ['saved', 'json', 'confirmed']);
  assert.equal(sse.firstFeedbackMs, 0);
  assert.equal(sse.heartbeatMs, 15_000);
  assert.equal(json.heartbeatMs, null);
  assert.equal(json.firstFeedbackMs, json.terminalMs);
  for (const row of [sse, json]) {
    assert.equal(row.savedMs, 15_000);
    assert.ok(Number.isFinite(row.firstFeedbackMs) && row.firstFeedbackMs >= 0);
    assert.ok(Number.isFinite(row.terminalMs) && row.terminalMs >= row.savedMs);
    assert.equal(row.posts, 1);
    assert.equal(row.reads, 0);
    assert.equal(row.saves, 1);
  }
  assert.deepEqual(result.recovery, {
    lostFinal: { posts: 1, reads: 1, saves: 1, confirmed: true },
    timeoutBeforeSave: { posts: 1, reads: 2, saves: 1, confirmed: true },
    missingSave: { posts: 1, reads: 4, saves: 0, confirmed: false },
  });
  assert.equal(network.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(result), /fixture|handbook|\/api\/|[0-9a-f]{8}-[0-9a-f]{4}/i);
});

test('a missing heartbeat times out without reporting success', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'setInterval', () => undefined);
  const failed = assert.rejects(measureChatTiming(), /deadline/i);
  await setImmediate();
  t.mock.timers.tick(31_000);
  await failed;
});

test('the fixed scenario refuses arbitrary arguments without echoing input', () => {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('./chat-stream-timing.mjs', import.meta.url)),
      '--url',
      'private-marker',
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /private-marker/);
});
