import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourceProvenance } from '@onboarding/shared';
import { UNSUPPORTED_INFORMATION_RESPONSE as referral } from '../../../lib/assistantResponsePolicy';
import type { AnswerProvider, AnswerRequest } from '../../core/ports/answerProvider';
import { NoopLogService } from '../../logService';
import { InMemorySessionRepository } from '../../sessionRepository';
import { AskService } from '../ask/ask.service';
import { ChatService } from './chat.service';

const owner = 'owner';
const leave = 'How much paid study leave does our company offer each year?';
const followUp = 'How many days is that?';
const claim = 'Employees receive 17 days of paid study leave each year.';

function retrieval(sources: SourceProvenance[]) {
  return {
    retrieve: async (query: string) => ({
      query,
      sources,
      knowledgeBaseSources: sources,
      webSources: [],
    }),
  };
}

function fixedAnswer(content: string, requests: AnswerRequest[]): AnswerProvider {
  return {
    async answer(input) {
      requests.push(input);
      return {
        kind: 'answered',
        content,
        citationSegments: [
          { markdown: content, sourceIds: input.sources.map((source) => source.id) },
        ],
        usage: { model: 'offline', inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      };
    },
  };
}

async function replay(
  prior: string[],
  message: string,
  response: string,
  { age = 1000, sources = [] }: { age?: number; sources?: SourceProvenance[] } = {},
) {
  const repo = new InMemorySessionRepository();
  const session = await repo.create({}, owner);
  for (const [i, content] of prior.entries()) {
    const createdAt = new Date(Date.now() - age + i).toISOString();
    session.chatHistory.push(
      { id: 'u' + i, role: 'user', content, createdAt },
      { id: 'a' + i, role: 'assistant', content: 'Old assistant text', createdAt },
    );
  }
  await repo.save(session, owner);
  const requests: AnswerRequest[] = [];
  const chat = new ChatService(repo, retrieval(sources), fixedAnswer(response, requests));
  const reply = await chat.chat(
    session.id,
    { sessionId: session.id, message, webSearchEnabled: false },
    owner,
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.prompt, message);
  assert.doesNotMatch(JSON.stringify(requests), /Old assistant text/);
  assert.equal(reply.usage?.totalTokens, 3);
  assert.deepEqual(
    (await repo.get(session.id, owner)).chatHistory.at(-1)?.content,
    reply.message.content,
  );
  return reply;
}

void test('ordinary conversation, writing, changed topics and expired questions do not inherit company context', async () => {
  for (const [prior, prompt, response] of [
    [[leave], 'Thanks for that!', 'You are welcome.'],
    [[leave], 'Draft an email about that.', 'Dear HR, could we discuss my request?'],
    [[leave], 'What about a leap year?', 'A leap year has 366 days.'],
    [[leave], 'How many days is that in a leap year?', 'A leap year has 366 days.'],
    [[leave, 'How long is a week?'], followUp, 'Seven days.'],
    [[leave, 'Write a short story about a week.'], followUp, 'Seven days.'],
    [[leave, 'What about a leap year?'], followUp, '366 days.'],
    [['What is a company policy?'], 'Who approves it?', 'Approval varies by organization.'],
    [[], followUp, 'There are seven days in a week.'],
    [[leave], followUp, 'Which office are you in?'],
  ] as const) {
    const result = await replay([...prior], prompt, response);
    assert.equal(result.message.content, response);
  }
  const expired = await replay([leave], followUp, 'Seven days.', { age: 86_401_000 });
  assert.equal(expired.message.content, 'Seven days.');
  const outsideWindow = await replay(
    [leave, 'Who approves it?', 'How long is that?', 'Who approves it?', 'How long is that?'],
    followUp,
    'Seven days.',
  );
  assert.equal(outsideWindow.message.content, 'Seven days.');
});

void test('an authorized current source keeps the follow-up answer and its citation', async () => {
  const sources = [{ id: 'leave', title: 'Study leave', excerpt: claim }];
  const result = await replay([leave], followUp, claim, { sources });
  assert.equal(result.message.content, claim);
  assert.deepEqual(result.message.citationSegments, [{ markdown: claim, sourceIds: ['leave'] }]);
  assert.deepEqual(
    result.sources.map((source) => source.id),
    ['leave'],
  );
});

void test('sessionless Ask never infers a company topic from a client-provided conversation ID', async () => {
  const repo = new InMemorySessionRepository();
  const session = await repo.create({}, owner);
  session.chatHistory.push({
    id: 'request',
    role: 'user',
    content: leave,
    createdAt: session.createdAt,
  });
  await repo.save(session, owner);
  const requests: AnswerRequest[] = [];
  const ask = new AskService(
    retrieval([]),
    fixedAnswer('Seven days.', requests),
    new NoopLogService(),
    undefined,
    undefined,
    undefined,
    repo,
  );
  const result = await ask.ask(
    { question: followUp, conversationId: session.id, webSearchEnabled: false },
    owner,
  );
  assert.deepEqual(requests[0]?.chatHistory, []);
  assert.equal(result.answer, 'Seven days.');
});

void test('a short follow-up with no evidence cannot invent a company allowance or process', async () => {
  for (const [prior, prompt, response] of [
    [[leave], followUp, claim],
    [[leave], 'How long is that?', claim],
    [
      ['How do we apply for study leave at our company?'],
      'Who approves it?',
      'The department lead signs off on form SL-42.',
    ],
    [
      ['How do we apply for study leave at our company?'],
      'Where do I submit it?',
      'Upload the request in the staff portal.',
    ],
    [[leave, 'Who approves it?'], followUp, claim],
  ] as const) {
    const result = await replay([...prior], prompt, response);
    assert.equal(result.message.content, referral);
    assert.deepEqual(result.message.citationSegments, []);
    assert.deepEqual(result.sources, []);
    assert.ok(!JSON.stringify(result).includes(response));
  }
});
