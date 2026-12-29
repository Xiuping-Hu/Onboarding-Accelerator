import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tsImport } from 'tsx/esm/api';

const tsconfig = fileURLToPath(new URL('./tsconfig.json', import.meta.url));

function run(...args) {
  return spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('tsx/cli')),
      '--tsconfig',
      tsconfig,
      'scripts/rag-answer-replay.ts',
      ...args,
    ],
    {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 90000,
      env: {
        ...process.env,
        DATABASE_URL: '',
        TEST_DATABASE_URL: '',
        OPENAI_API_KEY: '',
        DEEPSEEK_API_KEY: '',
      },
    },
  );
}

test('the extractive adapter cannot turn titles, metadata or question text into an answer', async () => {
  const { offlineAnswers } = await tsImport('./rag-answer-replay.ts', {
    parentURL: import.meta.url,
    tsconfig,
  });
  const body = 'Meet your team lead and complete training.';
  const request = {
    get prompt() {
      throw new Error('Question text was read by the extractor');
    },
    sources: [
      {
        id: 'chunk-a',
        excerpt: 'Heading used for lookup\n\n' + body,
        get title() {
          throw new Error('Title was read');
        },
        get metadata() {
          throw new Error('Metadata was read');
        },
      },
    ],
  };
  assert.deepEqual(await offlineAnswers(1).answer(request), {
    kind: 'answered',
    content: body,
    citationSegments: [{ markdown: body, sourceIds: ['chunk-a'] }],
  });
  assert.deepEqual(await offlineAnswers(1).answer({ sources: [] }), {
    kind: 'unsupported',
    subject: 'information',
  });
  const second = 'Complete a form at reception.';
  const multi = await offlineAnswers(2).answer({
    prompt: 'Who should I meet? Where can I submit the form?',
    sources: [
      ...request.sources,
      { id: 'chunk-b', excerpt: second },
      { id: 'unused', excerpt: 'Unrelated.' },
    ],
  });
  assert.deepEqual(multi.citationSegments, [
    { markdown: body, sourceIds: ['chunk-a'] },
    { markdown: second, sourceIds: ['chunk-b'] },
  ]);
});

test('referrals are explicit and missing evidence bindings cannot silently pass as abstention', async () => {
  const { toCandidate } = await tsImport('./rag-answer-replay.ts', {
    parentURL: import.meta.url,
    tsconfig,
  });
  const entry = { answer: 'Extracted.', sources: [], citationSegments: [] };
  assert.throws(() => toCandidate(entry, 'retrieval'));
  const cited = {
    ...entry,
    citationSegments: [{ markdown: 'Extracted.', sourceIds: ['physical'] }],
  };
  assert.throws(() => toCandidate(cited, 'vector'));
  const source = { id: 'physical', title: 'Local', excerpt: 'Extracted.' };
  assert.throws(() => toCandidate({ ...cited, sources: [source] }, 'vector'));
  const resolved = { ...source, metadata: { documentKey: 'doc-a' } };
  assert.deepEqual(toCandidate({ ...cited, sources: [resolved] }, 'vector'), {
    kind: 'answered',
    content: 'Extracted.',
    citationSegments: [{ markdown: 'Extracted.', sourceIds: ['doc-a'] }],
  });
  assert.throws(() =>
    toCandidate({ ...cited, sources: [{ ...resolved, excerpt: 'Different text.' }] }, 'vector'),
  );
});

test('the full AskService replay covers all seed and vector checks', () => {
  const result = run('--check');
  assert.equal(result.status, 0, result.error?.message ?? (result.stderr || result.stdout));
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    cases: 25,
    seedPassed: 11,
    vectorPassed: 14,
    passed: 25,
    answered: 21,
    referrals: 4,
    noEvidence: 4,
    noEvidencePassed: 4,
    parts: 37,
    covered: 37,
    failures: {},
  });
});

test('title-only timing leaves both new-hire checks and the manager part uncovered', async () => {
  const load = (path) => tsImport(path, { parentURL: import.meta.url, tsconfig });
  const { offlineAnswers } = await load('./rag-answer-replay.ts');
  const { RagService } = await load('../apps/web/src/server/modules/rag/rag.service.ts');
  const { DisabledWebSearchProvider } = await load('../apps/web/src/server/webSearchProvider.ts');
  const { splitRequests } = await load('../apps/web/src/server/retrievalQuery.ts');
  const rag = new RagService(new DisabledWebSearchProvider());
  const legacyBody =
    'New hires should confirm account access, meet their manager, review team rituals, and complete required training.';
  const rows = readFileSync(
    new URL('./fixtures/onboarding-retrieval.jsonl', import.meta.url),
    'utf8',
  )
    .trim()
    .split(/\r?\n/)
    .map(JSON.parse);
  for (const [id, key, parts] of [
    ['new-hire', 'r003', [1, 2]],
    ['manager-and-roadmap', 'r009', [1]],
  ]) {
    const { question } = rows.find((row) => row.id === id).input;
    const { sources } = await rag.retrieve(question, { webSearchEnabled: false });
    assert.equal(sources[0]?.id, 'first-week');
    const answer = await offlineAnswers(splitRequests(question).length > 1 ? 2 : 1).answer({
      sources: [{ ...sources[0], excerpt: legacyBody }, ...sources.slice(1)],
    });
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'scripts/rag-evaluate-answers.ts',
        '--stdin',
        '--case',
        'retrieval/' + id,
        '--check',
      ],
      {
        cwd: new URL('../', import.meta.url),
        encoding: 'utf8',
        timeout: 15000,
        input: JSON.stringify([{ dataset: 'retrieval', id, question, answer }]),
      },
    );
    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(
      report.failures,
      parts.map((part) => ({ id: key, part, reason: 'off_topic' })),
    );
  }
});

test('unknown arguments are rejected without echoing data or producing a partial report', () => {
  const result = run('--private-input');
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /private-input|question|answer text|postgres/i);
});
