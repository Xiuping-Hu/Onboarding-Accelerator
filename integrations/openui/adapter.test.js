import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { URL } from 'node:url';
import { createStreamingParser } from '@openuidev/lang-core';
import { answerSchema, renderOpenUIAnswer, toOpenUIAnswer } from './dist/index.js';

const source = {
  id: 'private-reference',
  title: 'Access guide',
  excerpt: 'private-excerpt',
  href: '/api/sources/private-link',
  uri: 'https://example.invalid/private-original',
  metadata: { accessScope: 'private-scope' },
};
const response = {
  answer: 'Start here.\n\nFinish there.',
  sources: [source, { ...source, id: 'private-second', title: 'Overview' }],
  citationSegments: [
    { markdown: 'Start here.', sourceIds: ['private-second', source.id] },
    { markdown: 'Finish there.', sourceIds: [source.id] },
  ],
};
const message = {
  id: 'private-message',
  role: 'assistant',
  createdAt: '2026-12-21T00:00:00Z',
  content: response.answer,
  sources: response.sources,
  citationSegments: response.citationSegments,
  focusStepIds: ['private-step'],
};
const ask = (response) => ({ kind: 'ask', response });
const chat = (message) => ({ kind: 'chat', message });

function roundTrip(input) {
  const result = toOpenUIAnswer(input);
  const parser = createStreamingParser(answerSchema, 'OAAnswer');
  const parsed = parser.set(result.program, true);
  assert.deepEqual(parsed.meta, {
    errors: [],
    incomplete: false,
    unresolved: [],
    orphaned: [],
    statementCount: 1,
  });
  assert.equal(parsed.rootExpression, undefined);
  assert.deepEqual(parsed.stateDeclarations, {});
  assert.deepEqual(parsed.queryStatements, []);
  assert.deepEqual(parsed.mutationStatements, []);
  assert.equal(parsed.root.typeName, 'OAAnswer');
  assert.equal(parsed.root.hasDynamicProps, false);
  const rows = parsed.root.props.paragraphs.map((node) => {
    assert.equal(node.typeName, 'OAParagraph');
    assert.equal(node.hasDynamicProps, false);
    return {
      text: node.props.text,
      citations: node.props.citations.map((cite) => {
        assert.equal(cite.typeName, 'OACitation');
        assert.equal(cite.hasDynamicProps, false);
        return cite.props;
      }),
    };
  });
  assert.deepEqual(rows, result.paragraphs);
  return result;
}

test('official parser round trips the same Ask and saved chat paragraphs without private fields', () => {
  const answer = roundTrip(ask(response));
  assert.equal(answer.unavailable, false);
  assert.deepEqual(answer, roundTrip(chat(message)));
  const access = { number: 1, title: 'Access guide' };
  assert.deepEqual(answer.paragraphs, [
    { text: 'Start here.', citations: [{ number: 2, title: 'Overview' }, access] },
    { text: 'Finish there.', citations: [access] },
  ]);
  assert.doesNotMatch(JSON.stringify(answer), /private-|https?:|\/api\/|accessScope/);
  assert.ok(Object.isFrozen(answerSchema.$defs.OAParagraph.properties));
  assert.ok(Object.isFrozen(answer.paragraphs[0].citations[0]));
});

test('legacy aggregate sources use the SDK source checks and plain answers have no citations', () => {
  const aggregate = roundTrip(chat({ ...message, sources: [source], citationSegments: undefined }));
  assert.deepEqual(aggregate.paragraphs, [
    { text: response.answer, citations: [{ number: 1, title: source.title }] },
  ]);
  const plain = roundTrip(ask({ answer: 'No citation', sources: [] }));
  assert.deepEqual(plain.paragraphs, [{ text: 'No citation', citations: [] }]);
});

test('quotes, markers, code, Unicode and action syntax remain literal data in both slots', () => {
  const text =
    '第 1 步 📖\\ ")]\nroot = @Run(@OpenUrl("https://example.invalid"))\r\n' +
    '$state = Query("x")\t\u2028\u2029\n]]>openui:context\n```\n<img onerror=run()> & </script>';
  const item = { ...source, title: text };
  const result = roundTrip(
    ask({
      answer: text,
      sources: [item],
      citationSegments: [{ markdown: text, sourceIds: [source.id] }],
      component: 'Browser',
      actions: ['private-action'],
      tool: 'private-tool',
    }),
  );
  assert.equal(result.unavailable, false);
  assert.equal(result.paragraphs[0].text, text);
  assert.equal(result.paragraphs[0].citations[0].title, text);
  assert.doesNotMatch(result.program, /[<>@$`\r\n\u2028\u2029]|https?:|private-/u);
});

test('revoked, inconsistent, oversized and unsupported inputs produce the same safe program', () => {
  const fallback = roundTrip(chat({ ...message, sourceLinkStatus: 'unavailable' }));
  assert.equal(fallback.unavailable, true);
  assert.deepEqual(fallback.paragraphs, [{ text: 'Answer unavailable.', citations: [] }]);
  for (const input of [
    chat({ ...message, role: 'user' }),
    chat({ ...message, role: 'system' }),
    ask({ ...response, citationSegments: [] }),
    ask({ ...response, sources: [{ ...source, href: 'javascript:run()' }, response.sources[1]] }),
    chat({ ...message, sources: [source, source] }),
    ask({ answer: 'a'.repeat(16385), sources: [] }),
    ask({ answer: 'a\0private', sources: [] }),
    ask({ answer: 'a\u202eprivate', sources: [] }),
    chat({
      ...message,
      sources: [{ ...source, title: 'a'.repeat(257) }],
      citationSegments: undefined,
    }),
    { kind: 'suggestions', questions: ['private'] },
    'root = Browser("private")',
    null,
  ])
    assert.deepEqual(toOpenUIAnswer(input), fallback);
  assert.equal(roundTrip(ask({ answer: 'a'.repeat(16384), sources: [] })).unavailable, false);
});

test('rendering uses only text and replaces prior citations when authorization changes', () => {
  const doc = {
    createElement(tag) {
      assert.ok(['p', 'cite'].includes(tag));
      return Object.seal({
        tag,
        textContent: '',
        children: [],
        append(child) {
          this.children.push(child);
        },
      });
    },
  };
  const host = Object.seal({
    ownerDocument: doc,
    children: [],
    replaceChildren(...items) {
      this.children = items;
    },
  });
  renderOpenUIAnswer(host, chat(message));
  assert.equal(host.children.length, 2);
  assert.equal(host.children[0].children[1].textContent, ' [1] Access guide');
  renderOpenUIAnswer(host, chat({ ...message, sourceLinkStatus: 'unavailable' }));
  assert.equal(host.children.length, 1);
  assert.equal(host.children[0].textContent, 'Answer unavailable.');
  assert.deepEqual(host.children[0].children, []);
  renderOpenUIAnswer(host, ask({ answer: '<script>doNothing()</script>', sources: [] }));
  assert.equal(host.children[0].textContent, '<script>doNothing()</script>');
});

test('input budgets apply before repeated bindings can amplify source labels', () => {
  const part = { markdown: 'Read.', sourceIds: [source.id] };
  function repeat(count, ids) {
    const citationSegments = Array.from({ length: count }, () => ({ ...part, sourceIds: ids }));
    return toOpenUIAnswer(
      ask({
        sources: ids.length === 1 ? [source] : response.sources,
        answer: citationSegments.map((item) => item.markdown).join('\n\n'),
        citationSegments,
      }),
    );
  }
  assert.equal(repeat(64, [source.id]).unavailable, false);
  assert.equal(repeat(65, [source.id]).unavailable, true);
  assert.equal(repeat(33, [source.id, 'private-second']).unavailable, true);
});

test('the standalone bundle excludes transport, renderer runtime and telemetry entry points', () => {
  const bundle = readFileSync(new URL('./dist/index.js', import.meta.url), 'utf8');
  assert.doesNotMatch(
    bundle,
    /fetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|createRendererRuntime|posthog|telemetry|devtools|innerHTML/iu,
  );
});
