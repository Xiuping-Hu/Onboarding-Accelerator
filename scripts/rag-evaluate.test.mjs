import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

function replay(input) {
  const args = ['--import', 'tsx', 'scripts/rag-evaluate.ts'];
  if (input !== undefined) args.push('--stdin');
  return spawnSync(process.execPath, args, {
    cwd: new URL('../', import.meta.url),
    input,
    encoding: 'utf8',
  });
}

test('replay uses actual seed rankings and keeps questions and answers out of the report', () => {
  const item = {
    id: 'two-part',
    input: { question: 'Engineering setup and benefits' },
    expectedOutput: 'A private answer that must stay local',
    metadata: { expectedIds: 'benefits,engineering-setup' },
  };
  const missing = {
    ...item,
    id: 'absent',
    input: { question: 'Passport renewal' },
    metadata: { expectedIds: 'travel-policy' },
  };
  const result = replay([item, missing].map((record) => JSON.stringify(record)).join('\r\n'));
  assert.equal(result.status, 0, result.stderr);
  const ids = ['welcome', 'benefits', 'first-week', 'product-context', 'engineering-setup'];
  assert.deepEqual(JSON.parse(result.stdout), [
    {
      id: 'two-part',
      expectedIds: ['benefits', 'engineering-setup'],
      rankedIds: ['engineering-setup', 'benefits'],
      indexedIds: ids,
    },
    { id: 'absent', expectedIds: ['travel-policy'], rankedIds: [], indexedIds: ids },
  ]);
});

test('the bundled questions exercise paraphrases, multiple requests and unsupported queries', () => {
  const result = replay();
  assert.equal(result.status, 0, result.stderr);
  const rows = JSON.parse(result.stdout);
  assert.equal(rows.find((row) => row.id === 'hr-short').rankedIds[0], 'benefits');
  assert.equal(rows.find((row) => row.id === 'hr-full').rankedIds[0], 'benefits');
  assert.ok(rows.some((row) => row.expectedIds.length > 1));
  assert.ok(rows.some((row) => row.expectedIds.length === 0 && row.rankedIds.length === 0));
});

test('malformed input fails without emitting a partial report or the original data', () => {
  const result = replay(
    '{"id":"ok","input":{"question":"setup"},"expectedOutput":"ok","metadata":{"expectedIds":"engineering-setup"}}\n' +
      '{"id":"private-value","metadata":{"expectedIds":"bad,"}}',
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /line 2/);
  assert.doesNotMatch(result.stderr, /private-value/);
  assert.equal(result.stdout, '');
});
