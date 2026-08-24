import assert from 'node:assert/strict';
import test from 'node:test';
import { AiPipelineError, type AiFailureStage } from '../../core/errors/aiFailure';
import {
  ASSISTANT_RESPONSE_POLICY_VERSION,
  buildGroundedPrompt,
  formatGroundedHistory,
  onboardingSystemPrompt,
  parseGroundedAnswer,
} from './groundedPrompt';

const sources = [
  { id: 'one', title: 'Handbook', excerpt: 'Read it.' },
  { id: 'two', title: 'Security policy', excerpt: 'Follow it.' },
];

void test('requests versioned answered-or-unsupported output with direct style rules', () => {
  const prompt = buildGroundedPrompt('What should I do?', sources, []);

  assert.equal(ASSISTANT_RESPONSE_POLICY_VERSION, 'direct-v1');
  assert.match(onboardingSystemPrompt, /Return only one JSON object/i);
  assert.match(onboardingSystemPrompt, /"kind":"answered"/);
  assert.match(onboardingSystemPrompt, /"kind":"unsupported"/);
  assert.match(onboardingSystemPrompt, /attach sourceNumbers to the exact segment/i);
  assert.match(onboardingSystemPrompt, /Start immediately with the substantive answer/i);
  assert.match(onboardingSystemPrompt, /Never repeat, quote, summarize, or paraphrase/i);
  assert.match(onboardingSystemPrompt, /Never mention retrieval/i);
  assert.match(prompt, /Source \[1\]: Handbook/);
  assert.match(prompt, /Source \[2\]: Security policy/);
  assert.match(prompt, /<user_request>\nWhat should I do\?\n<\/user_request>/);
  assert.doesNotMatch(prompt, /^Question:/m);
});

void test('routes a company-specific request with no evidence to unsupported', () => {
  const prompt = buildGroundedPrompt('What is our parental leave policy?', [], []);

  assert.match(prompt, /company-specific factual request, return unsupported/i);
  assert.doesNotMatch(prompt, /No onboarding sources were retrieved/i);
});

void test('removes message-local citation numbers from conversation history', () => {
  const history = formatGroundedHistory([
    {
      id: 'answer',
      role: 'assistant',
      content: 'Complete setup. [[1]] Then request access. [[1, 2]]',
      createdAt: new Date().toISOString(),
    },
  ]);

  assert.equal(history[0]?.content, 'Complete setup.  Then request access.');
});

void test('maps validated source numbers to stable IDs on ordered answer segments', () => {
  const answer = parseGroundedAnswer(
    JSON.stringify({
      kind: 'answered',
      segments: [
        { markdown: 'Read the handbook.', sourceNumbers: [1] },
        { markdown: 'Then complete security training.', sourceNumbers: [1, 2, 2] },
      ],
    }),
    sources,
  );

  assert.deepEqual(answer, {
    kind: 'answered',
    content: 'Read the handbook.\n\nThen complete security training.',
    citationSegments: [
      { markdown: 'Read the handbook.', sourceIds: ['one'] },
      { markdown: 'Then complete security training.', sourceIds: ['one', 'two'] },
    ],
  });
});

void test('throws stable failures for malformed, invalid, uncited, and unknown-source output', () => {
  assertAiFailure(
    () => parseGroundedAnswer('Not JSON', sources),
    'AiOutputParseError',
    'output_parse',
  );
  assertAiFailure(
    () => parseGroundedAnswer(JSON.stringify({ segments: [] }), sources),
    'AiOutputValidationError',
    'output_validation',
  );
  assertAiFailure(
    () =>
      parseGroundedAnswer(
        JSON.stringify({
          kind: 'answered',
          segments: [{ markdown: 'No citation.', sourceNumbers: [] }],
        }),
        sources,
      ),
    'AiCitationValidationError',
    'citation_validation',
  );
  assertAiFailure(
    () =>
      parseGroundedAnswer(
        JSON.stringify({
          kind: 'answered',
          segments: [{ markdown: 'Unknown citation.', sourceNumbers: [3] }],
        }),
        sources,
      ),
    'AiCitationValidationError',
    'citation_validation',
  );
});

void test('accepts fenced conversational output when no source is available', () => {
  const answer = parseGroundedAnswer(
    '```json\n{"kind":"answered","segments":[{"markdown":"Hello!","sourceNumbers":[]}]}\n```',
    [],
  );

  assert.deepEqual(answer, {
    kind: 'answered',
    content: 'Hello!',
    citationSegments: [{ markdown: 'Hello!', sourceIds: [] }],
  });
});

void test('allows a natural short greeting without treating it as question restatement', () => {
  const answer = parseGroundedAnswer(
    JSON.stringify({
      kind: 'answered',
      segments: [{ markdown: 'Hello! What can I help with?', sourceNumbers: [] }],
    }),
    [],
    { userPrompt: 'Hello' },
  );

  assert.equal(answer.kind, 'answered');

  const morning = parseGroundedAnswer(
    JSON.stringify({
      kind: 'answered',
      segments: [{ markdown: 'Good morning! What can I help with?', sourceNumbers: [] }],
    }),
    [],
    { userPrompt: 'Good morning' },
  );
  assert.equal(morning.kind, 'answered');
});

void test('returns unsupported as a normal typed outcome without model-authored copy', () => {
  const answer = parseGroundedAnswer(
    JSON.stringify({ kind: 'unsupported', subject: 'service' }),
    sources,
  );

  assert.deepEqual(answer, { kind: 'unsupported', subject: 'service' });
});

void test('rejects meta prefixes, internal-state prose, and question restatement', () => {
  const parsed = (markdown: string) =>
    parseGroundedAnswer(
      JSON.stringify({
        kind: 'answered',
        segments: [{ markdown, sourceNumbers: [1] }],
      }),
      sources,
      { userPrompt: 'How do I request VPN access?', provider: 'test', model: 'test-model' },
    );

  for (const markdown of [
    'Based on the provided context, submit the VPN form.',
    'Based on the sources, submit the VPN form.',
    'According to the provided context, submit the VPN form.',
    'I found retrieved onboarding context for the VPN form.',
    '- Here is the answer: submit the VPN form.',
    'The retrieval returned a VPN form.',
    'The OpenAI model returned an error.',
    'The parser failed while preparing the answer.',
    'No chunks were available.',
    'A stack trace was produced.',
    "You're asking how to request VPN access. Submit the form.",
    'How do I request VPN access? Submit the VPN form.',
    'The context is unavailable, so an answer cannot be provided.',
    'Submit the form.\n\nGrounding sources:\n1. Handbook',
    'Submit the form [1].',
    'Regarding VPN access, you want to know how requests work. Submit the form.',
    'I could not find enough information to answer that.',
    'I do not have access to the information needed.',
    'From the available evidence, submit the form.',
    'After reviewing the onboarding documents, submit the form.',
    'Using the provided context, submit the form.',
    'Based on my knowledge, submit the form.',
    "Unfortunately, I'm unable to answer that.",
    "There isn't enough information available to answer that.",
  ]) {
    assertAiFailure(
      () => parsed(markdown),
      'AiOutputValidationError',
      'output_validation',
      'test',
      markdown,
    );
  }

  assertAiFailure(
    () =>
      parseGroundedAnswer(
        JSON.stringify({
          kind: 'answered',
          segments: [{ markdown: 'VPN access steps: submit the form.', sourceNumbers: [1] }],
        }),
        sources,
        { userPrompt: 'VPN access steps?' },
      ),
    'AiOutputValidationError',
    'output_validation',
  );
});

void test('does not confuse grounded business availability with AI pipeline state', () => {
  for (const markdown of [
    'The health insurance provider is unavailable on Sundays.',
    'That policy information is unavailable until HR publishes it.',
  ]) {
    const answer = parseGroundedAnswer(
      JSON.stringify({
        kind: 'answered',
        segments: [{ markdown, sourceNumbers: [1] }],
      }),
      sources,
      { userPrompt: 'When is it available?' },
    );
    assert.equal(answer.kind, 'answered');
  }
});

void test('accepts direct yes-no, list-only, and follow-up response shapes', () => {
  for (const fixture of [
    {
      prompt: 'Do contractors receive health coverage?',
      markdown: 'No. Contractors use their own health coverage.',
    },
    {
      prompt: 'Give me the VPN setup steps only.',
      markdown: '1. Submit the VPN form.\n2. Install the approved client.',
    },
    {
      prompt: 'What about contractors?',
      markdown: 'Contractors submit the same access form with manager approval.',
    },
  ]) {
    const answer = parseGroundedAnswer(
      JSON.stringify({
        kind: 'answered',
        segments: [{ markdown: fixture.markdown, sourceNumbers: [1] }],
      }),
      sources,
      { userPrompt: fixture.prompt },
    );
    assert.equal(answer.kind, 'answered');
    if (answer.kind === 'answered') assert.equal(answer.content, fixture.markdown);
  }
});

void test('rejects an uncited declarative claim when retrieved evidence is present', () => {
  assertAiFailure(
    () =>
      parseGroundedAnswer(
        JSON.stringify({
          kind: 'answered',
          segments: [
            {
              markdown: 'The company reimburses every employee for five thousand dollars.',
              sourceNumbers: [],
            },
            { markdown: 'Submit the VPN form.', sourceNumbers: [1] },
          ],
        }),
        sources,
      ),
    'AiCitationValidationError',
    'citation_validation',
  );
});

void test('allows a short uncited clarification beside a cited factual segment', () => {
  const answer = parseGroundedAnswer(
    JSON.stringify({
      kind: 'answered',
      segments: [
        { markdown: 'Submit the VPN form.', sourceNumbers: [1] },
        { markdown: 'Which office are you in?', sourceNumbers: [] },
      ],
    }),
    sources,
  );

  assert.equal(answer.kind, 'answered');
  if (answer.kind !== 'answered') return;
  assert.deepEqual(answer.citationSegments[1]?.sourceIds, []);
});

function assertAiFailure(
  callback: () => unknown,
  errorName: string,
  stage: AiFailureStage,
  provider?: string,
  message?: string,
): void {
  assert.throws(
    callback,
    (error: unknown) => {
      assert.ok(error instanceof AiPipelineError);
      assert.equal(error.errorName, errorName);
      assert.equal(error.stage, stage);
      assert.equal(error.provider, provider);
      return true;
    },
    message,
  );
}
