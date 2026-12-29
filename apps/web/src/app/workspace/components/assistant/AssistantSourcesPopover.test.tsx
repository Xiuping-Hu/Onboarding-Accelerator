import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import React from 'react';
import { JSDOM } from 'jsdom';
import { compile } from 'tailwindcss';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://onboarding.test/workspace',
});
installDomGlobals(dom.window);

const { cleanup, render, screen } = await import('@testing-library/react');
const userEvent = (await import('@testing-library/user-event')).default;
const { AssistantSourcesPopover } = await import('./AssistantSourcesPopover');
const { TypedMarkdown } = await import('./TypedMarkdown');

afterEach(() => cleanup());

const passage = {
  id: 'handbook',
  title: 'Employee handbook',
  excerpt: 'Restricted details for this section.',
  metadata: { sourceVersionId: 'v1', sectionKey: 'payroll', section: 'Payroll' },
  href: '/api/sources/handbook?version=v1&section=payroll',
};

const benefits = {
  ...passage,
  href: '/api/sources/handbook?version=v1&section=benefits',
  metadata: { ...passage.metadata, sectionKey: 'benefits', section: 'Benefits' },
  excerpt: 'How to enroll.',
};

function citedText(sources: (typeof passage)[], ids: string[]) {
  const segments = ids.map((id, index) => ({
    markdown: 'Instruction ' + (index + 1),
    sourceIds: [id],
  }));
  return (
    <TypedMarkdown
      animate={false}
      citationSegments={segments}
      sources={sources}
      content={segments.map(({ markdown }) => markdown).join('\n\n')}
      onComplete={() => {}}
    />
  );
}

void test('an inline document reference keeps both authorized sections and returns to its own trigger after Enter', async () => {
  const user = userEvent.setup({ document: dom.window.document });
  render(citedText([passage, benefits, passage], ['handbook', 'handbook']));
  const triggers = screen.getAllByRole('button');
  assert.equal(triggers.length, 2);
  triggers[1]!.focus();
  await user.keyboard('{Enter}');
  const links = screen.getAllByRole('link');
  assert.deepEqual(
    links.map((link) => link.getAttribute('href')),
    [passage.href, benefits.href],
  );
  assert.ok(document.activeElement === links[0]);
  await user.tab();
  const selected = screen.getByRole('link', { name: /Benefits.*opens in a new tab/i });
  assert.ok(document.activeElement === selected);
  let chosen: string | null = null;
  selected.addEventListener('click', (event) => {
    event.preventDefault();
    chosen = selected.getAttribute('href');
  });
  await user.keyboard('{Enter}');
  assert.equal(chosen, benefits.href);
  assert.equal(screen.queryByRole('dialog'), null);
  assert.ok(document.activeElement === triggers[1], 'Focus must return to the second citation');
});

void test('a malformed locator cannot be shadowed by another valid section under the same ID', () => {
  render(citedText([{ ...passage, href: benefits.href }, benefits], ['handbook']));
  assert.equal(screen.queryAllByRole('button').length, 0);
  assert.equal(screen.getByRole('status').textContent, 'Sources are temporarily unavailable.');
});

void test('repeated inline references keep focus across a refresh and follow their section IDs', async () => {
  const user = userEvent.setup({ document: dom.window.document });
  const payroll = {
    ...passage,
    id: 'handbook#payroll',
    href: '/api/sources/handbook%23payroll?version=v1&section=payroll',
  };
  const enrollment = {
    ...benefits,
    id: 'handbook#benefits',
    href: '/api/sources/handbook%23benefits?version=v1&section=benefits',
  };
  const ids = [payroll.id, enrollment.id, payroll.id];
  const { rerender } = render(citedText([enrollment, payroll], ids));
  const buttons = screen.getAllByRole('button');
  buttons[0]!.focus();
  await user.keyboard(' ');
  assert.equal(screen.getByRole('link').getAttribute('href'), payroll.href);
  await user.tab();
  assert.ok(document.activeElement === buttons[1]);
  await user.keyboard('{Enter}');
  const focused = screen.getByRole('link');
  assert.equal(focused.getAttribute('href'), enrollment.href);
  rerender(citedText([{ ...payroll }, { ...enrollment }], ids));
  assert.equal(screen.queryAllByRole('dialog').length, 1);
  assert.ok(document.activeElement === focused);
  await user.keyboard('{Escape}');
  assert.ok(document.activeElement === buttons[1]);
  await user.tab();
  assert.ok(document.activeElement === buttons[2]);
  await user.keyboard('{Enter}');
  assert.equal(screen.getByRole('link').getAttribute('href'), payroll.href);
  rerender(citedText([benefits], [benefits.id]));
  assert.equal(screen.queryByRole('dialog'), null);
  assert.doesNotMatch(document.body.innerHTML, /Restricted details|section=payroll/);
  await user.click(screen.getByRole('button'));
  assert.equal(screen.getByRole('link').getAttribute('href'), benefits.href);
});

void test('changing chats closes the old citation and restores focus to the new chat’s own trigger', async () => {
  const user = userEvent.setup({ document: dom.window.document });
  const leave = {
    ...passage,
    metadata: { ...passage.metadata, section: 'Leave / 休假', sectionKey: 'Leave / 休假' },
    href: '/api/sources/handbook?version=v1&section=Leave+%2F+%E4%BC%91%E5%81%87',
    excerpt: 'Request leave online.',
  };
  function Preview({ chat }: { chat: 'first' | 'second' }) {
    return (
      <>
        <button type="button">Switch chat</button>
        <section data-session={chat}>
          {citedText([chat === 'first' ? passage : leave], ['handbook'])}
        </section>
      </>
    );
  }
  const { rerender } = render(<Preview chat="first" />);
  const show = () => screen.getByRole('button', { name: /Show 1 source/ });
  const switcher = screen.getByRole('button', { name: 'Switch chat' });
  await user.click(show());
  assert.equal(screen.getByRole('link').getAttribute('href'), passage.href);
  rerender(<Preview chat="second" />);
  switcher.focus();
  assert.equal(screen.queryByRole('dialog'), null);
  assert.doesNotMatch(document.body.innerHTML, /Restricted details|section=payroll/);
  const trigger = show();
  await user.tab();
  assert.ok(document.activeElement === trigger);
  await user.keyboard('{Enter}');
  const link = screen.getByRole('link', { name: /Leave \/ 休假/ });
  assert.equal(link.getAttribute('href'), leave.href);
  assert.ok(document.activeElement === link);
  await user.tab({ shift: true });
  assert.ok(document.activeElement === trigger);
  assert.equal(screen.queryByRole('dialog'), null);
});

void test('a revoked open source disappears immediately and cannot reopen when access returns', async () => {
  const user = userEvent.setup({ document: dom.window.document });
  const { rerender } = render(<AssistantSourcesPopover inline sources={[passage]} />);
  await user.click(screen.getByRole('button'));
  assert.equal(screen.getByRole('link').getAttribute('href'), passage.href);
  rerender(<AssistantSourcesPopover inline unavailable sources={[passage]} />);
  assert.equal(screen.queryAllByRole('dialog').length, 0);
  assert.equal(screen.queryAllByRole('button').length, 0);
  assert.equal(screen.getByRole('status').textContent, 'Sources are temporarily unavailable.');
  assert.doesNotMatch(document.body.innerHTML, /payroll|handbook|restricted/i);
  rerender(<AssistantSourcesPopover inline sources={[passage]} />);
  assert.equal(screen.getByRole('button').getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByRole('dialog'), null);
});

void test('a different section starts closed, with distinct same-document links in display order', async () => {
  const user = userEvent.setup({ document: dom.window.document });
  const { rerender } = render(<AssistantSourcesPopover sources={[passage]} />);
  await user.click(screen.getByRole('button'));
  rerender(<AssistantSourcesPopover sources={[benefits]} />);
  assert.equal(screen.queryAllByRole('dialog').length, 0);
  assert.doesNotMatch(document.body.innerHTML, /payroll|restricted/i);
  rerender(<AssistantSourcesPopover sources={[benefits, passage, benefits]} />);
  const button = screen.getByRole('button', { name: 'Show 2 sources for this response' });
  await user.click(button);
  const dialog = screen.getByRole('dialog', { name: 'Sources for this response' });
  assert.equal(button.getAttribute('aria-controls'), dialog.id);
  assert.deepEqual(
    screen.getAllByRole('link').map((link) => link.getAttribute('href')),
    [benefits.href, passage.href],
  );
  assert.equal(screen.getAllByRole('listitem').length, 2);
  assert.equal(
    screen.getByRole('link', { name: /Benefits.*opens in a new tab/i }),
    document.activeElement,
  );
  await user.tab();
  assert.equal(document.activeElement, screen.getAllByRole('link')[1]);
  await user.tab({ shift: true });
  assert.equal(document.activeElement, screen.getAllByRole('link')[0]);
  await user.tab({ shift: true });
  assert.equal(document.activeElement, button);
  assert.equal(screen.queryByRole('dialog'), null);
});

void test('Tab skips controls unavailable to the keyboard after the trigger', async (t) => {
  // JSDOM does not load the application's compiled Tailwind bundle.
  const utilities = await compile('@tailwind utilities;');
  const stylesheet = document.createElement('style');
  stylesheet.textContent = utilities.build(['hidden']);
  document.head.append(stylesheet);
  t.after(() => stylesheet.remove());
  const user = userEvent.setup({ document: dom.window.document });
  render(
    <>
      <AssistantSourcesPopover inline sources={[passage]} />
      <button type="button" tabIndex={-1}>
        Programmatic only
      </button>
      <div inert>
        <button type="button">Inactive drawer</button>
      </div>
      <div hidden>
        <button type="button">Hidden by HTML</button>
      </div>
      <div className="hidden">
        <button type="button">Hidden</button>
      </div>
      <input type="hidden" />
      <button type="button" disabled>
        Disabled
      </button>
      <textarea aria-label="Next question" />
    </>,
  );
  await user.click(screen.getByRole('button', { name: 'Show 1 source for the preceding content' }));
  await user.tab();
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(document.activeElement?.getAttribute('aria-label'), 'Next question');
});

void test('Tab on the last control closes the portal instead of focusing its own link or a focus guard', async () => {
  const user = userEvent.setup({ document: dom.window.document });
  render(<AssistantSourcesPopover sources={[passage]} />);
  const button = screen.getByRole('button');
  await user.click(button);
  await user.tab();
  assert.equal(screen.queryByRole('dialog'), null);
  assert.ok(document.activeElement === button, 'Focus should return to the original trigger.');
});

void test('opens the source popover with keyboard focus and restores focus on Escape', async () => {
  const user = userEvent.setup({ document: dom.window.document });
  render(
    <AssistantSourcesPopover
      sources={[
        {
          id: 'handbook',
          title: 'Employee handbook',
          excerpt: 'Read the handbook.',
          href: '/api/sources/handbook',
          sourceType: 'knowledge_base',
        },
        {
          id: 'policy',
          title: 'Public policy',
          excerpt: 'Read the policy.',
          href: 'https://example.com/policy',
          sourceType: 'web',
        },
      ]}
    />,
  );

  const trigger = screen.getByRole('button', { name: 'Show 2 sources for this response' });
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.ok(trigger.getAttribute('aria-controls'));

  trigger.focus();
  await user.keyboard('{Enter}');

  const links = screen.getAllByRole('link');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(screen.getByRole('heading').textContent, 'Sources for this response');
  assert.equal(dom.window.document.activeElement, links[0]);
  assert.equal(links[0]?.getAttribute('target'), '_blank');
  assert.equal(links[0]?.getAttribute('rel'), 'noopener noreferrer');

  await user.keyboard('{Escape}');

  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(dom.window.document.activeElement, trigger);
});

void test('closes without trapping focus when Tab leaves the final source link', async () => {
  const user = userEvent.setup({ document: dom.window.document });
  render(
    <>
      <AssistantSourcesPopover
        sources={[
          {
            id: 'handbook',
            title: 'Employee handbook',
            excerpt: 'Read the handbook.',
            href: '/api/sources/handbook',
          },
        ]}
      />
      <button type="button">After sources</button>
    </>,
  );

  const trigger = screen.getByRole('button', { name: 'Show 1 source for this response' });
  await user.click(trigger);
  await user.tab();

  assert.equal(dom.window.document.activeElement?.textContent, 'After sources');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
});

void test('renders a generic error instead of partial source metadata', () => {
  render(
    <AssistantSourcesPopover
      sources={[{ id: 'missing', title: 'Private title', excerpt: 'Private excerpt' }]}
    />,
  );

  assert.equal(screen.getByRole('status').textContent, 'Sources are temporarily unavailable.');
  assert.equal(screen.queryByText('Private title'), null);
  assert.equal(screen.queryByRole('button'), null);
});

void test('renders nothing for an empty source set', () => {
  const { container } = render(<AssistantSourcesPopover sources={[]} />);

  assert.equal(container.textContent, '');
  assert.equal(screen.queryByRole('button'), null);
  assert.equal(screen.queryByRole('dialog'), null);
});

void test('supports Space, outside-click close, and message unmount cleanup', async () => {
  const user = userEvent.setup({ document: dom.window.document });
  const rendered = render(
    <AssistantSourcesPopover
      sources={[
        {
          id: 'handbook',
          title: 'Employee handbook',
          href: '/api/sources/handbook',
          excerpt: 'Read the handbook.',
        },
      ]}
    />,
  );

  const trigger = screen.getByRole('button', { name: 'Show 1 source for this response' });
  trigger.focus();
  await user.keyboard(' ');
  assert.ok(screen.getByRole('dialog'));

  await user.click(dom.window.document.body);
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  await user.click(trigger);
  assert.ok(screen.getByRole('dialog'));
  rendered.unmount();
  assert.equal(screen.queryByRole('dialog'), null);
});

function installDomGlobals(window: JSDOM['window']): void {
  const globalObject = globalThis as typeof globalThis & Record<string, unknown>;
  for (const key of [
    'document',
    'navigator',
    'Node',
    'NodeFilter',
    'Element',
    'HTMLElement',
    'HTMLAnchorElement',
    'HTMLInputElement',
    'MutationObserver',
    'DOMRect',
    'Event',
    'CustomEvent',
    'FocusEvent',
    'KeyboardEvent',
    'MouseEvent',
    'getComputedStyle',
  ]) {
    Object.defineProperty(globalObject, key, {
      configurable: true,
      value: window[key as keyof typeof window],
      writable: true,
    });
  }
  Object.defineProperty(globalObject, 'window', {
    configurable: true,
    value: window,
    writable: true,
  });
  Object.defineProperty(globalObject, 'PointerEvent', {
    configurable: true,
    value: window.MouseEvent,
    writable: true,
  });
  globalObject.IS_REACT_ACT_ENVIRONMENT = true;
  globalObject.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  });
  window.HTMLElement.prototype.scrollIntoView = () => undefined;
  window.HTMLElement.prototype.hasPointerCapture = () => false;
  window.HTMLElement.prototype.setPointerCapture = () => undefined;
  window.HTMLElement.prototype.releasePointerCapture = () => undefined;
}
