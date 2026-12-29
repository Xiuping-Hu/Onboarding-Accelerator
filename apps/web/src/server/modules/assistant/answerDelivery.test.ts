import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourceProvenance } from '@onboarding/shared';
import { ASSISTANT_FAILURE_RESPONSE } from '../../../lib/assistantResponsePolicy';
import type { AnswerProvider } from '../../core/ports/answerProvider';
import { NoopLogService } from '../../logService';
import { InMemorySessionRepository } from '../../sessionRepository';
import { SourceLinkService } from '../../sourceLinkService';
import { AskService } from '../ask/ask.service';
import { ChatService } from '../chat/chat.service';
import type { RagRetriever } from '../rag/rag.service';

const original: SourceProvenance = {
  id: 'staff:rag:section',
  title: 'Restricted source',
  sourceType: 'knowledge_base',
  excerpt: 'Staff-only terms.',
  metadata: { rootSourceId: 'staff', accessScope: 'managers', sourceVersionId: 'v1' },
};

for (const operation of ['ask', 'chat'] as const) {
  void test(
    operation + ' does not send a question to retrieval or generation without any grant',
    async () => {
      const calls: string[] = [];
      const permissions = async () => [];
      const rag: RagRetriever = {
        async retrieve(query) {
          calls.push('retrieval');
          return { query, sources: [], knowledgeBaseSources: [], webSources: [] };
        },
      };
      const answers: AnswerProvider = {
        async answer() {
          calls.push('answer');
          throw new Error('No permission to process input.');
        },
      };
      const logs = new NoopLogService();
      const links = new SourceLinkService({ resolveSource: async () => null }, permissions);
      const message = 'Find my current team resources.';
      if (operation === 'ask') {
        const response = await new AskService(rag, answers, logs, permissions, links).ask(
          { question: message, webSearchEnabled: true },
          'owner',
        );
        assert.equal(response.answer, ASSISTANT_FAILURE_RESPONSE);
        assert.deepEqual(response.sources, []);
      } else {
        const sessions = new InMemorySessionRepository();
        const session = await sessions.create({}, 'owner');
        const response = await new ChatService(
          sessions,
          rag,
          answers,
          logs,
          undefined,
          links,
          permissions,
        ).chat(session.id, { sessionId: session.id, message, webSearchEnabled: true }, 'owner');
        assert.equal(response.message.content, ASSISTANT_FAILURE_RESPONSE);
        assert.deepEqual(response.sources, []);
      }
      assert.deepEqual(calls, []);
    },
  );

  for (const change of ['revoked', 'superseded', 'lookup-error'] as const) {
    void test(
      operation + ' checks current evidence before delivering a reply after ' + change,
      async () => {
        let complete = false;
        const permissions = async () => {
          if (complete && change === 'lookup-error') throw new Error('private membership failure');
          return complete && change === 'revoked' ? ['all_users'] : ['managers'];
        };
        const rag: RagRetriever = {
          async retrieve(query, options) {
            assert.deepEqual(options.allowedAccessScopes, ['managers']);
            return { query, sources: [original], knowledgeBaseSources: [original], webSources: [] };
          },
        };
        const answers: AnswerProvider = {
          async answer() {
            complete = true;
            return {
              kind: 'answered',
              content: 'Staff-only terms.',
              citationSegments: [{ markdown: 'Staff-only terms.', sourceIds: [original.id] }],
            };
          },
        };
        const links = new SourceLinkService(
          {
            resolveSource: async (_id, options) => {
              if (!options.allowedAccessScopes?.includes('managers')) return null;
              return change === 'superseded' && complete
                ? { ...original, metadata: { ...original.metadata, sourceVersionId: 'v2' } }
                : original;
            },
          },
          permissions,
        );
        const logs = new NoopLogService();
        const prompt = 'What is the current policy?';
        if (operation === 'ask') {
          const response = await new AskService(rag, answers, logs, permissions, links).ask(
            { question: prompt },
            'owner',
          );
          assert.equal(response.answer, ASSISTANT_FAILURE_RESPONSE);
          assert.doesNotMatch(
            JSON.stringify(response),
            /Staff-only|Restricted source|staff:rag:section|membership failure/,
          );
        } else {
          const sessions = new InMemorySessionRepository();
          const session = await sessions.create({}, 'owner');
          session.chatHistory.push({
            id: 'older',
            role: 'assistant',
            createdAt: new Date().toISOString(),
            content: 'Staff-only history.',
            sources: [original],
          });
          await sessions.save(session, 'owner');
          const response = await new ChatService(
            sessions,
            rag,
            answers,
            logs,
            undefined,
            links,
            permissions,
          ).chat(
            session.id,
            { sessionId: session.id, message: prompt, webSearchEnabled: false },
            'owner',
          );
          assert.equal(response.message.content, ASSISTANT_FAILURE_RESPONSE);
          assert.deepEqual(response.sources, []);
          assert.deepEqual(response.guideNodeIds, []);
          assert.doesNotMatch(
            JSON.stringify(response),
            /Staff-only|Restricted source|staff:rag:section|membership failure/,
          );
          assert.equal(
            (await sessions.get(session.id, 'owner')).chatHistory[0]?.content,
            'Staff-only history.',
          );
        }
      },
    );
  }
}
