import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage } from '@onboarding/shared';
import { sendAssistantChat } from '../../../../packages/assistant-sdk';
import {
  ASSISTANT_FAILURE_RESPONSE,
  UNSUPPORTED_INFORMATION_RESPONSE as referral,
  UNSUPPORTED_SERVICE_RESPONSE,
  UNSUPPORTED_UNKNOWN_RESPONSE,
} from '../lib/assistantResponsePolicy';
import { ChatService } from './modules/chat/chat.service';
import { GuideService } from './modules/guide/guide.service';
import { SessionService } from './modules/sessions/session.service';
import { InMemorySessionRepository } from './sessionRepository';
import { SourceLinkService } from './sourceLinkService';

const owner = 'owner';
const question = 'How much paid study leave does our company offer each year?';
const allowanceClaim = 'Employees receive 17 days of paid study leave each year.';
const procedureClaim =
  'Upload form SL-42 in the staff portal and send it to the department lead for approval.';
const access = async () => ['all_users'];

function pair(id: string, prompt: string, content: string): [ChatMessage, ChatMessage] {
  const createdAt = new Date(Date.now() - 1000).toISOString();
  return [
    { id: 'u-' + id, role: 'user', content: prompt, createdAt },
    {
      id: 'a-' + id,
      role: 'assistant',
      content,
      createdAt,
      sources: [],
      citationSegments: [{ markdown: content, sourceIds: [] }],
    },
  ];
}

void test('list, get, guide and update replace only old company claims in the returned view', async () => {
  const repo = new InMemorySessionRepository();
  const session = await repo.create({}, owner);
  const plain = pair('process', 'How do we apply for study leave at our company?', procedureClaim);
  delete plain[1].sources;
  delete plain[1].citationSegments;
  const structured = pair('structured', question, allowanceClaim);
  structured[1].content = referral;
  session.chatHistory = [...pair('number', question, allowanceClaim), ...plain, ...structured];
  const stored = structuredClone(session.chatHistory);
  await repo.save(session, owner);
  let grants = 0;
  const links = new SourceLinkService({ resolveSource: async () => null }, async () => {
    grants++;
    return [];
  });
  const sessions = new SessionService(repo, links);
  const guide = new GuideService(repo, undefined, links);
  for (const view of [
    (await sessions.list(owner))[0]!,
    await sessions.get(session.id, owner),
    (await guide.generateRoot(session.id, {}, owner)).session,
    await sessions.update(session.id, { title: 'Renamed' }, owner),
  ]) {
    assert.equal(view.chatHistory.length, stored.length);
    for (const [i, message] of view.chatHistory.entries()) {
      const original = stored[i]!;
      if (original.role === 'user') assert.deepEqual(message, original);
      else {
        assert.equal(message.content, referral);
        assert.equal(message.id, original.id);
        assert.equal(message.createdAt, original.createdAt);
        assert.deepEqual(message.citationSegments, []);
        assert.deepEqual(message.sources, []);
      }
    }
    assert.doesNotMatch(JSON.stringify(view), /17 days|SL-42/);
    assert.deepEqual(await links.hydrateSession(view, owner), view);
  }
  assert.equal(grants, 0);
  assert.deepEqual((await repo.get(session.id, owner)).chatHistory, stored);
});

void test('keeps ordinary chat, writing, clarifications, application messages and unpaired turns', async () => {
  const session = await new InMemorySessionRepository().create({}, owner);
  session.chatHistory.push(
    ...pair('hi', 'Hello', 'Hello! What can I help with?'),
    ...pair(
      'draft',
      'Draft an email asking our company for study leave.',
      'Dear HR, I would like to request 17 days off.',
    ),
    ...pair('clarify', question, 'Which office are you in?'),
    ...pair('generic', 'What is a company policy?', 'It is a rule adopted by an employer.'),
    ...pair('other', '公司提供多少天学习假？', '请咨询主管。'),
    pair('orphan', question, 'No preceding user request.')[1],
  );
  for (const [index, text] of [
    ASSISTANT_FAILURE_RESPONSE,
    referral,
    UNSUPPORTED_SERVICE_RESPONSE,
    UNSUPPORTED_UNKNOWN_RESPONSE,
  ].entries()) {
    const messages = pair('app' + index, question, text);
    messages[1].citationSegments = [];
    session.chatHistory.push(...messages);
  }
  const expected = structuredClone(session);
  const links = new SourceLinkService({ resolveSource: async () => null }, access);
  assert.deepEqual(await links.hydrateSession(session, owner), expected);
});

void test('a mixed history keeps verified citations and fails closed on broken bindings', async () => {
  const session = await new InMemorySessionRepository().create({}, owner);
  const source = { id: 'doc', title: 'Handbook', excerpt: allowanceClaim };
  for (const key of ['doc', 'revoked', 'missing']) {
    const messages = pair(key, question, allowanceClaim);
    if (key !== 'missing') messages[1].sources = [{ ...source, id: key }];
    messages[1].citationSegments = [
      { markdown: allowanceClaim, sourceIds: [key] },
      { markdown: 'Which office are you in?', sourceIds: [] },
    ];
    messages[1].content += '\n\nWhich office are you in?';
    session.chatHistory.push(...messages);
  }
  session.chatHistory.push(...pair('old', question, allowanceClaim));
  const links = new SourceLinkService(
    { resolveSource: async (id) => (id === 'doc' ? source : null) },
    access,
  );
  const { chatHistory } = await links.hydrateSession(session, owner);
  assert.deepEqual(chatHistory[1]?.citationSegments, session.chatHistory[1]?.citationSegments);
  assert.equal(chatHistory[3]?.sourceLinkStatus, 'unavailable');
  assert.equal(chatHistory[5]?.sourceLinkStatus, 'unavailable');
  assert.equal(chatHistory[7]?.content, referral);
});

void test('SDK recovers one saved turn with the same IDs, and later chat uses no old answer as evidence', async () => {
  const repo = new InMemorySessionRepository();
  const session = await repo.create({}, owner);
  const links = new SourceLinkService({ resolveSource: async () => null }, access);
  const sessions = new SessionService(repo, links);
  session.chatHistory.push(
    ...pair('earlier', 'How do we apply for study leave at our company?', procedureClaim),
  );
  await repo.save(session, owner);
  const previousSession = await sessions.get(session.id, owner);
  session.chatHistory.push(...pair('old', question, allowanceClaim));
  await repo.save(session, owner);
  const methods: string[] = [];
  const recovered = await sendAssistantChat(
    { sessionId: session.id, message: question, webSearchEnabled: false },
    {
      previousSession,
      fetch: async (_url, init) => {
        methods.push(init!.method!);
        if (init!.method === 'POST') throw new TypeError('Interrupted');
        return Response.json(await sessions.get(session.id, owner));
      },
    },
  );
  assert.deepEqual(methods, ['POST', 'GET']);
  assert.deepEqual(recovered.session?.chatHistory.slice(0, 2), previousSession.chatHistory);
  assert.equal(recovered.message.id, 'a-old');
  assert.equal(recovered.message.content, referral);
  const requests: unknown[] = [];
  const chat = new ChatService(
    repo,
    {
      retrieve: async (query) => ({ query, sources: [], knowledgeBaseSources: [], webSources: [] }),
    },
    {
      answer: async (input) => {
        requests.push(input);
        return { kind: 'unsupported', subject: 'unknown' };
      },
    },
    undefined,
    undefined,
    links,
    access,
  );
  const request = { sessionId: session.id, message: 'How about that?', webSearchEnabled: false };
  const response = await sendAssistantChat(request, {
    previousSession: recovered.session,
    fetch: async () => Response.json(await chat.chat(session.id, request, owner)),
  });
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify(requests), /17 days|SL-42/);
  assert.equal(response.session?.chatHistory.length, 6);
  assert.deepEqual(response.session?.chatHistory.slice(0, 4), recovered.session?.chatHistory);
  assert.equal(response.message.content, UNSUPPORTED_UNKNOWN_RESPONSE);
  const stored = await repo.get(session.id, owner);
  assert.equal(stored.chatHistory[1]?.content, procedureClaim);
  assert.equal(stored.chatHistory[3]?.content, allowanceClaim);
});
