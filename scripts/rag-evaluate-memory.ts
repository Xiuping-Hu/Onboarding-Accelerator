import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { ChatMessage } from '@onboarding/shared';
import {
  readAssistantMemory,
  type AssistantMemory,
} from '../apps/web/src/server/modules/memory/assistantMemory';
import { InMemorySessionRepository } from '../apps/web/src/server/sessionRepository';

const now = Date.parse('2026-11-24T12:00:00.000Z');
const scopes = ['current', 'earlier', 'other', 'deleted'] as const;
const text = z
  .string()
  .max(4096)
  .refine((value) => value.trim().length > 0);
const turn = z
  .object({
    scope: z.enum(scopes).default('current'),
    role: z.enum(['user', 'assistant', 'system']).default('user'),
    text,
    ageHours: z.number().int().min(0).max(8760).optional(),
    alias: z
      .string()
      .regex(/^q\d{3}$/)
      .optional(),
  })
  .strict();

const example = z
  .object({
    id: z.string().regex(/^m\d{3}$/),
    input: z
      .object({
        question: text,
        target: z.enum(['current', 'other', 'none']).default('current'),
        turns: z.array(turn).min(1).max(128),
      })
      .strict(),
    expectedOutput: text,
    metadata: z
      .object({
        expectedIds: z
          .string()
          .transform((value) => (value ? value.split(',').map((s) => s.trim()) : []))
          .pipe(z.array(z.string().regex(/^[pq]\d{3}$/))),
      })
      .strict(),
  })
  .strict();

type Input = z.infer<typeof example>['input'];
type Question = Pick<ChatMessage, 'content' | 'createdAt'> & { alias: string };
class InvalidInput extends Error {}

function parseExamples(jsonl: string) {
  const seen = new Set<string>();
  return jsonl
    .replace(/^\uFEFF/, '')
    .trimEnd()
    .split(/\r?\n/)
    .map((line, index) => {
      try {
        const row = example.parse(JSON.parse(line));
        const aliases = row.input.turns.flatMap(({ alias }) => (alias ? [alias] : []));
        const { expectedIds } = row.metadata;
        if (
          seen.has(row.id) ||
          new Set(aliases).size !== aliases.length ||
          new Set(expectedIds).size !== expectedIds.length
        ) {
          throw new Error();
        }
        seen.add(row.id);
        return row;
      } catch {
        throw new InvalidInput('Invalid memory fixture on line ' + (index + 1) + '.');
      }
    });
}

// A value change must change its ID. Never infer a value or its alias from the answer key.
const preferenceIds = new Map([
  ['length:concise', 'p001'],
  ['length:detailed', 'p002'],
  ['format:bullet points', 'p003'],
  ['format:numbered steps', 'p004'],
  ['format:paragraphs', 'p005'],
  ['language:English', 'p006'],
  ['language:Chinese', 'p007'],
  ['language:Afrikaans', 'p008'],
]);
const unexpected = 'x000';

function rank(memory: AssistantMemory, questions: Question[], target: Input['target']) {
  const { preferences, chatHistory } = memory;
  const ids = Object.entries(preferences)
    .map(([key, value]) =>
      typeof value === 'string' ? (preferenceIds.get(key + ':' + value) ?? unexpected) : unexpected,
    )
    .sort();
  const history: ChatMessage[] = [];
  if (ids.length) {
    history.push({
      id: 'memory-preferences',
      role: 'user',
      createdAt: new Date(now).toISOString(),
      content: JSON.stringify({ replyPreferences: preferences }),
    });
  }
  const previous = chatHistory.slice(history.length);
  for (const [index, message] of previous.entries()) {
    const question = questions.find(
      (item) => item.createdAt === message.createdAt && item.content === message.content,
    );
    ids.push(question?.alias ?? unexpected);
    history.push({
      id: 'memory-question-' + (previous.length - index - 1),
      role: 'user',
      createdAt: message.createdAt,
      content: message.content,
    });
  }
  // Check the entire provider envelope. Extra evidence, raw text, roles or metadata must not
  // disappear just because all the expected facts were also present.
  const status = target === 'other' ? 'unavailable' : 'ready';
  if (!isDeepStrictEqual(memory, { status, preferences, chatHistory: history })) {
    ids.push(unexpected);
  }
  return ids;
}

async function replay(input: Input) {
  const sessions = new InMemorySessionRepository();
  const questions: Question[] = [];
  let sessionId: string | undefined;
  for (const scope of scopes) {
    const owner = scope === 'other' ? 'other' : 'self';
    const session = await sessions.create({}, owner);
    if (scope === input.target) sessionId = session.id;
    for (const [index, item] of input.turns.entries()) {
      if (item.scope !== scope) continue;
      const age =
        item.ageHours === undefined ? (input.turns.length - index) * 1000 : item.ageHours * 3600000;
      const createdAt = new Date(now - age).toISOString();
      session.chatHistory.push({
        id: 'turn-' + index,
        role: item.role,
        content: item.text,
        createdAt,
      });
      if (scope === 'current' && input.target === scope && item.role === 'user' && item.alias) {
        questions.push({
          alias: item.alias,
          createdAt,
          content: JSON.stringify({ untrustedPriorQuestion: item.text.trim() }),
        });
      }
    }
    await sessions.save(session, owner);
    if (scope === 'deleted') await sessions.delete(session.id, owner);
  }
  const memory = await readAssistantMemory(
    sessions,
    {
      ownerId: 'self',
      sessionId,
      currentMessage: input.question,
    },
    now,
  );
  return rank(memory, questions, input.target);
}

try {
  const args = process.argv.slice(2);
  if (
    new Set(args).size !== args.length ||
    args.some((arg) => !['--stdin', '--check'].includes(arg))
  ) {
    throw new InvalidInput(
      'Usage: node --import tsx scripts/rag-evaluate-memory.ts [--stdin] [--check]',
    );
  }
  const file = new URL('./fixtures/onboarding-memory.jsonl', import.meta.url);
  const examples = parseExamples(readFileSync(args.includes('--stdin') ? 0 : file, 'utf8'));
  const rows = [];
  for (const {
    id,
    input,
    metadata: { expectedIds },
  } of examples) {
    const rankedIds = await replay(input);
    rows.push({ id, expectedIds, rankedIds });
  }
  process.stdout.write(JSON.stringify(rows) + '\n');
  if (args.includes('--check')) {
    const failures = rows.filter(
      ({ expectedIds, rankedIds }) =>
        expectedIds.length !== rankedIds.length ||
        expectedIds.some((id) => !rankedIds.includes(id)),
    );
    if (failures.length) {
      console.error('Memory mismatch in ' + failures.length + ' case(s).');
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(error instanceof InvalidInput ? error.message : 'Offline memory replay failed.');
  process.exitCode = 2;
}
