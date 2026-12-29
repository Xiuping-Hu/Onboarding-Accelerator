import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import type { StaticRoadmapTask, WorkspaceOnboardingState } from '@onboarding/shared';
import { JSDOM } from 'jsdom';
import React from 'react';
import {
  deriveAllTasks,
  deriveUpcomingTasks,
  deriveWorkspaceRoadmap,
} from '@/features/workspace/workspaceDashboardModel';
import type { WorkspaceRouteState } from '../WorkspaceRouteContext';

const { window } = new JSDOM('<!doctype html><body></body>');
Object.assign(globalThis, {
  React,
  window,
  document: window.document,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { render, cleanup, screen } = await import('@testing-library/react');
const userEvent = (await import('@testing-library/user-event')).default;
const { WorkspaceRouteProvider } = await import('../WorkspaceRouteContext');
const { TasksDashboard } = await import('../../tasks/components/TasksDashboard');
const { RoadmapSection } = await import('../overview/RoadmapSection');
const { RoadmapStageCard } = await import('../overview/RoadmapStageCard');
const { OnboardingTaskRow } = await import('./OnboardingTaskRow');
afterEach(cleanup);
after(() => window.close());

function task(title: string, position: number, required = true): StaticRoadmapTask {
  return {
    id: 'id-' + title,
    stableKey: title.toLowerCase(),
    title,
    position,
    required,
    countsTowardProgress: required,
    weight: 1,
    dependsOnTaskKeys: [],
  };
}

function plan(): Extract<WorkspaceOnboardingState, { status: 'ready' }> {
  const stages = [
    {
      id: 's2',
      stableKey: 'delivery',
      position: 2,
      title: 'Delivery',
      description: '',
      dependsOnStageKeys: ['setup'],
      tasks: [task('Submit', 1)],
    },
    {
      id: 's1',
      stableKey: 'setup',
      position: 1,
      title: 'Setup',
      description: '',
      dependsOnStageKeys: [],
      tasks: [task('Tour', 2, false), task('Access', 1)],
    },
  ];
  const tasks = stages.flatMap((stage) =>
    stage.tasks.map(({ id, stableKey }) => ({
      canonicalItemId: id,
      stableKey,
      taskInstanceId: 'instance-' + stableKey,
      status: 'not_started' as const,
      taskRevision: 7,
    })),
  );
  return {
    status: 'ready',
    newestUnreadNotice: null,
    unreadNoticeCount: 0,
    roadmap: {
      roadmapId: 'map',
      versionId: 'v2',
      versionNumber: 2,
      title: 'My plan',
      stages,
      sourceReferences: [],
    },
    userState: {
      appliedVersionId: 'v2',
      stateRevision: 4,
      syncStatus: 'current',
      tasks,
      upcomingTasks: [{ ...tasks[0]! }],
      progress: {
        currentStageId: 's1',
        completedTaskCount: 0,
        totalTaskCount: 2,
        completedWeight: 0,
        totalWeight: 2,
        percentComplete: 0,
      },
    },
  };
}

function page(
  onboarding: WorkspaceOnboardingState,
  onTransitionTask: WorkspaceRouteState['onTransitionTask'],
  pendingTaskIds: string[] = [],
) {
  return (
    <WorkspaceRouteProvider
      value={{
        onboarding,
        onTransitionTask,
        pendingTaskIds,
        onboardingIsLoading: false,
        apiError: null,
        isGuideEmpty: true,
        isLoading: false,
        knowledgeMapEnabled: false,
        graph: null,
        onRetry() {},
        sources: [],
      }}
    >
      <TasksDashboard />
    </WorkspaceRouteProvider>
  );
}

void test('long roadmap, task and prerequisite names wrap without changing labels or disabled controls', () => {
  const state = plan();
  const dependency = 'Orientation'.repeat(45);
  const title = 'Setup_'.repeat(85);
  const description = '说明'.repeat(250);
  state.roadmap.title = 'Plan'.repeat(100);
  state.roadmap.stages[1]!.title = dependency;
  const item = state.roadmap.stages[0]!.tasks[0]!;
  item.title = title;
  item.description = description;
  const send = async () => {};
  const view = render(page(state, send));
  const wrapping = '[class~="[overflow-wrap:anywhere]"]';
  assert.ok(
    screen.getByRole('heading', { name: state.roadmap.title + ' tasks' }).closest(wrapping),
  );
  assert.ok(screen.getByText(description).closest(wrapping));
  for (const compact of [false, true]) {
    if (compact) {
      state.roadmap.stages[1]!.tasks[0]!.title = dependency;
      item.dependsOnTaskKeys = ['tour'];
      view.rerender(
        <ul>
          <OnboardingTaskRow
            task={deriveUpcomingTasks(state).items[0]!}
            compact
            pending={false}
            onTransitionTask={send}
          />
        </ul>,
      );
    }
    const reason = compact
      ? `Complete “${dependency}” first.`
      : `Finish the “${dependency}” stage first.`;
    const checkbox = screen.getByRole<HTMLInputElement>('checkbox', {
      name: title,
      description: new RegExp(reason),
    });
    assert.equal(checkbox.disabled, true);
    assert.ok(checkbox.classList.contains('shrink-0'));
    assert.ok(screen.getByText(title).closest(wrapping));
    assert.ok(screen.getByText(reason).closest(wrapping));
  }
  view.rerender(<RoadmapSection isLoading={false} roadmap={deriveWorkspaceRoadmap(state)} />);
  for (const name of [state.roadmap.title, dependency]) {
    assert.ok(screen.getByRole('heading', { name }).closest(wrapping));
  }
});

void test('both task views respect prerequisites outside the upcoming shortlist without submitting a blocked change', async () => {
  const state = plan();
  const user = userEvent.setup({ document: window.document });
  const calls: unknown[][] = [];
  const send: WorkspaceRouteState['onTransitionTask'] = async (...args) => {
    calls.push(args);
  };
  const view = render(page(state, send));
  const submit = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Submit' });
  assert.equal(submit.disabled, true);
  assert.ok(screen.getByRole('checkbox', { name: 'Submit', description: /Setup/ }));
  await user.click(submit);
  assert.deepEqual(calls, []);
  const compact = deriveUpcomingTasks(state).items[0]!;
  view.rerender(
    <ul>
      <OnboardingTaskRow task={compact} compact pending={false} onTransitionTask={send} />
    </ul>,
  );
  assert.equal(
    screen.getByRole<HTMLInputElement>('checkbox', { description: /Setup/ }).disabled,
    true,
  );
  assert.equal(screen.queryByText('Next up'), null);
  state.userState.tasks[2]!.status = 'waived';
  const next = deriveUpcomingTasks(state).items[0]!;
  view.rerender(
    <ul>
      <OnboardingTaskRow task={next} compact pending={false} onTransitionTask={send} />
    </ul>,
  );
  assert.equal(screen.getByRole<HTMLInputElement>('checkbox').disabled, false);
  assert.deepEqual(calls, []);
});

void test('plan order and prerequisites determine one keyboard-accessible suggestion without checking it', async () => {
  const state = plan();
  state.roadmap.stages[1]!.tasks[1]!.dependsOnTaskKeys = ['tour'];
  const original = structuredClone(state);
  const user = userEvent.setup({ document: window.document });
  const calls: unknown[][] = [];
  const send: WorkspaceRouteState['onTransitionTask'] = async (...args) => {
    calls.push(args);
  };
  const view = render(page(state, send));
  assert.deepEqual(
    deriveAllTasks(state).map((item) => item.title),
    ['Access', 'Tour', 'Submit'],
  );
  assert.ok(screen.getByRole('checkbox', { name: 'Access', description: /Tour/ }));
  const next = screen.getByRole<HTMLInputElement>('checkbox', {
    name: 'Tour',
    description: /first available.*roadmap order/i,
  });
  assert.equal(screen.getAllByText('Next up').length, 1);
  await user.tab();
  assert.equal(
    window.document.activeElement,
    screen.getByRole('button', { name: 'Jump to next task' }),
  );
  await user.keyboard('{Enter}');
  assert.equal(window.document.activeElement, next);
  assert.equal(next.checked, false);
  assert.deepEqual(calls, []);
  assert.deepEqual(state, original);
  await user.keyboard(' ');
  assert.deepEqual(calls, [['instance-tour', 'completed', 7]]);
  view.rerender(page(state, send, ['instance-tour']));
  assert.equal(screen.queryByText('Next up'), null);
  assert.equal(screen.queryByRole('button', { name: 'Jump to next task' }), null);
  assert.equal(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Access' }).disabled, true);
  const saved = structuredClone(state);
  saved.userState.tasks[1]!.status = 'completed';
  view.rerender(page(saved, send));
  assert.ok(screen.getByRole('checkbox', { name: 'Access', description: /Next up/ }));
  assert.deepEqual(calls, [['instance-tour', 'completed', 7]]);
});

void test('required work and waivers drive stage completion independently of optional overdue work and weighted progress', () => {
  const state = plan();
  state.userState.tasks[2]!.status = 'waived';
  state.userState.tasks[1]!.dueAt = '2000-01-01T00:00:00Z';
  const stage = deriveWorkspaceRoadmap(state).stages.find((row) => row.id === 's1')!;
  assert.equal(stage.status, 'completed');
  render(
    <ol>
      <RoadmapStageCard stage={stage} />
    </ol>,
  );
  const bar = screen.getByRole('progressbar', { name: /Setup/ });
  assert.equal(bar.getAttribute('max'), '1');
  assert.equal(bar.getAttribute('value'), '1');
  assert.match(bar.getAttribute('aria-valuetext') ?? '', /required tasks.*1 of 1.*1 waived/i);
  assert.equal(state.userState.progress.percentComplete, 0);
});

void test('a stage with no required rows needs all tasks and missing state cannot unlock a dependency', () => {
  const state = plan();
  state.roadmap.stages[1]!.tasks[1]!.required = false;
  state.userState.tasks[2]!.status = 'completed';
  assert.match(deriveUpcomingTasks(state).items[0]!.lockedReason ?? '', /Setup/);
  state.userState.tasks[1]!.status = 'waived';
  assert.equal(deriveUpcomingTasks(state).items[0]!.lockedReason, undefined);
  state.userState.tasks[1]!.stableKey = 'retired';
  assert.ok(deriveUpcomingTasks(state).items[0]!.lockedReason);
  const stage = deriveWorkspaceRoadmap(state).stages.find((row) => row.id === 's1')!;
  assert.equal(stage.status, 'status-unavailable');
  render(
    <ol>
      <RoadmapStageCard stage={stage} />
    </ol>,
  );
  assert.equal(screen.queryByRole('progressbar'), null);
  state.roadmap.stages[0]!.tasks[0]!.dependsOnTaskKeys = ['private-stale-key'];
  const reason = deriveUpcomingTasks(state).items[0]!.lockedReason;
  assert.ok(reason);
  assert.doesNotMatch(reason, /private-stale-key/);
});

void test('manual blocking is distinct from dependency locks and mismatched versions cannot suggest actions', () => {
  const state = plan();
  state.userState.tasks[2]!.status = 'blocked';
  const tasks = deriveAllTasks(state);
  assert.equal(tasks[0]?.lockedReason, undefined);
  assert.deepEqual(
    tasks.filter((item) => item.recommended).map((item) => item.title),
    ['Tour'],
  );
  state.userState.appliedVersionId = 'old';
  const stale = deriveAllTasks(state);
  assert.ok(stale.every((item) => !item.recommended && item.lockedReason));
});

void test('the shortlist cannot promote another suggestion and a settled plan has no action', () => {
  const state = plan();
  state.roadmap.stages[0]!.dependsOnStageKeys = [];
  state.userState.tasks[2]!.status = 'in_progress';
  const upcoming = deriveUpcomingTasks(state).items[0]!;
  assert.equal(upcoming.title, 'Submit');
  assert.equal(upcoming.lockedReason, undefined);
  assert.equal(upcoming.recommended, undefined);
  assert.equal(deriveAllTasks(state).find((row) => row.recommended)?.title, 'Access');
  for (const task of state.userState.tasks) {
    task.status = task.stableKey === 'tour' ? 'waived' : 'completed';
  }
  render(page(state, async () => assert.fail('A settled plan cannot submit')));
  assert.equal(screen.queryByRole('checkbox'), null);
  assert.equal(screen.queryByText('Next up'), null);
  assert.equal(screen.queryByRole('button', { name: 'Jump to next task' }), null);
  assert.equal(deriveUpcomingTasks(state).status, 'empty');
});
