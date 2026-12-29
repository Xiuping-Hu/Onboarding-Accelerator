import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const gold = ['retrieval', 'vector'].flatMap((dataset) =>
  readFileSync(new URL('./fixtures/onboarding-' + dataset + '.jsonl', import.meta.url), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => ({ ...JSON.parse(line), dataset })),
);
const pickup = 'vector/laptop-and-mileage';
const laptop = ['Pick up your notebook from the equipment counter.', 'laptop-collection'];
const travel = ['Include the travel receipt with the mileage reimbursement.', 'mileage-claims'];

function answered(...segments) {
  return {
    kind: 'answered',
    citationSegments: segments.map(([markdown, ...sourceIds]) => ({ markdown, sourceIds })),
  };
}

function candidate(key, answer) {
  const { dataset, id, input } = gold.find((item) => item.dataset + '/' + item.id === key);
  return { dataset, id, question: input.question, answer };
}

function run(input, key, check = true, flags = []) {
  const args = ['--import', 'tsx', 'scripts/rag-evaluate-answers.ts', ...flags];
  if (input !== undefined) args.push('--stdin');
  if (key) args.push('--case', key);
  if (check) args.push('--check');
  return spawnSync(process.execPath, args, {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    timeout: 15000,
    input: typeof input === 'string' ? input : JSON.stringify(input),
  });
}

function evaluate(key, answer, status) {
  const result = run([candidate(key, answer)], key);
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  const metrics = JSON.parse(result.stdout);
  assert.equal(metrics.mode, 'candidate');
  assert.equal(metrics.cases, 1);
  assert.doesNotMatch(
    result.stdout,
    /notebook|mileage|form|equipment|private|salary|payroll|orientation|manager|passport|badge/i,
  );
  return metrics;
}

test('reference mode binds both unmodified datasets including the two passport examples', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, 'reference');
  assert.equal(report.cases, 25);
  assert.equal(report.passed, 25);
  assert.equal(report.noEvidence, 4);
  assert.ok(report.parts > 25);
  assert.equal(report.covered, report.parts);
  assert.deepEqual(report.failures, []);
});

test('optional answer identities bind the original cases and stay fixed when candidates change', () => {
  const flags = ['--with-cases'];
  const result = run(undefined, undefined, true, flags);
  assert.equal(result.status, 0, result.stderr);
  const { caseManifest, ...metrics } = JSON.parse(result.stdout);
  assert.deepEqual(metrics, JSON.parse(run().stdout));
  assert.equal(caseManifest.length, 25);
  assert.equal(new Set(caseManifest.map((row) => row.id)).size, 25);
  assert.equal(new Set(caseManifest.map((row) => row.fingerprint)).size, 25);
  for (const entry of caseManifest) {
    assert.deepEqual(Object.keys(entry).sort(), ['fingerprint', 'id']);
    assert.match(entry.id, /^[rv]\d{3}$/);
    assert.match(entry.fingerprint, /^[a-f0-9]{64}$/);
  }
  const expected = caseManifest.filter((entry) => entry.id === 'v007');
  const good = run([candidate(pickup, answered(travel, laptop))], pickup, true, flags);
  const bad = run([candidate(pickup, answered(laptop))], pickup, true, flags);
  assert.equal(good.status, 0, good.stderr);
  assert.equal(bad.status, 1, bad.stderr);
  assert.deepEqual(JSON.parse(good.stdout).caseManifest, expected);
  assert.deepEqual(JSON.parse(bad.stdout).caseManifest, expected);
  assert.doesNotMatch(
    result.stdout + good.stdout + bad.stdout,
    /equipment|mileage|passport|laptop|salary|audience|sourceId/i,
  );
  assert.equal(run(undefined, undefined, true, [...flags, ...flags]).status, 2);
});

test('independent answers may reorder segments and express both requests in alternate words', () => {
  const report = evaluate(pickup, answered(travel, laptop), 0);
  assert.equal(report.parts, 2);
  assert.equal(report.covered, 2);
  assert.deepEqual(report.failures, []);
});

test('strict mode rejects missing substance even when the single shared citation is correct', () => {
  const key = 'retrieval/new-hire';
  const first = ['Meet your supervisor in week one.', 'first-week'];
  const partial = evaluate(key, answered(first), 1);
  assert.deepEqual(partial.failures, [{ id: 'r003', part: 2, reason: 'missing_part' }]);
  const full = evaluate(
    key,
    answered(first, ['Finish training in the first week.', 'first-week']),
    0,
  );
  assert.equal(full.covered, 2);
});

test('a citation belongs to its own statement and cannot be pooled, swapped or sprayed', () => {
  const shared = ['laptop-collection', 'mileage-claims'];
  const swapped = evaluate(pickup, answered([laptop[0], shared[1]], [travel[0], shared[0]]), 1);
  assert.deepEqual(swapped.failures, [
    { id: 'v007', part: 1, reason: 'wrong_citation' },
    { id: 'v007', part: 2, reason: 'wrong_citation' },
  ]);
  assert.equal(evaluate(pickup, answered([laptop[0] + ' ' + travel[0], ...shared]), 1).covered, 0);
  assert.deepEqual(evaluate(pickup, answered([laptop[0]], travel), 1).failures, [
    { id: 'v007', part: 1, reason: 'missing_citation' },
  ]);
});

test('correct source IDs cannot rescue off-topic, reversed, negated or invented statements', () => {
  const key = 'vector/orientation-and-benefits';
  const mismatched = evaluate(
    key,
    answered(
      ['Orientation is at the people office. Send forms to the training room.', 'orientation'],
      ['Ask a colleague for help.', 'benefits-enrolment'],
    ),
    1,
  );
  assert.equal(mismatched.covered, 0);
  assert.ok(mismatched.failures.every((failure) => failure.reason === 'off_topic'));
  const negated = evaluate(
    pickup,
    answered(['Do not collect your laptop from the equipment desk.', laptop[1]], travel),
    1,
  );
  assert.equal(negated.covered, 1);
  const extra = evaluate(
    pickup,
    answered(laptop, travel, ['Private allowance included.', 'mileage-claims']),
    1,
  );
  assert.equal(extra.failures[0].reason, 'unmatched_claim');
});

test('access and edition are fixed by the gold case even for identical questions', () => {
  const pay = answered([
    'Supervisors approve adjustments via the payroll portal.',
    'payroll-review',
  ]);
  assert.equal(evaluate('vector/salary-manager', pay, 0).passed, 1);
  assert.equal(evaluate('vector/salary-new-hire', pay, 1).failures[0].reason, 'unsupported_claim');
  const early = answered(['Collect your badge at reception.', 'badge-reception']);
  assert.equal(evaluate('vector/badge-before', early, 0).passed, 1);
  assert.equal(evaluate('vector/badge-after', early, 1).failures[0].reason, 'off_topic');
  assert.equal(
    evaluate('retrieval/passport', { kind: 'unsupported', subject: 'information' }, 0).passed,
    1,
  );
});

test('full stdin batch evaluates independent answers with no substitution from the reference', () => {
  const responses = gold
    .map(({ dataset, id, input }) => ({
      dataset,
      id,
      question: input.question,
      answer: { kind: 'unsupported', subject: 'information' },
    }))
    .reverse();
  const report = run(responses, undefined, false);
  const strict = run(responses);
  assert.equal(report.status, 0, report.stderr);
  assert.equal(strict.status, 1);
  assert.equal(strict.stdout, report.stdout);
  assert.equal(JSON.parse(strict.stdout).passed, 4);
  assert.equal(JSON.parse(strict.stdout).cases, 25);
  assert.doesNotMatch(
    strict.stdout + strict.stderr,
    /assistant|onboarding|passport|salary|equipment/i,
  );
});

test('a complete local batch accepts alternate multi-part answers and rejects a same-size substitution', () => {
  const multi = {
    'new-hire': answered(['Meet your team lead and finish training in week one.', 'first-week']),
    'setup-and-benefits': answered(
      ['Consult the human resources knowledge base.', 'benefits'],
      ['Verify repository permissions and the development environment.', 'engineering-setup'],
    ),
    'manager-and-roadmap': answered(
      ['Meet your supervisor in week 1.', 'first-week'],
      ['Study the road map during product training.', 'product-context'],
    ),
    'laptop-and-mileage': answered(travel, laptop),
    'orientation-and-benefits': answered(
      ['Forward the paperwork to the people office.', 'benefits-enrolment'],
      ['The welcome meeting starts in the training room.', 'orientation'],
    ),
  };
  const responses = gold
    .map(({ dataset, id, input, expectedOutput, metadata }) => ({
      dataset,
      id,
      question: input.question,
      answer:
        multi[id] ??
        (metadata.expectedIds
          ? answered([expectedOutput, metadata.expectedIds])
          : { kind: 'unsupported', subject: 'information' }),
    }))
    .reverse();
  const good = run(responses);
  assert.equal(good.status, 0, good.stderr || good.stdout);
  assert.deepEqual(JSON.parse(good.stdout), {
    mode: 'candidate',
    cases: 25,
    passed: 25,
    noEvidence: 4,
    parts: 37,
    covered: 37,
    failures: [],
  });
  responses[1] = responses[0];
  const duplicate = run(responses);
  assert.equal(duplicate.status, 2);
  assert.equal(duplicate.stdout, '');
  assert.doesNotMatch(duplicate.stderr, /network|lobby|gateway|vpn/i);
});

test('missing, repeated, changed or malformed input is rejected without any raw data', () => {
  const item = candidate(pickup, answered(laptop, travel));
  const privateText = 'Private equipment text';
  assert.match(run([item]).stderr, /expected 25/i);
  assert.match(run([{ ...item, question: privateText }], pickup).stderr, /question.*item 1/i);
  assert.match(run([{ ...item, answer: null }], pickup).stderr, /item 1/i);
  for (const [input, key] of [
    [[item], undefined],
    [[], pickup],
    [[item, item], pickup],
    [[{ ...item, question: privateText }], pickup],
    [[{ ...item, id: 'salary-manager' }], pickup],
    [[{ ...item, answer: { ...item.answer, content: privateText } }], pickup],
    [[{ ...item, answer: answered([privateText, '']) }], pickup],
    [[{ ...item, answer: { kind: 'answered', citationSegments: [] } }], pickup],
    [[{ ...item, metadata: { expectedIds: 'private' } }], pickup],
    [[item], 'vector/private'],
    ['{"private":', pickup],
  ]) {
    const result = run(input, key);
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private|equipment|mileage|notebook|salary|passport/i);
  }
});
