import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { ChatMessage } from '@onboarding/shared';
import { createPrismaClient } from '../../infrastructure/prisma/prismaClient';
import { PrismaSessionRepository } from '../../postgresSessionRepository';
import { FileSessionRepository, type SessionRepository } from '../../sessionRepository';
import { withMigratedDatabase } from '../../testing/migratedDatabase';
import { readAssistantMemory } from './assistantMemory';

const now = Date.parse('2026-11-24T09:00:00.000Z');
const day = 86_400_000;
const ownerId = 'learner';
const unavailable = { status: 'unavailable', preferences: {}, chatHistory: [] };
const user = (content: string, age = 500) => ({
  id: 'private-message-id',
  role: 'user',
  content,
  createdAt: new Date(now - age).toISOString(),
});

void test('the memory projection fails closed without loading full archives as a fallback', async () => {
  let listed = false;
  const sessions = {
    list: async () => {
      listed = true;
      return [];
    },
    readMemoryWindow: async () => {
      throw new Error('private SQL error');
    },
  };
  const compatible: Pick<SessionRepository, 'list'> = sessions;
  assert.deepEqual(await readAssistantMemory(compatible, { ownerId }, now), unavailable);
  assert.equal(listed, false);
});

void test('file and Prisma agree on untrusted references, command ties and expiry', async (t) => {
  const dir = await mkdtemp(join(import.meta.dirname, '.memory-parity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prior = (content: string, age: number): ChatMessage => ({
    ...user(content, age),
    id: randomUUID(),
    role: 'user',
    sources: [{ id: 'PRIVATE_SOURCE', title: 'PRIVATE_TITLE', excerpt: 'PRIVATE_FACT' }],
    roadmapReferences: [
      { nodeId: 'PRIVATE_NODE', title: 'PRIVATE_TITLE', summary: 'PRIVATE_FACT' },
    ],
  });
  const exercise = async (sessions: SessionRepository) => {
    const save = async (chatHistory: ChatMessage[], updated: number, owner = ownerId) => {
      const session = await sessions.create({}, owner);
      return sessions.save(
        { ...session, chatHistory, updatedAt: new Date(now - updated).toISOString() },
        owner,
      );
    };
    const archived = await save(
      [
        prior('Remember I prefer English.', 90 * day),
        prior('Remember I prefer paragraphs.', 90 * day + 1),
        prior('Remember I prefer Afrikaans.', -2),
      ],
      100,
    );
    const active = await save(
      [
        prior('Remember I prefer short answers.', 90 * day),
        prior('Where is the expired form?', day + 1),
        prior('Where is the access form?', day),
        { ...prior('PRIVATE_ANSWER', 100), role: 'assistant' },
        prior('Where is the future form?', -2),
      ],
      50,
    );
    await save([prior('Remember I prefer Chinese.', 1)], 1, 'other');
    const input = { ownerId, sessionId: active.id, currentMessage: 'Who approves it?' };
    const read = (time = now) => readAssistantMemory(sessions, input, time);
    assert.deepEqual(
      await readAssistantMemory(sessions, { ...input, ownerId: 'other' }, now),
      unavailable,
    );
    const initial = await read();
    assert.equal(initial.status, 'ready');
    assert.ok(initial.chatHistory.every((message) => message.role === 'user'));
    assert.deepEqual(
      initial.chatHistory.map((m) => JSON.parse(m.content)),
      [
        { replyPreferences: { length: 'concise', language: 'English' } },
        { untrustedPriorQuestion: 'Where is the access form?' },
      ],
    );
    assert.doesNotMatch(JSON.stringify(initial), /PRIVATE|Afrikaans|Chinese/);
    const pending = await readAssistantMemory(
      sessions,
      { ...input, currentMessage: 'Forget my language preference.' },
      now,
    );
    assert.deepEqual(pending.preferences, { length: 'concise' });
    assert.doesNotMatch(JSON.stringify(pending), /English|PRIVATE|access form/);
    assert.deepEqual(await read(now + 1), { status: 'ready', preferences: {}, chatHistory: [] });
    await sessions.save(
      { ...archived, title: 'Edited', updatedAt: new Date(now).toISOString() },
      ownerId,
    );
    const afterEdit = await read();
    const tied = await save(
      [
        prior('Remember I prefer Chinese.', 90 * day),
        prior('Forget my length preference.', 90 * day),
        prior('Remember I prefer short answers.', 90 * day),
      ],
      0,
    );
    assert.deepEqual((await read()).preferences, {});
    await sessions.delete(tied.id, ownerId);
    assert.deepEqual((await read()).preferences, initial.preferences);
    const forgotten = await save([prior('Forget all my preferences.', 1)], 0);
    assert.deepEqual((await read()).preferences, {});
    await sessions.delete(archived.id, ownerId);
    await sessions.delete(forgotten.id, ownerId);
    assert.deepEqual((await read()).preferences, { length: 'concise' });
    await sessions.delete(active.id, ownerId);
    assert.deepEqual(await read(), unavailable);
    assert.deepEqual(afterEdit, initial);
    return initial;
  };
  const file = await exercise(new FileSessionRepository(join(dir, 'sessions.json')));
  await withMigratedDatabase(async (connectionString) => {
    const db = createPrismaClient({ connectionString, max: 1, ssl: false });
    try {
      const projected = await exercise(new PrismaSessionRepository(db));
      assert.deepEqual(projected, file);
    } finally {
      await db.$disconnect();
    }
  });
});

void test('Prisma projects only bounded owner candidates and never restores preferences on overflow', async (t) => {
  await withMigratedDatabase(async (connectionString) => {
    const db = createPrismaClient({ connectionString, max: 1, ssl: false });
    try {
      const repository = new PrismaSessionRepository(db);
      const legacy: Pick<SessionRepository, 'list'> = { list: (owner) => repository.list(owner) };
      const projected = new PrismaSessionRepository(db);
      projected.list = async () => {
        throw new Error('full archive read');
      };
      const save = async (history: ReturnType<typeof user>[], owner = ownerId) => {
        const { id } = await db.onboardingSession.create({
          data: {
            id: randomUUID(),
            ownerId: owner,
            title: 'PRIVATE_TITLE',
            createdAt: new Date(0),
            updatedAt: new Date(0),
            chatHistory: history,
            guide: { nodes: { hidden: { title: 'PRIVATE_GUIDE', summary: 'g'.repeat(64000) } } },
          },
          select: { id: true },
        });
        return id;
      };
      const foreign = await save(
        [user('Remember I prefer Afrikaans'), user('Where is payroll?')],
        'other',
      );
      const archived = await save([
        user('Remember I prefer English.', 90 * day),
        user('请记住我偏好分点回答', 10 * day),
        user('Remember I prefer detailed answers', 90 * day + 1),
        user('Where is the private archive?'),
        { ...user('Remember I prefer Chinese'), role: 'assistant' },
        user('Remember I prefer detailed answers' + ' '.repeat(256)),
        user('PRIVATE_BODY' + 'x'.repeat(64000)),
      ]);
      const sessionId = await save([
        user('Where is the ninth message?'),
        user('Where is the expired form?', day + 1),
        user('Where is the handbook?', day),
        ...Array.from({ length: 6 }, () => ({ ...user('PRIVATE_ANSWER'), role: 'assistant' })),
      ]);
      const input = { ownerId, sessionId };
      const read = () => readAssistantMemory(projected, input, now);
      const initial = await read();
      assert.equal(initial.status, 'ready');
      assert.deepEqual(initial.preferences, { language: 'English', format: 'bullet points' });
      assert.deepEqual(
        initial.chatHistory.slice(1).map((m) => JSON.parse(m.content)),
        [{ untrustedPriorQuestion: 'Where is the handbook?' }],
      );
      assert.deepEqual(initial, await readAssistantMemory(legacy, input, now));
      assert.deepEqual(
        await readAssistantMemory(projected, { ownerId, sessionId: foreign }, now),
        unavailable,
      );
      assert.deepEqual(
        await readAssistantMemory(projected, { ownerId }, now),
        await readAssistantMemory(legacy, { ownerId }, now),
      );
      assert.deepEqual((await readAssistantMemory(projected, input, now + 1)).preferences, {
        format: 'bullet points',
      });
      const window = await projected.readMemoryWindow({
        ownerId,
        sessionId,
        now,
        includeRecent: true,
      });
      assert.ok(window);
      assert.equal(window.preferenceCandidates?.length, 2);
      assert.equal(window.recent.length, 1);
      assert.doesNotMatch(
        JSON.stringify(window),
        /PRIVATE|private|payroll|Afrikaans|ninth|expired|Chinese|detailed/,
      );
      const beforeBytes = Buffer.byteLength(JSON.stringify(await legacy.list(ownerId)));
      const afterBytes = Buffer.byteLength(JSON.stringify(window));
      assert.ok(beforeBytes > 192_000);
      assert.ok(afterBytes < 1024);
      t.diagnostic(
        `Serialized fixture in bytes, full list ${beforeBytes}, memory projection ${afterBytes}`,
      );
      const noQuestions = await projected.readMemoryWindow({
        ownerId,
        sessionId,
        now,
        includeRecent: false,
      });
      assert.deepEqual(noQuestions?.recent, []);
      const forget = await save([user('  PLEASE   FORGET my language preference!', 300)]);
      assert.deepEqual((await read()).preferences, { format: 'bullet points' });
      await repository.delete(forget, ownerId);
      assert.deepEqual((await read()).preferences, initial.preferences);
      const correction = await save([
        user('请忘记我的格式偏好。', 100),
        user('Save my preference for replies in Afrikaans.', 100),
      ]);
      assert.deepEqual((await read()).preferences, { language: 'Afrikaans' });
      await repository.delete(correction, ownerId);

      // All stored turns count. The 16 earlier messages and 4080 padding turns exactly fill the budget.
      const padding = await save(
        Array.from({ length: 4080 }, () => ({ ...user('ignored', 100 * day), role: 'assistant' })),
      );
      assert.deepEqual(await read(), initial);
      const revoked = await save([user('Forget all my preferences.', 1)]);
      const overflow = await read();
      assert.equal(overflow.status, 'limited');
      assert.deepEqual(overflow.preferences, {});
      assert.deepEqual(overflow.chatHistory, initial.chatHistory.slice(1));
      const limited = await projected.readMemoryWindow({
        ownerId,
        sessionId,
        now,
        includeRecent: true,
      });
      assert.equal(limited?.preferenceCandidates, null);
      assert.deepEqual(await readAssistantMemory(projected, { ownerId }, now), {
        status: 'limited',
        preferences: {},
        chatHistory: [],
      });
      await repository.delete(padding, ownerId);
      assert.deepEqual((await read()).preferences, {});
      await repository.delete(revoked, ownerId);
      assert.deepEqual((await read()).preferences, initial.preferences);
      await repository.delete(archived, ownerId);
      assert.deepEqual((await read()).preferences, {});
      await db.onboardingSession.update({ where: { id: foreign }, data: { chatHistory: {} } });
      assert.equal((await read()).status, 'ready');
      await db.onboardingSession.update({ where: { id: sessionId }, data: { chatHistory: {} } });
      assert.deepEqual(await read(), unavailable);
    } finally {
      await db.$disconnect();
    }
  });
});
