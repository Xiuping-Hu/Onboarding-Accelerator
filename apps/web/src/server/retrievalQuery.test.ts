import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRetrievalQueries,
  retrievalConcepts,
  retrievalTerms,
  splitRequests,
} from './retrievalQuery';

void test('keeps original phrasing and searches a complementary acronym or full term', () => {
  for (const [question, pattern] of [
    ['Where is HR?', /human resources/i],
    ['How do I enable multi-factor authentication?', /\bmfa\b/i],
    ['Which SSO account?', /single sign on/i],
    ['How do I request paid time off?', /\bpto\b/i],
    ['VPN', /virtual private network/i],
  ] as const) {
    const queries = buildRetrievalQueries(question);
    assert.equal(queries[0], question);
    assert.match(queries[1]!, pattern);
    assert.equal(queries.length, 2);
  }
  assert.deepEqual(buildRetrievalQueries('Who owns benefits checklist rows?'), [
    'Who owns benefits checklist rows?',
    'owns benefits checklist rows',
  ]);
  assert.deepEqual(buildRetrievalQueries('admin rights'), ['admin rights']);
  assert.ok(!buildRetrievalQueries('How is it done?').join(' ').includes('information technology'));
});

void test('splits explicit requests and caps fanout without splitting a compound noun', () => {
  assert.deepEqual(splitRequests('How do I set up VPN and where do I find benefits?'), [
    'How do I set up VPN',
    'where do I find benefits',
  ]);
  assert.deepEqual(splitRequests('Health and safety policy?'), ['Health and safety policy']);
  const query = 'Where is my badge? Who can reset my account? What are the holidays?';
  const queries = buildRetrievalQueries(query);
  assert.equal(queries[0], query);
  assert.equal(queries.length, 3);
  assert.match(queries[1]!, /badge/);
  assert.match(queries[2]!, /account/);
  assert.deepEqual(buildRetrievalQueries('我在哪里登记？如何申请设备？'), [
    '我在哪里登记？如何申请设备？',
    '我在哪里登记',
    '如何申请设备',
  ]);
});

void test('local terms cover both forms of each concept without adding compound subqueries', () => {
  const query = 'VPN? MFA?';
  assert.deepEqual(buildRetrievalQueries(query), [query, 'VPN', 'MFA']);
  const terms = retrievalTerms(query);
  assert.deepEqual(terms, retrievalTerms('virtual private network? Multi-factor authentication?'));
  assert.ok(['vpn', 'network', 'mfa', 'authentication'].every((word) => terms.includes(word)));
  assert.deepEqual(retrievalTerms('HR'), retrievalTerms('human resources'));
  assert.ok(!retrievalTerms('people').includes('hr'));
  assert.ok(!retrievalTerms('single sign on').includes('on'));
});

void test('only an explicit IT acronym or its full name identifies the department', () => {
  assert.deepEqual(buildRetrievalQueries('Where is IT?'), [
    'Where is IT?',
    'information technology',
  ]);
  assert.deepEqual(buildRetrievalQueries('Where is information technology?'), [
    'Where is information technology?',
    'IT',
  ]);
  assert.deepEqual(retrievalTerms('IT'), retrievalTerms('information technology'));
  assert.ok(retrievalTerms('IT').includes('technology'));
  assert.deepEqual(retrievalTerms('It is it'), []);
  assert.deepEqual(retrievalTerms('benefits unit'), ['benefits', 'unit']);
});

void test('adjacent document and section titles count a repeated concept once', () => {
  assert.deepEqual(retrievalConcepts('Human resources Human resources HR'), ['hr']);
  assert.deepEqual(retrievalConcepts('IT information technology Information Technology'), ['IT']);
  assert.deepEqual(retrievalConcepts('Single sign-on Single sign on login'), ['sso', 'login']);
});
