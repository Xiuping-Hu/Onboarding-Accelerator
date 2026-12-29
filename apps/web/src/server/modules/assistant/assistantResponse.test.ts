import assert from 'node:assert/strict';
import test from 'node:test';
import { ASSISTANT_FAILURE_RESPONSE } from '../../../lib/assistantResponsePolicy';
import { AiPipelineError } from '../../core/errors/aiFailure';
import {
  materializeFailedAnswer,
  materializeProviderAnswer,
  normalizeCitationSegments,
  selectAnswerSources,
} from './assistantResponse';

const sources = [{ id: 'source-1', title: 'Handbook', excerpt: 'Approved evidence.' }];

void test('keeps a direct grounded answer and only its cited sources', () => {
  const answer = materializeProviderAnswer(
    {
      kind: 'answered',
      content: 'Submit the access request in the IT portal.',
      citationSegments: [
        {
          markdown: 'Submit the access request in the IT portal.',
          sourceIds: ['source-1'],
        },
      ],
    },
    'How do I request laptop access?',
    [...sources, { id: 'unused', title: 'Unused', excerpt: 'Not cited.' }],
  );

  assert.equal(answer.kind, 'answered');
  assert.equal(answer.content, 'Submit the access request in the IT portal.');
  assert.deepEqual(
    selectAnswerSources(
      [...sources, { id: 'unused', title: 'Unused', excerpt: 'Not cited.' }],
      answer.citationSegments,
    ).map((source) => source.id),
    ['source-1'],
  );
});

void test('turns unsupported outcomes into application-owned copy without citations', () => {
  const answer = materializeProviderAnswer(
    { kind: 'unsupported', subject: 'information' },
    'What is the private policy?',
    sources,
  );

  assert.equal(answer.kind, 'unsupported');
  assert.match(answer.content, /ask your manager/i);
  assert.deepEqual(answer.citationSegments, []);
  assert.equal(answer.usage, undefined);
});

void test('rejects known meta openings and question restatement without trimming meaning', () => {
  assert.throws(
    () =>
      materializeProviderAnswer(
        {
          kind: 'answered',
          content: 'Based on the retrieved sources, submit the form.',
          citationSegments: [
            {
              markdown: 'Based on the retrieved sources, submit the form.',
              sourceIds: ['source-1'],
            },
          ],
        },
        'How do I submit the form?',
        sources,
      ),
    (error) => error instanceof AiPipelineError && error.errorName === 'AiOutputValidationError',
  );
  assert.throws(
    () =>
      materializeProviderAnswer(
        {
          kind: 'answered',
          content: 'How do I submit the form? Submit it in the portal.',
          citationSegments: [
            {
              markdown: 'How do I submit the form? Submit it in the portal.',
              sourceIds: ['source-1'],
            },
          ],
        },
        'How do I submit the form?',
        sources,
      ),
    (error) => error instanceof AiPipelineError && error.errorName === 'AiOutputValidationError',
  );
  assert.throws(
    () =>
      materializeProviderAnswer(
        {
          kind: 'answered',
          content: 'To answer your question, submit it in the portal.',
          citationSegments: [
            {
              markdown: 'To answer your question, submit it in the portal.',
              sourceIds: ['source-1'],
            },
          ],
        },
        'How do I submit the form?',
        sources,
      ),
    (error) => error instanceof AiPipelineError && error.errorName === 'AiOutputValidationError',
  );
});

void test('rejects internal pipeline state even when it is not used as an opening', () => {
  assert.throws(
    () =>
      materializeProviderAnswer(
        {
          kind: 'answered',
          content: 'Try again later because the provider returned an error.',
          citationSegments: [
            {
              markdown: 'Try again later because the provider returned an error.',
              sourceIds: ['source-1'],
            },
          ],
        },
        'What should I do?',
        sources,
      ),
    (error) => error instanceof AiPipelineError && error.errorName === 'AiOutputValidationError',
  );
  assert.throws(
    () =>
      materializeProviderAnswer(
        {
          kind: 'answered',
          content: 'Submit the form.\n\nGrounding sources:\n1. Handbook',
          citationSegments: [
            {
              markdown: 'Submit the form.\n\nGrounding sources:\n1. Handbook',
              sourceIds: ['source-1'],
            },
          ],
        },
        'How do I submit the form?',
        sources,
      ),
    (error) => error instanceof AiPipelineError && error.errorName === 'AiOutputValidationError',
  );
});

void test('rejects unknown citations and every uncited segment for retrieved evidence', () => {
  assert.equal(
    normalizeCitationSegments(
      [{ markdown: 'Unsupported citation.', sourceIds: ['unknown'] }],
      sources,
    ),
    undefined,
  );
  assert.deepEqual(
    normalizeCitationSegments(
      [
        { markdown: 'Grounded claim.', sourceIds: ['source-1'] },
        { markdown: 'Which office are you in?', sourceIds: [] },
      ],
      sources,
    ),
    [
      { markdown: 'Grounded claim.', sourceIds: ['source-1'] },
      { markdown: 'Which office are you in?', sourceIds: [] },
    ],
  );
  assert.equal(
    normalizeCitationSegments(
      [
        { markdown: 'Grounded claim.', sourceIds: ['source-1'] },
        { markdown: 'Uncited company claim.', sourceIds: [] },
      ],
      sources,
    ),
    undefined,
  );
  assert.throws(
    () =>
      materializeProviderAnswer(
        { kind: 'answered', content: 'Uncited answer.', citationSegments: [] },
        'What is required?',
        sources,
      ),
    (error) => error instanceof AiPipelineError && error.errorName === 'AiCitationValidationError',
  );
});

void test('owns a fixed failure response with no citation metadata', () => {
  assert.deepEqual(materializeFailedAnswer(), {
    kind: 'failed',
    content: ASSISTANT_FAILURE_RESPONSE,
    citationSegments: [],
  });
});
