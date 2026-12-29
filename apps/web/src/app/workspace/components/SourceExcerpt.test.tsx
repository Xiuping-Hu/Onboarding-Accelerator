import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResourceCard } from '../resources/components/ResourceCard';
import { AssistantSourceList } from './assistant/AssistantSourceList';

function renderExcerpts(excerpt: string, label = 'Guide', title = 'Checklist') {
  const source = {
    id: 'example',
    href: 'https://example.test/guide',
    label,
    title,
    excerpt,
  };
  return JSDOM.fragment(
    renderToStaticMarkup(
      <>
        <AssistantSourceList
          firstLinkRef={{ current: null }}
          lastLinkRef={{ current: null }}
          links={[source]}
          onSelect={() => {}}
        />
        <ul>
          <ResourceCard resource={source} />
        </ul>
      </>,
    ),
  );
}

void test('source previews clamp visually without parsing or shortening the original text', () => {
  const text = '  你好\n<img src="x"> & [link](https://example.test)\n' + 'x'.repeat(512);
  const view = renderExcerpts(text);
  const inline = view.querySelector('a > span.line-clamp-2');
  const paragraph = view.querySelector('li > p.line-clamp-3');
  for (const excerpt of [inline, paragraph]) {
    assert.ok(excerpt);
    assert.equal(excerpt.childElementCount, 0);
    assert.equal(excerpt.textContent, text);
    assert.ok(excerpt.classList.contains('leading-relaxed'));
  }
  assert.ok(inline?.parentElement?.classList.contains('[overflow-wrap:anywhere]'));
  assert.equal(view.querySelectorAll('a').length, 2);
  assert.equal(view.querySelectorAll('a > .sr-only').length, 2);
});

void test('chat and resource cards use the same readable label and can wrap unbroken source names', () => {
  const title = 'LongDocument'.repeat(36);
  const label = 'Reference'.repeat(42);
  const view = renderExcerpts('Example', label, title);
  for (const selector of ['a > span:first-child', '[data-slot="badge"]']) {
    const tag = view.querySelector(selector);
    assert.equal(tag?.textContent, label);
    assert.ok(tag?.classList.contains('text-brand-accent'));
    assert.ok(!tag.classList.contains('whitespace-nowrap'));
  }
  for (const heading of ['a > strong', 'h2']) {
    const text = view.querySelector(heading);
    assert.equal(text?.textContent, title);
    assert.ok(text?.closest('[class~="[overflow-wrap:anywhere]"]'));
  }
});

void test('empty source excerpts leave no extra element or gap in either view', () => {
  const view = renderExcerpts('');
  assert.equal(view.querySelector('li > p'), null);
  assert.ok(view.querySelector('a > strong + .sr-only'));
});
