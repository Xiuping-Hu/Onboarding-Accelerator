import assert from 'node:assert/strict';
import { stdout } from 'node:process';
import { toOpenUIAnswer } from './dist/index.js';

const message = {
  id: 'demo-reply',
  role: 'assistant',
  createdAt: '2026-01-01T00:00:00Z',
  content: 'Select Access.',
  sources: [{ id: 'guide', title: 'Example handbook', excerpt: 'Sample excerpt' }],
  citationSegments: [{ markdown: 'Select Access.', sourceIds: ['guide'] }],
};
const first = toOpenUIAnswer({ kind: 'chat', message });
const withdrawn = toOpenUIAnswer({
  kind: 'chat',
  message: { ...message, sourceLinkStatus: 'unavailable' },
});

assert.equal(
  first.program,
  'root = OAAnswer([OAParagraph("Select Access.", [OACitation(1, "Example handbook")])])',
);
assert.equal(withdrawn.program, 'root = OAAnswer([OAParagraph("Answer unavailable.", [])])');
stdout.write(first.program + '\n' + withdrawn.program + '\n');
