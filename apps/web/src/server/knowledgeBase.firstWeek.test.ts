import assert from 'node:assert/strict';
import test from 'node:test';
import { findSeedKnowledgeSource } from './knowledgeBase';

void test('the first-week excerpt gives the time frame and all four tasks without its title', () => {
  const source = findSeedKnowledgeSource('first-week');
  assert.ok(source);
  const checklist = source.excerpt
    .split(/[.!?]/)
    .find((sentence) => /\bfirst week\b/i.test(sentence));
  assert.ok(checklist, 'The body must state when the tasks apply');
  assert.match(checklist, /\bconfirm account access\b/i);
  assert.match(checklist, /\bmeet their manager\b/i);
  assert.match(checklist, /\breview team rituals\b/i);
  assert.match(checklist, /\bcomplete required training\b/i);
});
