import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_DRAFT_LENGTH, toPlainText } from '@onboarding/slate-draft';

const paragraph = (...children) => ({ type: 'paragraph', children });
const plain = (text) => [paragraph({ text })];

test('only paragraph text crosses the boundary, with marks joined and newlines preserved', () => {
  const value = [
    paragraph({ text: '  入职', bold: true }, { text: '时间？', italic: true }),
    paragraph({ text: '' }),
    paragraph({ text: '1 < 2 & 3 > 2\t👩‍💻  ' }),
  ];
  assert.equal(toPlainText(value), '  入职时间？\n\n1 < 2 & 3 > 2\t👩‍💻  ');
  assert.equal(toPlainText(plain('a\r\nb\rc')), 'a\nb\nc');
});

test('empty, malformed and rich clipboard structures never become message strings', () => {
  for (const value of [
    null,
    [],
    {},
    plain(' \t\n'),
    plain('\u200B'),
    plain('\u200D\uFE0F'),
    plain('A\0B'),
    plain('X\u202EY'),
    plain('\uD800'),
    plain('<img src=x>'),
    plain('<!-- note -->'),
    [paragraph({ text: '<scr', bold: true }, { text: 'ipt>alert(1)</script>' })],
    [paragraph()],
    [paragraph({ text: 7 })],
    [paragraph({ text: 'x', bold: 'yes' })],
    [paragraph({ text: 'x', url: 'https://example.test' })],
    [paragraph({ text: 'label' }, { type: 'link', children: [{ text: 'value' }] })],
    [{ type: 'embed', children: [{ text: 'x' }] }],
  ])
    assert.equal(toPlainText(value), null);
});

test('the UTF-16 limit counts every paragraph break and never truncates a code point', () => {
  assert.equal(MAX_DRAFT_LENGTH, 1000);
  const full = '🙂'.repeat(500);
  assert.equal(toPlainText(plain(full)), full);
  assert.equal(toPlainText(plain(full + 'a')), null);
  assert.equal(toPlainText([paragraph({ text: full }), paragraph({ text: '' })]), null);
});
