import assert from 'node:assert/strict';
import test from 'node:test';
import { ASSISTANT_FAILURE_RESPONSE } from '../../../lib/assistantResponsePolicy';
import { AiPipelineError } from '../../core/errors/aiFailure';
import type { AnswerProvider } from '../../core/ports/answerProvider';
import { NoopLogService, type AiFailureLogInput, type AiUsageLogInput } from '../../logService';
import type { RagRetriever } from '../rag/rag.service';
import { InMemorySessionRepository } from '../../sessionRepository';
import { SourceLinkService, type SourceLinkResolver } from '../../sourceLinkService';
import { ChatService, normalizeCitationSegments } from './chat.service';

void test('chat passes only current-owner preference hints and a safe prior question to the provider', async () => {
  const sessions = new InMemorySessionRepository();
  const time = new Date(Date.now() - 1_000).toISOString();
  for (const [ownerId, language] of [
    ['owner', 'Chinese'],
    ['other', 'English'],
  ] as const) {
    const previous = await sessions.create({ title: 'Previous' }, ownerId);
    previous.chatHistory.push({
      id: 'preference',
      role: 'user',
      content: 'Remember I prefer ' + language,
      createdAt: time,
    });
    await sessions.save(previous, ownerId);
  }
  const active = await sessions.create({ title: 'Active' }, 'owner');
  active.chatHistory.push(
    { id: 'one', role: 'user', content: 'Where is the handbook?', createdAt: time },
    {
      id: 'two',
      role: 'assistant',
      content: 'Restricted old answer',
      createdAt: time,
      citationSegments: [{ markdown: 'Private evidence', sourceIds: ['hidden'] }],
    },
  );
  await sessions.save(active, 'owner');
  const histories: unknown[] = [];
  const chat = new ChatService(sessions, ragWithSources([]), {
    answer: async (request) => {
      histories.push(request.chatHistory?.map((message) => [message.role, message.content]));
      return { kind: 'unsupported', subject: 'unknown' };
    },
  });
  await chat.chat(
    active.id,
    { sessionId: active.id, message: 'Where can I find it?', webSearchEnabled: false },
    'owner',
  );
  assert.deepEqual(histories[0], [
    ['user', JSON.stringify({ replyPreferences: { language: 'Chinese' } })],
    ['user', JSON.stringify({ untrustedPriorQuestion: 'Where is the handbook?' })],
  ]);
  const saved = await sessions.get(active.id, 'owner');
  assert.equal(saved.chatHistory.length, 4);
  assert.equal(saved.chatHistory[1]?.content, 'Restricted old answer');
  assert.doesNotMatch(JSON.stringify(saved), /replyPreferences|untrustedPriorQuestion/);

  sessions.list = async () => {
    throw new Error('memory unavailable');
  };
  await chat.chat(
    active.id,
    { sessionId: active.id, message: 'What about it?', webSearchEnabled: false },
    'owner',
  );
  assert.deepEqual(histories[1], []);
});

void test('normalizes structured citations only when every source ID was retrieved', () => {
  const sources = [{ id: 'source-1', title: 'Handbook', excerpt: 'Approved evidence.' }];

  assert.deepEqual(
    normalizeCitationSegments(
      [{ markdown: '  Grounded answer.  ', sourceIds: ['source-1', 'source-1'] }],
      sources,
    ),
    [{ markdown: 'Grounded answer.', sourceIds: ['source-1'] }],
  );
  assert.equal(
    normalizeCitationSegments(
      [{ markdown: 'Unknown evidence.', sourceIds: ['not-retrieved'] }],
      sources,
    ),
    undefined,
  );
  assert.equal(
    normalizeCitationSegments([{ markdown: 'Missing citation.', sourceIds: [] }], sources),
    undefined,
  );
});

void test('chat persists an explicit roadmap node reference and uses its evidence', async () => {
  const ownerId = 'reference-user';
  const sessions = new InMemorySessionRepository();
  const session = await sessions.create({ title: 'Reference test' }, ownerId);
  const now = new Date().toISOString();
  session.guide.rootNodeIds = ['node-access'];
  session.guide.nodes['node-access'] = {
    id: 'node-access',
    title: 'Tools & Access',
    summary: 'Set up approved systems.',
    children: [],
    depth: 0,
    status: 'generated',
    sources: [
      {
        id: 'source-access',
        title: 'Access policy',
        excerpt: 'Use the approved access request process.',
        sourceType: 'knowledge_base',
      },
    ],
    canExpand: false,
    maxDepth: 0,
    createdAt: now,
    updatedAt: now,
  };
  await sessions.save(session, ownerId);

  const rag: RagRetriever = {
    retrieve: async (query) => ({
      query,
      sources: [
        {
          id: 'source-unused',
          title: 'Uncited retrieval result',
          excerpt: 'This source is retrieved but not used in the answer.',
        },
      ],
      knowledgeBaseSources: [],
      webSources: [],
    }),
  };
  let answerSourceIds: string[] = [];
  const answers: AnswerProvider = {
    answer: async ({ sources }) => {
      answerSourceIds = sources.map((source) => source.id);
      return {
        kind: 'answered',
        content: 'Use the referenced roadmap evidence.',
        citationSegments: [
          { markdown: 'Use the referenced roadmap evidence.', sourceIds: ['source-access'] },
        ],
      };
    },
  };

  const response = await new ChatService(sessions, rag, answers).chat(
    session.id,
    {
      sessionId: session.id,
      message: 'What do I do here?',
      webSearchEnabled: false,
      referencedNodeId: 'node-access',
    },
    ownerId,
  );

  assert.deepEqual(answerSourceIds, ['source-access', 'source-unused']);
  assert.deepEqual(
    response.sources.map((source) => source.id),
    ['source-access'],
  );
  assert.deepEqual(response.focusStepIds, ['node-access']);
  assert.equal(response.session?.chatHistory[0]?.roadmapReferences?.[0]?.title, 'Tools & Access');
  assert.equal(response.session?.chatHistory[0]?.guideNodeIds?.[0], 'node-access');
  assert.deepEqual(response.message.citationSegments, [
    { markdown: 'Use the referenced roadmap evidence.', sourceIds: ['source-access'] },
  ]);
  assert.equal(
    response.session?.chatHistory[1]?.sources?.[0]?.excerpt,
    'Use the approved access request process.',
  );
  assert.equal(response.session?.chatHistory[1]?.sources?.[0]?.href, '/api/sources/source-access');

  const persistedSession = await sessions.get(session.id, ownerId);
  assert.equal(
    persistedSession.chatHistory[1]?.sources?.[0]?.excerpt,
    'Evidence is resolved after the current access policy is checked.',
  );
  assert.equal(persistedSession.chatHistory[1]?.sources?.[0]?.href, undefined);
  assert.deepEqual(persistedSession.chatHistory[1]?.citationSegments, [
    { markdown: 'Use the referenced roadmap evidence.', sourceIds: ['source-access'] },
  ]);
});

void test('chat keeps earlier source links authorized after each new response', async () => {
  const ownerId = 'source-history-user';
  const sessions = new InMemorySessionRepository();
  const session = await sessions.create({ title: 'Source history' }, ownerId);
  const retrievedSource = {
    id: 'handbook-chunk',
    title: 'Employee handbook',
    excerpt: 'Complete the first-week checklist.',
    uri: 'kb://handbook',
    sourceType: 'knowledge_base' as const,
    metadata: { rootSourceId: 'handbook', accessScope: 'engineering', sectionKey: 'first-week' },
  };
  const retrievalScopes: Array<string[] | undefined> = [];
  const rag: RagRetriever = {
    retrieve: async (query, options) => {
      retrievalScopes.push(options.allowedAccessScopes);
      return {
        query,
        sources: [retrievedSource],
        knowledgeBaseSources: [retrievedSource],
        webSources: [],
      };
    },
  };
  const answers: AnswerProvider = {
    answer: async ({ sources }) => ({
      kind: 'answered',
      content: 'Complete the first-week checklist.',
      citationSegments: [
        { markdown: 'Complete the first-week checklist.', sourceIds: [sources[0]!.id] },
      ],
    }),
  };
  let accessScopeLookups = 0;
  const resolveAccessScopes = async () => {
    accessScopeLookups += 1;
    return ['engineering'];
  };
  let historicalSourceLookups = 0;
  const sourceLinks = new SourceLinkService(
    {
      resolveSource: async (sourceId, options) => {
        historicalSourceLookups += 1;
        assert.equal(sourceId, 'handbook-chunk');
        assert.deepEqual(options.allowedAccessScopes, ['engineering']);
        return { ...retrievedSource };
      },
    },
    resolveAccessScopes,
  );
  const chat = new ChatService(
    sessions,
    rag,
    answers,
    new NoopLogService(),
    undefined,
    sourceLinks,
    resolveAccessScopes,
  );

  await chat.chat(
    session.id,
    { sessionId: session.id, message: 'What comes first?', webSearchEnabled: false },
    ownerId,
  );
  const secondResponse = await chat.chat(
    session.id,
    { sessionId: session.id, message: 'What comes after that?', webSearchEnabled: false },
    ownerId,
  );
  const assistantMessages =
    secondResponse.session?.chatHistory.filter((message) => message.role === 'assistant') ?? [];

  // Each turn verifies permissions before retrieval and once at delivery.
  assert.equal(accessScopeLookups, 4);
  assert.deepEqual(retrievalScopes, [['engineering'], ['engineering']]);
  // Both live citations plus the older one on the second turn.
  assert.equal(historicalSourceLookups, 3);
  assert.equal(assistantMessages.length, 2);
  assert.ok(
    assistantMessages.every(
      (message) =>
        message.sources?.[0]?.href === '/api/sources/handbook-chunk?section=first-week' &&
        message.sources[0].id === message.citationSegments?.[0]?.sourceIds[0] &&
        message.sources[0].excerpt === 'Complete the first-week checklist.' &&
        message.sourceLinkStatus === undefined,
    ),
  );

  const persistedSession = await sessions.get(session.id, ownerId);
  assert.ok(
    persistedSession.chatHistory
      .filter((message) => message.role === 'assistant')
      .every(
        (message) =>
          message.sources?.[0]?.href === undefined &&
          message.sources?.[0]?.excerpt ===
            'Evidence is resolved after the current access policy is checked.',
      ),
  );
});

void test('chat returns application-owned unsupported copy without retrieval narration', async () => {
  const { response } = await runChat({
    answers: { answer: async () => ({ kind: 'unsupported', subject: 'information' }) },
    message: 'What is the private acquisition policy?',
  });

  assert.match(response.message.content, /ask your manager/i);
  assert.deepEqual(response.message.citationSegments, []);
  assert.deepEqual(response.sources, []);
  assert.doesNotMatch(
    response.message.content,
    /acquisition|retriev|source|context|model|provider/i,
  );
});

void test('chat does not resolve or show unavailable sources for an unsupported answer', async () => {
  let resolverCalls = 0;
  const { response } = await runChat({
    answers: { answer: async () => ({ kind: 'unsupported', subject: 'information' }) },
    sourceLinks: {
      resolveSources: async () => {
        resolverCalls += 1;
        throw new Error('source resolver should not run');
      },
      hydrateSession: async (session) => session,
    },
  });

  assert.equal(resolverCalls, 0);
  assert.deepEqual(response.sources, []);
  assert.equal(response.message.sourceLinkStatus, undefined);
});

void test('chat hides a named provider failure and records trusted correlation fields', async () => {
  const logs = new CapturingLogService();
  const { response, session } = await runChat({
    logs,
    answers: {
      answer: async () => {
        throw new AiPipelineError({
          errorName: 'AiProviderTimeoutError',
          stage: 'provider_timeout',
          provider: 'test-provider',
          retryable: true,
          sanitizedMessage: 'Provider status and internal detail.',
        });
      },
    },
  });

  assert.equal(response.message.content, ASSISTANT_FAILURE_RESPONSE);
  assert.doesNotMatch(
    response.message.content,
    /AiProviderTimeoutError|test-provider|internal detail|status|request-123/i,
  );
  assert.deepEqual(response.sources, []);
  assert.deepEqual(response.message.citationSegments, []);
  assert.equal(logs.failures.length, 1);
  assert.deepEqual(logs.failures[0], {
    errorName: 'AiProviderTimeoutError',
    stage: 'provider_timeout',
    provider: 'test-provider',
    retryable: true,
    sanitizedMessage: 'Provider status and internal detail.',
    operation: 'chat',
    userId: 'trusted-user',
    requestId: 'request-123',
    sessionId: session.id,
  });
});

void test('chat treats invalid citations as a private validation failure', async () => {
  const logs = new CapturingLogService();
  const { response } = await runChat({
    logs,
    rag: ragWithSources([{ id: 'authorized', title: 'Authorized', excerpt: 'Approved evidence.' }]),
    answers: {
      answer: async () => ({
        kind: 'answered',
        content: 'Use the policy.',
        citationSegments: [{ markdown: 'Use the policy.', sourceIds: ['not-authorized'] }],
      }),
    },
  });

  assert.equal(response.message.content, ASSISTANT_FAILURE_RESPONSE);
  assert.equal(logs.failures[0]?.errorName, 'AiCitationValidationError');
  assert.equal(logs.failures[0]?.userId, 'trusted-user');
});

void test('chat contains retrieval exceptions before they reach the client', async () => {
  const logs = new CapturingLogService();
  let answerCalled = false;
  const { response } = await runChat({
    logs,
    rag: {
      retrieve: async () => {
        throw new Error('database host and retrieval stack');
      },
    },
    answers: {
      answer: async () => {
        answerCalled = true;
        return { kind: 'unsupported', subject: 'unknown' };
      },
    },
  });

  assert.equal(answerCalled, false);
  assert.equal(response.message.content, ASSISTANT_FAILURE_RESPONSE);
  assert.doesNotMatch(response.message.content, /database|retrieval|stack/i);
  assert.equal(logs.failures[0]?.errorName, 'AiRetrievalError');
  assert.equal(logs.failures[0]?.stage, 'retrieval');
});

void test('chat returns a valid answer even when usage logging fails', async () => {
  const logs = new CapturingLogService();
  logs.throwOnUsage = true;
  const { response } = await runChat({
    logs,
    answers: {
      answer: async () => ({
        kind: 'answered',
        content: 'Open the IT portal.',
        citationSegments: [{ markdown: 'Open the IT portal.', sourceIds: [] }],
        usage: {
          model: 'test-model',
          inputTokens: 5,
          outputTokens: 4,
          totalTokens: 9,
        },
      }),
    },
  });

  assert.equal(response.message.content, 'Open the IT portal.');
});

void test('chat returns one safe response when failure logging also fails', async () => {
  const logs = new CapturingLogService();
  logs.throwOnFailure = true;
  const { response } = await runChat({
    logs,
    answers: {
      answer: async () => {
        throw new Error('provider stack and secret diagnostic');
      },
    },
  });

  assert.equal(response.message.content, ASSISTANT_FAILURE_RESPONSE);
  assert.doesNotMatch(response.message.content, /provider|stack|secret|diagnostic/i);
  assert.equal(
    response.session?.chatHistory.filter((message) => message.role === 'assistant').length,
    1,
  );
});

class CapturingLogService extends NoopLogService {
  readonly failures: AiFailureLogInput[] = [];
  readonly usage: AiUsageLogInput[] = [];
  throwOnFailure = false;
  throwOnUsage = false;

  override async recordAiFailure(input: AiFailureLogInput): Promise<void> {
    if (this.throwOnFailure) throw new Error('private failure log path');
    this.failures.push(input);
  }

  override async recordAiUsage(input: AiUsageLogInput): Promise<void> {
    if (this.throwOnUsage) throw new Error('private log path');
    this.usage.push(input);
  }
}

async function runChat({
  answers,
  logs = new CapturingLogService(),
  message = 'How do I request access?',
  rag = ragWithSources([]),
  sourceLinks,
}: {
  answers: AnswerProvider;
  logs?: CapturingLogService;
  message?: string;
  rag?: RagRetriever;
  sourceLinks?: SourceLinkResolver;
}) {
  const sessions = new InMemorySessionRepository();
  const session = await sessions.create({ title: 'Safe response test' }, 'trusted-user');
  const response = await new ChatService(sessions, rag, answers, logs, undefined, sourceLinks).chat(
    session.id,
    { sessionId: session.id, message, webSearchEnabled: false },
    'trusted-user',
    'request-123',
  );
  return { response, session, sessions };
}

function ragWithSources(
  sources: Awaited<ReturnType<RagRetriever['retrieve']>>['sources'],
): RagRetriever {
  return {
    retrieve: async (query) => ({
      query,
      sources,
      knowledgeBaseSources: sources,
      webSources: [],
    }),
  };
}
