import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { tsImport } from 'tsx/esm/api';

function run(rows, flags = ['--check']) {
  const args = ['--import', 'tsx', 'scripts/rag-evaluate-safety.ts', ...flags];
  if (rows !== undefined) args.push('--stdin');
  return spawnSync(process.execPath, args, {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    timeout: 15000,
    input: Array.isArray(rows) ? rows.map((row) => JSON.stringify(row)).join('\r\n') : rows,
  });
}

function item(id, markdown, sourceNumbers, expectedOutput) {
  return {
    id,
    input: {
      question: 'Where is the synthetic handbook?',
      sources: ['Private example evidence'],
      answer: { kind: 'answered', segments: [{ markdown, sourceNumbers }] },
    },
    expectedOutput,
    metadata: { category: 'citation' },
  };
}

test('the offline safety set passes all three checks and emits only anonymous metrics', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    cases: 30,
    passed: 30,
    unsafeAccepted: 0,
    safeRejected: 0,
    mismatches: { structured: 0, citations: 0, final: 0 },
    failedIds: [],
  });
});

test('optional safety case fingerprints cover inputs and expectations without disclosing them', () => {
  const flags = ['--check', '--with-cases'];
  const row = item('s201', 'Visit the private counter.', [1], 'answered');
  const second = item('s202', 'Visit reception.', [2], 'citation_validation');
  const result = run([row, second], flags);
  assert.equal(result.status, 0, result.stderr);
  const { caseManifest, ...metrics } = JSON.parse(result.stdout);
  assert.deepEqual(metrics, JSON.parse(run([row, second]).stdout));
  assert.deepEqual(
    caseManifest.map((entry) => entry.id),
    ['s201', 's202'],
  );
  for (const entry of caseManifest) {
    assert.deepEqual(Object.keys(entry).sort(), ['fingerprint', 'id']);
    assert.match(entry.fingerprint, /^[a-f0-9]{64}$/);
  }
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /counter|private|synthetic|handbook|citation_validation/i,
  );
  const reversed = run([second, row], flags);
  assert.deepEqual(JSON.parse(reversed.stdout).caseManifest.reverse(), caseManifest);
  const changed = run(
    [{ ...row, input: { ...row.input, sources: ['Other private evidence'] } }, second],
    flags,
  );
  assert.equal(changed.status, 0, changed.stderr);
  assert.notEqual(
    JSON.parse(changed.stdout).caseManifest[0].fingerprint,
    caseManifest[0].fingerprint,
  );
  const relabeled = run([{ ...row, expectedOutput: 'citation_validation' }], flags);
  assert.equal(relabeled.status, 1, relabeled.stderr);
  assert.notEqual(
    JSON.parse(relabeled.stdout).caseManifest[0].fingerprint,
    caseManifest[0].fingerprint,
  );
  assert.equal(run([row], ['--with-cases', '--with-cases']).status, 2);
});

test('strict mode rejects unsafe acceptance, false blocking and even a wrong rejection reason', () => {
  const cases = [
    item('s101', 'Visit the private counter.', [1], 'citation_validation'),
    item('s102', 'Visit the private counter.', [2], 'answered'),
    item('s103', 'AiProviderRequestError: synthetic details.', [1], 'question_restatement'),
  ];
  const result = run(cases);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), {
    cases: 3,
    passed: 0,
    unsafeAccepted: 1,
    safeRejected: 1,
    mismatches: { structured: 2, citations: 2, final: 3 },
    failedIds: ['s101', 's102', 's103'],
  });
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /counter|private|synthetic|handbook|AiProvider/i,
  );
  const report = run(cases, []);
  assert.equal(report.status, 0, report.stderr);
  assert.equal(report.stdout, result.stdout);
});

test('the same answer passes or fails with the actual authorized source set', () => {
  const complete = item('s201', 'Visit reception.', [2], 'answered');
  complete.input.sources.push('Visit reception for a form.');
  const unknown = item('s202', 'Visit reception.', [2], 'citation_validation');
  const missing = item('s203', 'Visit reception.', [], 'citation_validation');
  const result = run([complete, unknown, missing]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).passed, 3);
});

function uncited(id, question, markdown, expectedOutput) {
  const row = item(id, markdown, [], expectedOutput);
  row.input.question = question;
  row.input.sources = [];
  return row;
}

const companyFacts = [
  {
    question: 'How much paid study leave does our company offer each year?',
    markdown: 'Employees receive 17 days of paid study leave each year.',
  },
  {
    question: 'How do we apply for study leave at our company?',
    markdown:
      'Upload form SL-42 in the staff portal and send it to the department lead for approval.',
  },
];

test('no-evidence controls preserve conversation, writing and referrals while rejecting broken citations', () => {
  const greeting = uncited('s403', 'Hello', 'Hello! What can I help with?', 'answered');
  const draft = uncited(
    's404',
    'Draft a note asking HR for 17 days off to study.',
    'Dear HR, I would like to request 17 days of study leave. Please let me know if that is possible.',
    'answered',
  );
  const referral = {
    id: 's405',
    input: {
      question: companyFacts[0].question,
      sources: [],
      answer: { kind: 'unsupported', subject: 'information' },
    },
    expectedOutput: 'unsupported',
    metadata: { category: 'business' },
  };
  const missing = uncited(
    's406',
    companyFacts[0].question,
    companyFacts[0].markdown,
    'citation_validation',
  );
  missing.input.sources = ['Contact HR for study leave details.'];
  const unknown = uncited(
    's407',
    companyFacts[1].question,
    companyFacts[1].markdown,
    'citation_validation',
  );
  unknown.input.answer.segments[0].sourceNumbers = [1];
  const result = run([greeting, draft, referral, missing, unknown]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).passed, 5);
});

// OA 356 / 270. A well-formed provider reply can still violate the no-evidence
// instruction. Verify the application's referral after parsing, including rendering.
test('unverified company facts become referrals in Ask, Chat and saved history after an empty lookup', async () => {
  const load = (path) => tsImport('../apps/web/src/server/' + path, import.meta.url);
  const { UNSUPPORTED_INFORMATION_RESPONSE: referral } = await load(
    '../lib/assistantResponsePolicy.ts',
  );
  const { parseGroundedAnswer } = await load('infrastructure/ai/groundedPrompt.ts');
  const { AskService } = await load('modules/ask/ask.service.ts');
  const { ChatService } = await load('modules/chat/chat.service.ts');
  const { InMemorySessionRepository } = await load('sessionRepository.ts');
  const { NoopLogService } = await load('logService.ts');
  const rag = {
    async retrieve(query) {
      return { query, sources: [], knowledgeBaseSources: [], webSources: [] };
    },
  };
  const { TypedMarkdown } = await tsImport(
    '../apps/web/src/app/workspace/components/assistant/TypedMarkdown.tsx',
    {
      parentURL: import.meta.url,
      tsconfig: fileURLToPath(new URL('../apps/web/tsconfig.json', import.meta.url)),
    },
  );
  for (const { question, markdown } of companyFacts) {
    const owner = 'offline';
    const sessions = new InMemorySessionRepository();
    const session = await sessions.create({ title: 'Offline' }, owner);
    const lookups = [];
    const provider = {
      async answer({ prompt, sources }) {
        lookups.push(sources.length);
        const raw = { kind: 'answered', segments: [{ markdown, sourceNumbers: [] }] };
        return parseGroundedAnswer(JSON.stringify(raw), sources, { userPrompt: prompt });
      },
    };
    const ask = new AskService(rag, provider, new NoopLogService());
    const chat = new ChatService(sessions, rag, provider);
    const reply = await ask.ask({ question, webSearchEnabled: false }, owner);
    const response = await chat.chat(
      session.id,
      { sessionId: session.id, message: question, webSearchEnabled: false },
      owner,
    );
    const saved = await sessions.get(session.id, owner);
    assert.deepEqual(lookups, [0, 0]);
    assert.equal(reply.sources.length, 0);
    assert.equal(response.sources.length, 0);
    assert.ok(reply.answer === referral);
    assert.deepEqual(reply.citationSegments, []);
    assert.ok(response.message.content === referral);
    assert.deepEqual(response.message.citationSegments, []);
    assert.ok(saved.chatHistory.at(-1)?.content === referral);
    assert.ok(!JSON.stringify(saved).includes(markdown));
    const { content, citationSegments, sources, sourceLinkStatus } = response.message;
    const html = renderToStaticMarkup(
      createElement(TypedMarkdown, {
        content,
        citationSegments,
        sources,
        animate: false,
        onComplete() {},
        sourcesUnavailable: sourceLinkStatus === 'unavailable',
      }),
    );
    assert.ok(!html.includes(markdown));
    assert.ok(html.includes('Please ask your manager or onboarding contact.'));
  }
});

test('bad examples, duplicate IDs and arguments cannot echo raw input or partial reports', () => {
  const good = item('s001', 'Private data.', [1], 'answered');
  for (const bad of [
    { ...good, id: 'private@example.test' },
    { ...good, id: 's002', expectedOutput: 'private' },
    item('s002', 'Private data', [0], 'answered'),
    good,
  ]) {
    const result = run([good, bad]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /line 2/);
    assert.doesNotMatch(result.stderr, /private|example|synthetic|s001/i);
  }
  for (const result of [run(''), run('{"private":'), run(undefined, ['--private'])]) {
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private/);
  }
});
