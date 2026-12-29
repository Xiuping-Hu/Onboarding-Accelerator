import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import type { RoadmapUpdateNotice, WorkspaceOnboardingState } from '@onboarding/shared';
import { JSDOM } from 'jsdom';
import React, { type ComponentProps } from 'react';
import type { WorkspaceRouteState } from './WorkspaceRouteContext';

const { window } = new JSDOM('<!doctype html><body></body>', {
  url: 'https://workspace.test/workspace',
});
Object.assign(globalThis, {
  React,
  document: window.document,
  window,
  self: window,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { cleanup, fireEvent, render, screen } = await import('@testing-library/react');
const { WorkspaceStatusAlert } = await import('./WorkspaceStatusAlert');
const { WorkspaceRouteProvider } = await import('./WorkspaceRouteContext');
const { OverviewDashboard } = await import('./overview/OverviewDashboard');
const { TasksDashboard } = await import('../tasks/components/TasksDashboard');
const { ResourcesDashboard } = await import('../resources/components/ResourcesDashboard');
afterEach(cleanup);
after(() => window.close());

const notice: RoadmapUpdateNotice = {
  id: 'notice-2',
  userId: 'test-user',
  roadmapVersionId: 'version-2',
  roadmapVersionNumber: 2,
  ingestionRunId: null,
  retainedItemCount: 1,
  addedItemCount: 2,
  retiredItemCount: 0,
  preservedCompletedCount: 1,
  createdAt: '2026-01-01T00:00:00Z',
  readAt: null,
};
const defaults: ComponentProps<typeof WorkspaceStatusAlert> = {
  apiError: null,
  isSigningOut: false,
  logoutError: null,
  noticeActionPending: false,
  noticeError: null,
  onDismissRoadmapNotice: async () => true,
  onLogout() {},
  onRetry() {},
  onViewRoadmapNotice: async () => {},
  roadmapNotice: null,
  syncStatus: 'current',
};

void test('sign-out and blocking errors have one announcement and retry only the active operation', () => {
  const actions: string[] = [];
  const props = {
    ...defaults,
    roadmapNotice: notice,
    syncStatus: 'pending' as const,
    apiError: 'Progress failed.',
    logoutError: 'Sign-out failed.',
    onRetry: () => actions.push('retry'),
    onLogout: () => actions.push('logout'),
  };
  const view = render(<WorkspaceStatusAlert {...props} isSigningOut />);
  assert.equal(screen.getByRole('status').textContent, 'Signing you out…');
  assert.ok(!screen.queryByRole('alert'));
  assert.ok(!screen.queryByRole('button'));
  view.rerender(<WorkspaceStatusAlert {...props} />);
  assert.equal(screen.getByRole('alert').textContent, props.logoutError);
  assert.ok(!screen.queryByRole('status'));
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  view.rerender(<WorkspaceStatusAlert {...props} logoutError={null} />);
  assert.equal(screen.getByRole('alert').textContent, props.apiError);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  assert.deepEqual(actions, ['logout', 'retry']);
  view.rerender(<WorkspaceStatusAlert {...defaults} />);
  assert.equal(view.container.childElementCount, 0);
});

void test('a failed dismissal has its own alert and does not repeat the roadmap announcement or actions', () => {
  const actions: string[] = [];
  const props = {
    ...defaults,
    roadmapNotice: notice,
    onDismissRoadmapNotice: async (id: string) => {
      actions.push(id);
      return true;
    },
    onViewRoadmapNotice: async () => {
      actions.push('view');
    },
  };
  const view = render(<WorkspaceStatusAlert {...props} />);
  const status = screen.getByRole('status');
  const original = status.textContent;
  assert.match(original ?? '', /1 task state and added 2 tasks/);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  view.rerender(<WorkspaceStatusAlert {...props} noticeActionPending />);
  for (const button of screen.getAllByRole<HTMLButtonElement>('button')) {
    assert.ok(button.disabled);
    button.click();
  }
  view.rerender(<WorkspaceStatusAlert {...props} noticeError="Could not dismiss" />);
  const error = screen.getByRole('alert');
  assert.equal(error.textContent, 'Could not dismiss');
  assert.ok(!error.closest('[role="status"]'), 'a failure must not trigger two live regions');
  assert.ok(screen.getByRole('status') === status);
  assert.equal(status.textContent, original);
  assert.ok(!status.querySelector('button'));
  fireEvent.click(screen.getByRole('button', { name: 'View latest roadmap' }));
  assert.deepEqual(actions, [notice.id, 'view']);
});

void test('background sync and a distinct applied update each appear once across refreshes', () => {
  const props = { ...defaults, roadmapNotice: notice };
  const view = render(<WorkspaceStatusAlert {...props} syncStatus="pending" />);
  const update = screen.getByText(/Your roadmap now reflects/);
  assert.equal(screen.getAllByRole('status').length, 2);
  assert.ok(screen.getByText(/A newer roadmap is syncing/));
  view.rerender(
    <WorkspaceStatusAlert {...props} roadmapNotice={{ ...notice }} syncStatus="failed" />,
  );
  assert.equal(screen.getAllByRole('status').length, 2);
  assert.ok(!screen.queryByText(/A newer roadmap is syncing/));
  assert.ok(screen.getByText(/could not be synced/));
  view.rerender(<WorkspaceStatusAlert {...props} />);
  assert.ok(screen.getByText(/Your roadmap now reflects/) === update);
  assert.equal(screen.getAllByRole('status').length, 1);
});

void test('long literal errors can wrap without hiding the separate retry action', () => {
  const error = '<b>literal</b>' + 'x'.repeat(300);
  render(<WorkspaceStatusAlert {...defaults} apiError={error} />);
  const alert = screen.getByRole('alert');
  assert.ok(!alert.querySelector('b'));
  const banner = alert.closest('[data-slot="alert"]');
  assert.ok(banner);
  assert.ok(banner.classList.contains('[overflow-wrap:anywhere]'));
  assert.ok(banner.classList.contains('flex-wrap'));
  assert.equal(alert.textContent, error);
  assert.ok(banner.contains(screen.getByRole('button', { name: 'Try again' })));
});

function dashboard(Page: typeof OverviewDashboard, changes: Partial<WorkspaceRouteState> = {}) {
  const route: WorkspaceRouteState = {
    apiError: null,
    graph: null,
    isGuideEmpty: false,
    isLoading: false,
    knowledgeMapEnabled: false,
    onboarding: null,
    onboardingIsLoading: false,
    pendingTaskIds: [],
    sources: [],
    onRetry() {},
    onTransitionTask: async () => {},
    ...changes,
  };
  return (
    <WorkspaceRouteProvider value={route}>
      <WorkspaceStatusAlert {...defaults} apiError={route.apiError} />
      <Page />
    </WorkspaceRouteProvider>
  );
}

void test('one overview request exposes one loading announcement and keeps all three placeholders', () => {
  const { container } = render(dashboard(OverviewDashboard, { onboardingIsLoading: true }));
  assert.equal(screen.getAllByRole('status').length, 1);
  assert.equal(container.querySelectorAll('[data-slot="skeleton"]').length, 10);
  assert.ok(screen.getByRole('link', { name: 'View all' }));
});

void test('overview reserves room for the chart, current stage and roadmap before data arrives', () => {
  const view = render(dashboard(OverviewDashboard));
  const [progress, roadmap, upcoming] = view.container.querySelectorAll('section');
  assert.ok(progress && roadmap && upcoming, 'render all three dashboard sections');
  assert.equal(progress.getAttribute('aria-hidden'), 'true');
  assert.equal(roadmap.getAttribute('aria-hidden'), 'true');
  const chart = progress.querySelector('[data-slot="skeleton"].size-32');
  assert.ok(chart, 'reserve the same square as the progress chart');
  assert.ok(chart.parentElement?.classList.contains('max-md:grid-cols-1'));
  assert.ok(roadmap.querySelector('[data-slot="skeleton"].rounded-full'));
  assert.ok(upcoming.contains(screen.getByRole('link', { name: 'View all' })));
  view.rerender(dashboard(OverviewDashboard, { onboarding: preparing }));
  assert.equal(view.container.querySelectorAll('[data-slot="skeleton"]').length, 0);
});

const preparing = {
  status: 'empty',
  message: 'Roadmap is being prepared from the latest knowledge base.',
  newestUnreadNotice: null,
  unreadNoticeCount: 0,
} satisfies WorkspaceOnboardingState;

const handbook = {
  id: 'handbook',
  href: '/api/sources/handbook',
  title: 'Employee handbook',
  excerpt: 'Start with account setup.',
};

for (const Page of [OverviewDashboard, TasksDashboard]) {
  void test(Page.name + ' points to visible resources without promising a new roadmap', () => {
    const onboarding = { ...preparing, authorizedResources: [handbook] };
    const view = render(dashboard(Page, { onboarding }));
    assert.ok(
      screen.getByRole('heading', {
        name: Page === OverviewDashboard ? 'No roadmap assigned' : 'No tasks assigned',
      }),
    );
    assert.equal(
      screen.getByRole('link', { name: 'Browse resources' }).getAttribute('href'),
      '/workspace/resources',
    );
    assert.ok(!screen.queryByRole('checkbox'));
    assert.ok(!screen.queryByRole('status'));
    assert.doesNotMatch(view.container.textContent, /prepared|pending|current roadmap|\d+%/i);
    view.rerender(dashboard(Page, { onboarding: { ...preparing, authorizedResources: [] } }));
    assert.ok(screen.getByText(/Onboarding Assistant/));
    assert.ok(!screen.queryByRole('link', { name: 'Browse resources' }));
    assert.doesNotMatch(view.container.textContent, /prepared|pending|current roadmap/i);
    view.rerender(dashboard(Page, { onboarding: preparing }));
    assert.ok(screen.getByText(preparing.message));
  });
}

void test('resources distinguish published, empty, invalid and legacy unavailable responses', () => {
  const onboarding = { ...preparing, authorizedResources: [handbook] };
  const view = render(dashboard(ResourcesDashboard, { onboarding }));
  assert.ok(screen.getByRole('searchbox', { name: 'Search published resources' }));
  assert.ok(screen.getByRole('heading', { name: handbook.title }));
  assert.ok(screen.getByText(handbook.excerpt));
  assert.equal(
    screen.getByRole('link', { name: 'Open resource' }).getAttribute('href'),
    handbook.href,
  );

  view.rerender(
    dashboard(ResourcesDashboard, { onboarding: { ...preparing, authorizedResources: [] } }),
  );
  assert.ok(screen.getByRole('heading', { name: 'No resources available' }));
  assert.ok(screen.getByText(/no published resources.*access/i));
  assert.doesNotMatch(view.container.textContent, /roadmap|unavailable/i);
  assert.ok(!screen.queryByRole('link'));
  assert.ok(!screen.queryByRole('searchbox'));

  const unsafe = { ...handbook, title: 'Hidden document', href: 'file:///private/handbook.pdf' };
  view.rerender(
    dashboard(ResourcesDashboard, {
      onboarding: { ...preparing, authorizedResources: [handbook, unsafe] },
    }),
  );
  assert.ok(screen.getByText(/could not be safely resolved/i));
  assert.doesNotMatch(view.container.innerHTML, /private|handbook|Hidden document/i);
  assert.ok(!screen.queryByRole('link'));
  view.rerender(dashboard(ResourcesDashboard, { onboarding: preparing }));
  assert.ok(screen.getByRole('heading', { name: 'Resources unavailable' }));
});

void test('resources show loading on the first render and preserve genuine load errors', () => {
  const view = render(dashboard(ResourcesDashboard));
  assert.ok(screen.getByRole('status', { name: 'Loading onboarding resources' }));
  assert.ok(!screen.queryByText('Resources unavailable'));
  view.rerender(dashboard(ResourcesDashboard, { apiError: 'Could not load onboarding progress.' }));
  assert.ok(screen.getByRole('alert'));
  assert.ok(screen.getByRole('heading', { name: 'Resources unavailable' }));
  assert.ok(!screen.queryByRole('searchbox'));
});

void test('the tasks placeholder reserves the heading and rows without exposing actions', () => {
  const view = render(dashboard(TasksDashboard));
  const loading = screen.getByRole('status', { name: 'Loading onboarding tasks' });
  assert.equal(loading.querySelectorAll('[data-slot="skeleton"]').length, 6);
  assert.ok(loading.querySelector('[aria-hidden="true"]'));
  assert.ok(!screen.queryByRole('button', { name: 'Jump to next task' }));
  assert.ok(!screen.queryByRole('checkbox'));
  view.rerender(dashboard(TasksDashboard, { onboarding: preparing }));
  assert.ok(!screen.queryByRole('status'));
  assert.equal(view.container.querySelectorAll('[data-slot="skeleton"]').length, 0);
});

for (const Page of [OverviewDashboard, TasksDashboard]) {
  void test(Page.name + ' keeps the same loading layout when the first effect starts', () => {
    const view = render(dashboard(Page));
    const skeleton = view.container.querySelector('[data-slot="skeleton"]');
    assert.ok(skeleton, 'show the loading layout before the first effect');
    view.rerender(dashboard(Page, { onboardingIsLoading: true }));
    assert.ok(view.container.querySelector('[data-slot="skeleton"]') === skeleton);
  });

  void test(Page.name + ' distinguishes a failed read from one preparation message', () => {
    const view = render(dashboard(Page, { apiError: 'Could not load onboarding progress.' }));
    assert.equal(screen.getAllByRole('alert').length, 1);
    assert.ok(!screen.queryByRole('status'));
    assert.equal(screen.queryAllByText(/being prepared/).length, 0);
    view.rerender(dashboard(Page, { onboarding: preparing }));
    assert.ok(!screen.queryByRole('alert'));
    assert.equal(screen.getAllByText(preparing.message).length, 1);
  });
}

void test('a background refresh does not replace an unavailable percentage with a loading card', () => {
  const onboarding: WorkspaceOnboardingState = {
    status: 'ready',
    roadmap: {
      roadmapId: 'roadmap',
      versionId: 'v1',
      versionNumber: 1,
      title: 'Tools',
      stages: [
        {
          id: 'intro',
          stableKey: 'intro',
          position: 1,
          title: 'Introduction',
          description: 'Start here',
          dependsOnStageKeys: [],
          tasks: [],
        },
      ],
      sourceReferences: [],
    },
    userState: {
      appliedVersionId: 'v1',
      stateRevision: 1,
      syncStatus: 'current',
      tasks: [],
      upcomingTasks: [],
      progress: {
        completedTaskCount: 0,
        totalTaskCount: 0,
        completedWeight: 0,
        totalWeight: 0,
        currentStageId: null,
        percentComplete: null,
      },
    },
    newestUnreadNotice: null,
    unreadNoticeCount: 0,
  };
  const view = render(dashboard(OverviewDashboard, { onboarding }));
  const progress = screen.getByText('Progress unavailable');
  view.rerender(dashboard(OverviewDashboard, { onboarding, onboardingIsLoading: true }));
  assert.ok(progress.isConnected);
  assert.ok(!screen.queryByRole('status'));
});
