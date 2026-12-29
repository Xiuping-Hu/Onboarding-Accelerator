import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import { NextRequest } from 'next/server';
import type { ChatResponse, SourceProvenance } from '@onboarding/shared';
import { UNSUPPORTED_INFORMATION_RESPONSE } from '../../../lib/assistantResponsePolicy';
import { createAnswerProvider } from '../../infrastructure/ai/answerProviderFactory';
import { NoopLogService } from '../../logService';
import { InMemorySessionRepository } from '../../sessionRepository';
import { SourceLinkService } from '../../sourceLinkService';
import { AskService } from '../ask/ask.service';
import { createChatController } from '../chat/chat.controller';
import { ChatService } from '../chat/chat.service';
import type { RagRetriever } from '../rag/rag.service';

const environment = process.env;
beforeEach(() => {
  process.env = { NODE_ENV: 'test', DEPLOYMENT_PROFILE: 'hobby' };
});
afterEach(() => {
  process.env = environment;
});

const prompt = 'Where can I register my laptop?';
const source: SourceProvenance = {
  id: 'device-guide',
  title: 'IT',
  sourceType: 'knowledge_base',
  excerpt: 'Register your laptop in the device portal.',
  metadata: { accessScope: 'staff', sourceVersionId: 'v1' },
};

function provider(aiProvider: 'openai' | 'deepseek' = 'openai') {
  return createAnswerProvider({
    aiProvider,
    openAiApiKey: 'test-openai',
    openAiTimeoutMs: 1_000,
    openAiMaxRetries: 0,
    openAiModel: 'test',
    deepSeekApiKey: 'test-deepseek',
    deepSeekModel: 'test',
    deepSeekBaseUrl: 'https://example.invalid',
  });
}

void test('Hobby offers only bounded, cited text excerpts and no structured generation', async () => {
  for (const name of ['openai', 'deepseek'] as const) {
    const answers = provider(name);
    const result = await answers.answer({
      prompt,
      sources: [
        { ...source, id: 'empty', excerpt: '   ' },
        { ...source, id: 'unsafe', excerpt: 'I approved your access request.' },
        { ...source, excerpt: source.excerpt + ' ![track](https://example.invalid/image)' },
        ...['a', 'b', 'c', 'd'].map((id) => ({ ...source, id, excerpt: id + '*'.repeat(5_000) })),
      ],
    });
    assert.equal(result.kind, 'answered');
    assert.match(result.content, /Register your laptop/);
    assert.doesNotMatch(result.content, /!\[|approved your access/);
    assert.ok(result.content.length <= 2_000);
    assert.deepEqual(
      result.citationSegments.map((segment) => segment.sourceIds),
      [[source.id], ['a'], ['b']],
    );
    assert.equal(result.usage, undefined);
    assert.equal(answers.generateStructured, undefined);
  }
});

void test('Hobby reports missing evidence with no citations', async () => {
  const rag: RagRetriever = {
    async retrieve(query) {
      return { query, sources: [], knowledgeBaseSources: [], webSources: [] };
    },
  };
  const ask = new AskService(rag, provider(), new NoopLogService());
  const result = await ask.ask({ question: prompt }, 'user');
  assert.equal(result.answer, UNSUPPORTED_INFORMATION_RESPONSE);
  assert.deepEqual(result.sources, []);
  assert.deepEqual(result.citationSegments, []);
});

void test('ask and streaming chat recheck permissions for Hobby excerpts without reading other sessions', async (t) => {
  const sessions = new InMemorySessionRepository();
  const reads = t.mock.method(sessions, 'list');
  const session = await sessions.create({}, 'user');
  let revoke = false;
  let scopes = ['staff'];
  const grant = async () => scopes;
  const rag: RagRetriever = {
    async retrieve(query, options) {
      assert.deepEqual(options.allowedAccessScopes, ['staff']);
      if (revoke) scopes = ['all_users'];
      return { query, sources: [source], knowledgeBaseSources: [source], webSources: [] };
    },
  };
  const links = new SourceLinkService({ resolveSource: async () => source }, grant);
  const logs = new NoopLogService();
  const ask = new AskService(rag, provider(), logs, grant, links, undefined, sessions);
  const chat = createChatController(
    new ChatService(sessions, rag, provider(), logs, undefined, links, grant),
  );
  for (revoke of [false, true]) {
    const result = await ask.ask({ question: prompt }, 'user');
    scopes = ['staff'];
    const stream = await chat.send({
      request: new NextRequest('http://localhost/api/sessions/' + session.id + '/chat', {
        method: 'POST',
        headers: { accept: 'text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify({ message: prompt }),
      }),
      params: { sessionId: session.id },
      user: { id: 'user' },
      requestId: 'test',
    });
    assert.equal(stream.kind, 'stream');
    const text = await new Response(stream.body).text();
    const frame = text.match(/event: message\ndata: ([^\n]+)/);
    assert.ok(frame);
    const response = JSON.parse(frame[1]!) as ChatResponse;
    if (revoke) {
      assert.doesNotMatch(JSON.stringify([result, response]), /device portal|device-guide/);
    } else {
      assert.match(result.answer, /device portal/);
      assert.equal(result.sources[0]?.href, '/api/sources/device-guide?version=v1');
      assert.equal(response.message.content, result.answer);
      assert.deepEqual(response.message.citationSegments, result.citationSegments);
      assert.deepEqual(response.sources, result.sources);
      assert.equal(response.usage, undefined);
    }
  }
  assert.equal(reads.mock.callCount(), 0);
});
