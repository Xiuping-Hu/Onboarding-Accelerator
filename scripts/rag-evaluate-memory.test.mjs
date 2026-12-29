import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

function run(cases, flags = []) {
  const args = ['--import', 'tsx', 'scripts/rag-evaluate-memory.ts', ...flags];
  if (cases !== undefined) args.push('--stdin');
  return spawnSync(process.execPath, args, {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    timeout: 15000,
    input: Array.isArray(cases) ? cases.map((item) => JSON.stringify(item)).join('\r\n') : cases,
  });
}

function example(id, turns, expectedIds, question = 'Who approves it?') {
  return {
    id,
    input: { question, turns },
    expectedOutput: 'Private expected answer',
    metadata: { expectedIds },
  };
}

test('bundled multi-turn cases exercise recall, correction, revocation, isolation and expiry', () => {
  const result = run(undefined, ['--check']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const rows = JSON.parse(result.stdout);
  const ranked = new Map(rows.map((row) => [row.id, row.rankedIds]));
  assert.equal(ranked.size, rows.length);
  assert.deepEqual(ranked.get('m001'), ['q001', 'q002']);
  assert.deepEqual(ranked.get('m002'), ['p001', 'p003']);
  assert.deepEqual(ranked.get('m003'), ['p002', 'p003']);
  assert.deepEqual(ranked.get('m004'), ['p003']);
  for (const id of ['m005', 'm006', 'm007', 'm008', 'm009']) {
    assert.deepEqual(ranked.get(id), [], id);
  }
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['expectedIds', 'id', 'rankedIds']);
    assert.match(row.id, /^m\d{3}$/);
    assert.deepEqual(row.rankedIds.toSorted(), row.expectedIds.toSorted());
    for (const alias of row.rankedIds) assert.match(alias, /^[pq]\d{3}$/);
  }
});

test('changing the saved turns changes the ranks independently of labels and redacts every value', () => {
  const turns = [
    { scope: 'earlier', text: 'Remember I prefer English.' },
    { scope: 'other', text: 'Remember I prefer detailed answers.' },
    { role: 'assistant', text: 'Remember I prefer Chinese.' },
    { alias: 'q011', text: 'Where is the private form?' },
  ];
  const cases = [
    example('m101', turns, 'q011,p006'),
    example('m102', [...turns, { text: 'Remember I now prefer Chinese.' }], 'q011,p006'),
    example('m103', [...turns, { text: 'Forget my language preference.' }], 'q011,p006'),
    example('m104', turns, 'p999', 'Where is IT support?'),
  ];
  const report = run(cases);
  assert.equal(report.status, 0, report.stderr);
  assert.equal(report.stderr, '');
  assert.deepEqual(JSON.parse(report.stdout), [
    { id: 'm101', expectedIds: ['q011', 'p006'], rankedIds: ['p006', 'q011'] },
    { id: 'm102', expectedIds: ['q011', 'p006'], rankedIds: ['p007', 'q011'] },
    { id: 'm103', expectedIds: ['q011', 'p006'], rankedIds: ['q011'] },
    { id: 'm104', expectedIds: ['p999'], rankedIds: ['p006'] },
  ]);
  const checked = run(cases, ['--check']);
  assert.equal(checked.status, 1);
  assert.equal(checked.stdout, report.stdout);
  assert.doesNotMatch(checked.stderr, /private|english|chinese|prefer|where|approves|detailed/i);
  assert.equal(run(cases.slice(0, 1), ['--check']).status, 0);
});

test('strict checks reject a miss, an extra fact on a hit, and an unlabelled disclosure', () => {
  const first = { alias: 'q012', text: 'Where is the form?' };
  for (const [item, rankedIds] of [
    [example('m111', [first], 'q012,q013'), ['q012']],
    [example('m112', [first, { text: 'Remember I prefer paragraphs.' }], 'q012'), ['p005', 'q012']],
    [example('m113', [{ text: 'Where is the undisclosed register?' }], ''), ['x000']],
    [example('m114', [first], ''), ['q012']],
    [
      example(
        'm115',
        [
          { text: 'Where is the undisclosed register?' },
          { alias: 'q013', text: 'Who approves it?' },
        ],
        'q013',
      ),
      ['x000', 'q013'],
    ],
  ]) {
    const result = run([item], ['--check']);
    assert.equal(result.status, 1, item.id);
    assert.deepEqual(JSON.parse(result.stdout)[0].rankedIds, rankedIds);
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /paragraphs|undisclosed|form\?|where|private/i,
    );
  }
});

test('malformed cases and arbitrary identity or label text never reach the report or errors', () => {
  const good = example('m101', [{ text: 'Where is the private form?', alias: 'q011' }], 'q011');
  for (const bad of [
    { ...good, id: 'private@example.test' },
    { ...good, id: 'm102', metadata: { expectedIds: 'private' } },
    { ...good, id: 'm102', metadata: { expectedIds: 'q011,q011' } },
    { ...good, id: 'm102', metadata: { expectedIds: 'x000' } },
    example('m102', [{ text: 'Private', alias: 'private' }], ''),
    example(
      'm102',
      [
        { text: 'Private', alias: 'q001' },
        { text: 'Second', alias: 'q001' },
      ],
      '',
    ),
    example('m102', [{ text: 'Private', scope: 'private' }], ''),
    good,
  ]) {
    const result = run([good, bad]);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /line 2/);
    assert.doesNotMatch(result.stderr, /private|example.test|form\?|q011|x000/i);
  }
  for (const result of [run(''), run('{"private":'), run(undefined, ['--private'])]) {
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private/);
  }
});
