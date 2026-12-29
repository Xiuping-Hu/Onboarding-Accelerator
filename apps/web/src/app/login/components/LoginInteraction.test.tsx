import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { JSDOM } from 'jsdom';
import React from 'react';
import { LoginScreen } from './LoginScreen';
import { MicrosoftSignInLink } from './MicrosoftSignInLink';

const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://onboarding.test/login' });
for (const key of [
  'window',
  'document',
  'Node',
  'Element',
  'HTMLElement',
  'HTMLAnchorElement',
  'navigator',
  'getComputedStyle',
  'Event',
  'KeyboardEvent',
  'MouseEvent',
  'MutationObserver',
] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
const { act, cleanup, fireEvent, render, screen } = await import('@testing-library/react');
const userEvent = (await import('@testing-library/user-event')).default;
const prevented: boolean[] = [];
document.addEventListener('click', (event) => {
  prevented.push(event.defaultPrevented);
  event.preventDefault();
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/login');
  prevented.length = 0;
});
after(() => dom.window.close());

void test('signed-out login drops an inherited draft without echoing it or changing the login destination', () => {
  const route = { __NA: true, navigation: 'keep' };
  const path = '/login?error=microsoft_sign_in_failed';
  const prefix = '#onboarding-draft=';
  const text = 'synthesized-draft <b>中文示例</b>';
  window.history.replaceState(route, '', path + prefix + encodeURIComponent(text));
  const length = window.history.length;
  render(<LoginScreen error="Microsoft sign-in could not be completed. Please try again." />);
  assert.equal(window.location.hash, '');
  assert.equal(window.location.href, 'https://onboarding.test' + path);
  assert.equal(window.history.length, length);
  assert.deepEqual(window.history.state, route);
  assert.equal(screen.getByRole('link').getAttribute('href'), '/api/auth/microsoft/start');
  for (const payload of ['%E0%A4%A', 'x'.repeat(1001), '', encodeURIComponent(text)]) {
    window.history.replaceState(route, '', path + prefix + payload);
    fireEvent(window, new window.HashChangeEvent('hashchange'));
    assert.equal(window.location.hash, '');
  }
  window.history.replaceState(route, '', path + prefix + encodeURIComponent(text));
  fireEvent(window, new window.PageTransitionEvent('pageshow', { persisted: true }));
  assert.equal(window.location.hash, '');
  assert.equal(window.history.length, length);
  assert.deepEqual(window.history.state, route);
  assert.equal(prevented.length, 0);
  assert.doesNotMatch(
    document.body.innerHTML +
      JSON.stringify([window.localStorage, window.sessionStorage, window.history.state]),
    /synthesized-draft|onboarding-draft|中文示例/,
  );
});

void test('login keeps unrelated anchors and releases the fragment listener after unmount', () => {
  window.history.replaceState(null, '', '/login#login-title');
  const { unmount } = render(<LoginScreen error={null} />);
  assert.equal(window.location.hash, '#login-title');
  window.history.replaceState(null, '', '/login#onboarding-draft-help');
  fireEvent(window, new window.HashChangeEvent('hashchange'));
  assert.equal(window.location.hash, '#onboarding-draft-help');
  unmount();
  window.history.replaceState(null, '', '/workspace#onboarding-draft=Reviewed');
  fireEvent(window, new window.HashChangeEvent('hashchange'));
  assert.equal(window.location.hash, '#onboarding-draft=Reviewed');
});

void test('Tab and Enter start one native Microsoft navigation, and Back allows retry', async () => {
  const user = userEvent.setup({ document });
  render(<LoginScreen error={null} />);
  const link = screen.getByRole('link', { name: 'Continue with Microsoft' });
  await user.tab();
  assert.equal(document.activeElement, link);
  assert.equal(link.getAttribute('href'), '/api/auth/microsoft/start');
  await user.keyboard('{Enter}{Enter}');
  assert.deepEqual(prevented, [false, true]);
  assert.equal(document.activeElement, link);
  assert.equal(link.getAttribute('aria-disabled'), 'true');
  assert.equal(link.getAttribute('aria-busy'), 'true');
  assert.match(screen.getByRole('status').textContent, /opening microsoft/i);
  assert.match(link.textContent, /opening microsoft/i);
  fireEvent(window, new window.PageTransitionEvent('pageshow', { persisted: false }));
  assert.equal(link.getAttribute('aria-busy'), 'true');
  fireEvent(window, new window.PageTransitionEvent('pageshow', { persisted: true }));
  assert.equal(link.hasAttribute('aria-disabled'), false);
  assert.equal(link.textContent, 'Continue with Microsoft');
  await user.keyboard('{Enter}');
  assert.deepEqual(prevented, [false, true, false]);
});

void test('a stalled transition releases the same link for manual retry without automatic navigation', (t) => {
  let timeout: (() => void) | undefined;
  t.mock.method(window, 'setTimeout', (callback: () => void, delay: number) => {
    assert.ok(delay >= 5000 && delay <= 30000);
    timeout = callback;
    return 42;
  });
  const path = '/workspace/resources?scope=all#benefits';
  render(<MicrosoftSignInLink variant="login" returnTo={path} />);
  const link = screen.getByRole('link');
  fireEvent.click(link);
  fireEvent.click(link);
  assert.deepEqual(prevented, [false, true]);
  assert.ok(timeout);
  act(timeout);
  assert.equal(link.hasAttribute('aria-busy'), false);
  assert.match(link.textContent, /try.*again/i);
  assert.match(screen.getByRole('status').textContent, /try.*again/i);
  assert.deepEqual(prevented, [false, true]);
  fireEvent.click(link);
  assert.deepEqual(prevented, [false, true, false]);
  assert.equal(
    link.getAttribute('href'),
    '/api/auth/microsoft/start?returnTo=' + encodeURIComponent(path),
  );
});

void test('retry describes only the safe callback message and keeps the native sign-in link', async () => {
  const user = userEvent.setup({ document });
  const safe = 'Microsoft sign-in could not be completed. Please try again.';
  const { rerender } = render(<LoginScreen error={safe} />);
  const link = screen.getByRole('link', { description: safe });
  assert.equal(screen.getByRole('alert').textContent, safe);
  await user.tab();
  assert.equal(document.activeElement, link);
  rerender(<LoginScreen error="Provider details: synthetic-secret https://example.invalid" />);
  assert.doesNotMatch(
    document.body.innerHTML,
    /synthetic-secret|example.invalid|Provider details/i,
  );
  assert.match(screen.getByRole('alert').textContent, /Microsoft sign-in/i);
  await user.keyboard('{Enter}');
  assert.deepEqual(prevented, [false]);
});

void test('modified clicks and the default admin variant retain native link behavior', () => {
  const { rerender } = render(<LoginScreen error={null} />);
  const link = screen.getByRole('link');
  fireEvent.click(link, { ctrlKey: true });
  fireEvent.click(link, { metaKey: true });
  fireEvent.click(link, { shiftKey: true });
  assert.equal(link.hasAttribute('aria-busy'), false);
  rerender(<MicrosoftSignInLink returnTo="/admin" />);
  const admin = screen.getByRole('link');
  fireEvent.click(admin);
  fireEvent.click(admin);
  assert.equal(admin.getAttribute('href'), '/api/auth/microsoft/start?returnTo=%2Fadmin');
  assert.equal(screen.queryByRole('status'), null);
  assert.deepEqual(prevented, [false, false, false, false, false]);
});
