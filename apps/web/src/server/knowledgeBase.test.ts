import assert from 'node:assert/strict';
import test from 'node:test';
import * as knowledge from './knowledgeBase';

void test('unrelated questions and empty queries return no seed evidence', async () => {
  for (const query of [
    'How should I book a flight to Lisbon?',
    'Where can I find the parking permit?',
    'the and their',
    '   ',
  ]) {
    assert.deepEqual(await knowledge.retrieveKnowledge(query), [], query);
  }
});

void test('seed matches require whole words in titles and excerpts', async () => {
  assert.deepEqual(await knowledge.retrieveKnowledge('benefitsplus repo train'), []);
});

void test('HR and human resources retrieve the same benefits guidance with equal scores', async () => {
  const abbreviated = await knowledge.retrieveKnowledge('How do I contact HR?');
  const expanded = await knowledge.retrieveKnowledge('How do I contact Human Resources?');
  assert.deepEqual(expanded, abbreviated);
  assert.deepEqual(
    abbreviated.map((source) => source.id),
    ['benefits'],
  );
});

void test('repetition and filler words do not inflate seed scores', async () => {
  const repeated = await knowledge.retrieveKnowledge('What should I do about benefits, BENEFITS?');
  assert.deepEqual(repeated, await knowledge.retrieveKnowledge('benefits'));
});

void test('title matches outrank excerpt matches and distinct instructions stay available', async () => {
  const result = await knowledge.retrieveKnowledge('Product context and account access');
  assert.deepEqual(
    result.map((source) => source.id),
    ['product-context', 'welcome', 'first-week', 'engineering-setup'],
  );
  assert.equal(result[0]?.score, 0.79);
  assert.equal(result[0]?.confidence, result[0]?.score);
});

void test('listing seed IDs returns a copy and preserves direct source lookup', () => {
  const ids = knowledge.listSeedKnowledgeIds();
  assert.deepEqual(ids, [
    'welcome',
    'benefits',
    'first-week',
    'product-context',
    'engineering-setup',
  ]);
  ids.pop();
  assert.ok(knowledge.listSeedKnowledgeIds().includes('engineering-setup'));
  assert.equal(
    knowledge.findSeedKnowledgeSource('engineering-setup')?.uri,
    'kb://engineering-setup',
  );
  assert.equal(knowledge.findSeedKnowledgeSource('missing'), undefined);
});
