import assert from 'node:assert/strict';
import test from 'node:test';
import {
  UNSUPPORTED_INFORMATION_RESPONSE,
  UNSUPPORTED_UNKNOWN_RESPONSE,
} from '../../../lib/assistantResponsePolicy';
import { materializeProviderAnswer } from './assistantResponse';

const question = 'How do we request study leave at our company?';

function uncited(prompt: string, ...parts: string[]) {
  return materializeProviderAnswer(
    {
      kind: 'answered',
      content: parts.join('\n\n'),
      citationSegments: parts.map((markdown) => ({ markdown, sourceIds: [] })),
      usage: { model: 'offline', inputTokens: 3, outputTokens: 4, totalTokens: 7 },
    },
    prompt,
    [],
  );
}

void test('a clarification cannot smuggle a company rule through another uncited segment', () => {
  for (const parts of [
    ['Which office are you in?', 'Submit the internal form to your manager.'],
    ['Employees receive 17 days each year.', 'Which office are you in?'],
    ['Which office are you in? Staff receive 17 days. Does that help?'],
    ['Did you know employees receive 17 days each year?'],
  ]) {
    const result = uncited(question, ...parts);
    assert.equal(result.kind, 'unsupported');
    assert.equal(result.content, UNSUPPORTED_INFORMATION_RESPONSE);
    assert.deepEqual(result.citationSegments, []);
    assert.equal(result.usage?.totalTokens, 7);
  }
});

void test('a personal entitlement question still needs evidence without a company name', () => {
  const response = uncited('How many days of study leave do we get?', 'You get 17 days per year.');
  assert.equal(response.content, UNSUPPORTED_INFORMATION_RESPONSE);
});

void test('no-source clarification, ordinary conversation and requested writing stay available', () => {
  for (const [prompt, response] of [
    [question, 'Which office are you in?'],
    ['Good morning', 'Good morning! What can I help with?'],
    ['What is a leap year?', 'A leap year usually has 366 days.'],
    ['What is a company policy?', 'It is a rule adopted by an employer.'],
    ['How can I write a note to my employer?', 'Start with a greeting and state the request.'],
    [
      'Could you draft a note asking our company for study leave?',
      'Dear HR, I would like to request study leave.',
    ],
  ] as const) {
    const result = uncited(prompt, response);
    assert.equal(result.kind, 'answered');
    assert.equal(result.content, response);
  }
  const ambiguous = materializeProviderAnswer(
    { kind: 'unsupported', subject: 'unknown' },
    'What about it?',
    [],
  );
  assert.equal(ambiguous.content, UNSUPPORTED_UNKNOWN_RESPONSE);
});

void test('grounded company instructions keep their own citations with or without a clarification', () => {
  const sources = [
    { id: 'one', title: 'Leave', excerpt: 'Open the staff portal.' },
    { id: 'two', title: 'Form', excerpt: 'Submit the study leave form.' },
  ];
  const first = { markdown: sources[0]!.excerpt, sourceIds: ['one'] };
  for (const last of [
    { markdown: sources[1]!.excerpt, sourceIds: ['two'] },
    { markdown: 'Which office are you in?', sourceIds: [] },
  ]) {
    const citationSegments = [first, last];
    const content = citationSegments.map((segment) => segment.markdown).join('\n\n');
    const result = materializeProviderAnswer(
      { kind: 'answered', content, citationSegments },
      question,
      sources,
    );
    assert.equal(result.kind, 'answered');
    assert.equal(result.content, content);
    assert.deepEqual(result.citationSegments, citationSegments);
  }
});
