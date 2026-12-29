import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import postcss from 'postcss';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { compile } from 'tailwindcss';
import { RoadmapStageCard } from './overview/RoadmapStageCard';

// Compile only our theme and the utilities under test. No Next build or source scan.
const input = postcss.parse(await readFile(new URL('../../globals.css', import.meta.url), 'utf8'));
input.walkAtRules('import', (rule) => {
  rule.remove();
});
const themeInput = input.toString() + '\n@tailwind utilities;';
const theme = await compile(themeInput);
const pairs = [
  ['workspace-success', 'workspace-success-soft'],
  ['brand-accent', 'workspace-assistant-soft'],
  ['workspace-heading', 'workspace-assistant-soft'],
  ['workspace-muted', 'workspace-card'],
] as const;
const utilities = pairs.flatMap(([text, background]) => ['text-' + text, 'bg-' + background]);
const css = postcss.parse(theme.build([...utilities, 'bg-login-icon']));
const values = new Map<string, string>();
css.walkDecls((declaration) => {
  const parent = declaration.parent;
  if (parent?.type !== 'rule') return;
  const { prop, value } = declaration;
  values.set(prop.startsWith('--') ? prop : parent.selector + '/' + prop, value);
});

function luminance(key: string) {
  let value = values.get(key);
  const seen = new Set<string>();
  while (value?.startsWith('var(')) {
    assert.ok(!seen.has(value), 'Cyclic theme token ' + value);
    seen.add(value);
    value = values.get(value.slice(4, -1));
  }
  assert.ok(value && /^#[\da-f]{6}$/i.test(value), 'Expected solid color for ' + key);
  const channel = (start: number) => {
    const s = Number.parseInt(value.slice(start, start + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

for (const [text, surface] of pairs) {
  void test(`small text on ${surface} has sufficient contrast for ${text}`, () => {
    const fg = luminance('.text-' + text + '/color');
    const bg = luminance('.bg-' + surface + '/background-color');
    const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    assert.ok(ratio >= 4.5, `contrast ${ratio} is below 4.5`);
  });
}

void test('the shared login icon background compiles to a gradient', () => {
  assert.match(values.get('.bg-login-icon/background-image') ?? '', /radial-gradient/);
});

const stage = {
  id: 'setup',
  stableKey: 'setup',
  position: 1,
  title: 'FirstWeek'.repeat(60),
  description: '准备工作'.repeat(100),
  dependsOnStageKeys: [],
  status: 'in-progress' as const,
  requiredOnly: true,
  completedTaskCount: 1,
  totalTaskCount: 3,
  waivedTaskCount: 0,
};

function renderStage() {
  return JSDOM.fragment(renderToStaticMarkup(createElement(RoadmapStageCard, { stage })));
}

void test('a long stage keeps the full heading, count and native progress within a flexible column', () => {
  const view = renderStage();
  const bar = view.querySelector('progress');
  assert.ok(bar);
  assert.equal(bar.value, 1);
  assert.equal(bar.max, 3);
  assert.equal(bar.getAttribute('aria-label'), stage.title + ' stage progress');
  assert.equal(bar.getAttribute('aria-valuetext'), 'Required tasks · 1 of 3 satisfied');
  assert.equal(bar.hasAttribute('style'), false);
  assert.equal(view.querySelector('h3')?.textContent, stage.title);
  assert.equal(view.querySelector('p')?.textContent, stage.description);
  assert.ok(view.querySelector('article')?.classList.contains('[overflow-wrap:anywhere]'));
  const badge = view.querySelector('[data-slot="badge"]');
  assert.ok(
    badge?.classList.contains('max-w-full') && badge.classList.contains('whitespace-normal'),
  );
  assert.ok(bar.classList.contains('min-w-0') && bar.classList.contains('w-full'));
  assert.ok(bar.parentElement?.classList.contains('grid-cols-1'));
});

void test('native progress uses rounded theme tracks and fills only outside forced colors', async () => {
  const bar = renderStage().querySelector('progress')!;
  const compiler = await compile(themeInput);
  const rules = postcss.parse(compiler.build(Array.from(bar.classList)));
  const paint = new Map<string, string>();
  rules.walkDecls(
    /^(appearance|accent-color|background-color|border-radius|forced-color-adjust)$/,
    (declaration) => {
      const rule = declaration.parent;
      assert.ok(rule?.type === 'rule');
      const media = rule.parent;
      assert.ok(media?.type === 'atrule' && media.name === 'media', rule.selector);
      assert.equal(media.params, 'not (forced-colors: active)');
      const part = rule.selector.split('::')[1] ?? 'progress';
      paint.set(part + '/' + declaration.prop, declaration.value);
    },
  );
  assert.equal(paint.get('progress/appearance'), 'none');
  for (const part of [
    'progress',
    '-webkit-progress-bar',
    '-webkit-progress-value',
    '-moz-progress-bar',
  ]) {
    const track = part === 'progress' || part === '-webkit-progress-bar';
    assert.equal(
      paint.get(part + '/background-color'),
      track ? 'var(--workspace-assistant-soft)' : 'var(--workspace-assistant)',
      part,
    );
    assert.ok(paint.has(part + '/border-radius'), part);
  }
});
