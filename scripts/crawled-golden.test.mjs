import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

function run(...args) {
  return spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('tsx/cli')),
      '--tsconfig',
      'scripts/tsconfig.json',
      'scripts/crawled-golden.ts',
      ...args,
    ],
    { cwd: new URL('../', import.meta.url), timeout: 90000, encoding: 'utf8' },
  );
}

test('two fresh crawls produce the same pinned evidence and check all retrieval and refusal cases', () => {
  const exported = run('--jsonl');
  assert.equal(exported.status, 0, exported.error?.message ?? exported.stderr);
  const rows = exported.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.equal(rows.length, 26);
  assert.equal(byId.size, rows.length);
  const hits = rows.filter((row) => row.expect === 'hit');
  assert.equal(new Set(hits.map((row) => row.sourceId)).size, 5);
  assert.equal(new Set(hits.map((row) => row.manifestHash)).size, 6);
  assert.equal(new Set(hits.map((row) => row.logicalChunkId)).size, 16);
  for (const row of hits) {
    assert.match(row.manifestHash, /^[a-f0-9]{64}$/);
    assert.match(row.logicalChunkId, /^rag:/);
    assert.ok(row.answer && row.question && row.sectionKey);
  }
  const bicycle = byId.get('bicycle');
  const visitor = byId.get('visitor');
  assert.equal(bicycle.sourceId, visitor.sourceId);
  assert.equal(bicycle.manifestHash, visitor.manifestHash);
  assert.deepEqual([bicycle.sectionKey, visitor.sectionKey], ['collection-0', 'collection-1']);
  assert.deepEqual([bicycle.answer, visitor.answer], ['Cedar kiosk', 'Willow counter']);
  const before = byId.get('laptop');
  const after = byId.get('laptop-revised');
  assert.equal(before.question, after.question);
  assert.equal(before.sourceId, after.sourceId);
  assert.equal(before.sectionKey, after.sectionKey);
  assert.notEqual(before.manifestHash, after.manifestHash);
  assert.deepEqual([before.answer, after.answer], ['Pine room', 'Birch room']);
  for (const row of rows.filter((row) => row.expect !== 'hit')) {
    assert.ok(!('answer' in row) && !('excerpt' in row));
    if (row.expect === 'empty') continue;
    const control = byId.get(row.ref);
    assert.equal(control.expect, 'hit');
    assert.equal(row.question, control.question);
    if (row.expect === 'restricted') {
      assert.equal(control.reader, 'lead');
      assert.equal(row.reader, 'staff');
    }
  }
  assert.doesNotMatch(exported.stdout, /hidden-decoy|sourceVersionId|crawledAt|postgresql:/i);

  const checked = run('--check');
  assert.equal(checked.status, 0, checked.error?.message ?? checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout), {
    sources: 5,
    editions: 6,
    chunks: 16,
    cases: 26,
    outcomes: { hit: 18, empty: 2, restricted: 2, superseded: 1, 'wrong-version': 1, withdrawn: 2 },
    sha256: createHash('sha256').update(exported.stdout).digest('hex'),
  });
});

test('the offline runner rejects alternate URLs and input files before collecting anything', () => {
  const result = run('--jsonl', '--url', 'https://other.invalid/test', '--input', 'other.html');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Usage: crawled-golden/);
  assert.doesNotMatch(result.stderr, /other\.invalid|other\.html/);
});

test('a correct phrase cannot excuse an ambiguous, unapproved, stale or mismatched label', async (t) => {
  const unregister = register({
    tsconfig: fileURLToPath(new URL('./tsconfig.json', import.meta.url)),
  });
  t.after(unregister);
  const { parseTruth, pinHit } = await import('./crawled-golden.ts');
  const example = {
    id: 'visitor',
    expect: 'hit',
    question: 'Where can I collect visitor badges?',
    edition: 'arrival',
    sectionKey: 'collection-1',
    answer: 'Willow counter',
  };
  const line = JSON.stringify(example);
  assert.throws(() => parseTruth(''));
  assert.throws(() => parseTruth([line, line].join('\n')), /Duplicate case/);
  assert.throws(() => parseTruth(JSON.stringify({ ...example, edition: '../other' })));
  assert.throws(() => parseTruth(JSON.stringify({ ...example, expect: 'restricted' })));
  const [row] = parseTruth(line);
  const target = {
    sourceId: 'guide-arrival',
    sectionKey: 'collection-1',
    scope: 'staff',
    manifestHash: '1860c93fee66646d63834ab81066fadacbb5c4f1a2a7587b3e1fb9f970d5699b',
    excerpt: 'Visitor badges are issued at the Willow counter.',
  };
  assert.equal(pinHit(row, [target]), target);
  for (const invalid of [
    [target, target],
    [{ ...target, manifestHash: '0'.repeat(64) }],
    [{ ...target, sectionKey: 'collection-0' }],
    [{ ...target, sourceId: 'guide-accounts' }],
    [{ ...target, scope: 'leads' }],
    [{ ...target, excerpt: 'Visit the Cedar kiosk.' }],
  ]) {
    assert.throws(() => pinHit(row, invalid), /visitor/);
  }
});
