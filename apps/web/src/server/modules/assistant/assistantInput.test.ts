import assert from 'node:assert/strict';
import test from 'node:test';
import { AskBodySchema } from '../ask/ask.dto';
import { ChatBodySchema } from '../chat/chat.dto';
import { StartRagWorkflowBodySchema } from '../rag-workflows/ragWorkflow.dto';

void test('Hobby caps ask, chat and workflow messages before retrieval without changing standard limits', (t) => {
  const env = process.env;
  process.env = { NODE_ENV: 'test', DEPLOYMENT_PROFILE: 'hobby' };
  t.after(() => {
    process.env = env;
  });
  for (const parse of [
    (question: string) => AskBodySchema.safeParse({ question }),
    (message: string) => ChatBodySchema.safeParse({ message }),
    (message: string) => StartRagWorkflowBodySchema.safeParse({ message, clientRequestId: 'a' }),
  ]) {
    process.env.DEPLOYMENT_PROFILE = 'hobby';
    assert.equal(parse('a'.repeat(4_000)).success, true);
    assert.equal(parse('a'.repeat(4_001)).success, false);
    process.env.DEPLOYMENT_PROFILE = 'standard';
    assert.equal(parse('a'.repeat(4_001)).success, true);
  }
});
