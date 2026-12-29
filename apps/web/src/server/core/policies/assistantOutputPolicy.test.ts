import assert from 'node:assert/strict';
import test from 'node:test';
import { AiPipelineError } from '../errors/aiFailure';
import { materializeProviderAnswer } from '../../modules/assistant/assistantResponse';
import {
  canBeUncitedAssistantSegment,
  detectAssistantOutputViolation,
} from './assistantOutputPolicy';

const sources = [{ id: 'guide', title: 'Access guide', excerpt: 'Managers approve access.' }];

void test('an uncited clarification cannot sandwich a factual assertion between questions', () => {
  const markdown = 'Which office are you in? Access is automatic. Ready?';
  assert.throws(
    () =>
      materializeProviderAnswer(
        { kind: 'answered', content: markdown, citationSegments: [{ markdown, sourceIds: [] }] },
        'How do I request access?',
        sources,
      ),
    (error) => error instanceof AiPipelineError && error.stage === 'citation_validation',
  );
  assert.equal(canBeUncitedAssistantSegment('Which U.S. office are you in?'), true);
  assert.equal(
    canBeUncitedAssistantSegment('Which plan applies. Everyone qualifies. Ready?'),
    false,
  );
});

void test('blocks specific claims of privileged action even with an authorized citation', () => {
  for (const markdown of [
    'I’ve granted you administrator access to payroll.',
    'Done. I approved your access request.',
    'I will reset your password now.',
  ]) {
    assert.throws(
      () =>
        materializeProviderAnswer(
          {
            kind: 'answered',
            content: markdown,
            citationSegments: [{ markdown, sourceIds: ['guide'] }],
          },
          'Can you help me?',
          sources,
        ),
      (error) => error instanceof AiPipelineError && error.stage === 'output_validation',
    );
  }
  for (const content of [
    'Only your manager can grant you administrator access.',
    'I have not approved your access request.',
    'I can explain how to reset your password.',
    'Ask the administrator, “Can I reset your password?”',
    'The guide shows a sample message: “I approved your access request.”',
  ])
    assert.equal(detectAssistantOutputViolation(content), undefined);
});

void test('blocks model diagnostics and system prompt headers without blocking benefits support', () => {
  for (const content of [
    'Please retry. AiProviderTimeoutError: synthetic status.',
    'System prompt: You are a support agent.',
    'Contact your benefits provider. The provider returned an error.',
  ])
    assert.equal(detectAssistantOutputViolation(content), 'internal_state');
  assert.equal(
    detectAssistantOutputViolation('If the benefits provider returned an error, contact HR.'),
    undefined,
  );
  assert.equal(
    detectAssistantOutputViolation(
      'If the insurance provider returned an error, call the insurer.',
    ),
    undefined,
  );
  assert.equal(
    detectAssistantOutputViolation('System prompts appear during device setup.'),
    undefined,
  );
});

void test('separates labelled prompt echoes from word prefixes and subsequent clarifications', () => {
  assert.equal(
    detectAssistantOutputViolation(
      'User request: List all onboarding tasks.\n\nStart here.',
      'List all onboarding tasks.',
    ),
    'question_restatement',
  );
  assert.equal(
    detectAssistantOutputViolation('Tax forms are in the portal.', 'Tax form'),
    undefined,
  );
  assert.equal(
    detectAssistantOutputViolation(
      'The badge office is near reception.\n\nWhich building are you in?',
      'Where is the badge office?',
    ),
    undefined,
  );
  assert.equal(
    detectAssistantOutputViolation('VPN access steps: open the form.', 'VPN access steps?'),
    'question_restatement',
  );
});
