import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import type { WorkspaceOnboardingState } from '@onboarding/shared';
import React from 'react';
import { JSDOM } from 'jsdom';
import {
  createWorkspaceDashboardModel,
  deriveAllTasks,
} from '@/features/workspace/workspaceDashboardModel';

const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://workspace.test/workspace' });
const { window } = dom;
Object.assign(globalThis, {
  React,
  window,
  document: window.document,
  IS_REACT_ACT_ENVIRONMENT: true,
});
window.matchMedia = (media) => ({
  media,
  matches: true,
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent() {
    return false;
  },
});
window.HTMLElement.prototype.scrollIntoView = () => {};
const { render, renderHook, act, screen, waitFor, cleanup } =
  await import('@testing-library/react');
const userEvent = (await import('@testing-library/user-event')).default;
const { useWorkspaceOnboarding } =
  await import('@/features/workspace/controller/useWorkspaceOnboarding');
const { useWorkspaceController } =
  await import('@/features/workspace/controller/useWorkspaceController');
const { AppRouterContext } =
  await import('next/dist/shared/lib/app-router-context.shared-runtime.js');
const { WorkspaceRouteProvider } = await import('../WorkspaceRouteContext');
const { TasksDashboard } = await import('../../tasks/components/TasksDashboard');
const { ProgressCard } = await import('../overview/ProgressCard');
const { RoadmapSection } = await import('../overview/RoadmapSection');
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
after(() => window.close());

function ready(version = 1): Extract<WorkspaceOnboardingState, { status: 'ready' }> {
  const task = {
    taskInstanceId: 'instance-' + version,
    canonicalItemId: 'item-' + version,
    stableKey: 'access',
    status: 'not_started' as const,
    taskRevision: 1,
  };
  return {
    status: 'ready',
    newestUnreadNotice: null,
    unreadNoticeCount: 0,
    roadmap: {
      roadmapId: 'roadmap',
      versionId: 'v' + version,
      versionNumber: version,
      title: 'Roadmap ' + version,
      sourceReferences: [],
      stages: [
        {
          id: 'stage',
          stableKey: 'tools',
          position: 1,
          title: 'Tools',
          description: 'Tool access',
          dependsOnStageKeys: [],
          tasks: [
            {
              id: task.canonicalItemId,
              stableKey: task.stableKey,
              title: 'Request ' + version,
              description: 'Details ' + version,
              position: 1,
              weight: 1,
              countsTowardProgress: true,
              required: true,
              dependsOnTaskKeys: [],
            },
          ],
        },
      ],
    },
    userState: {
      appliedVersionId: 'v' + version,
      stateRevision: version,
      syncStatus: 'current',
      tasks: [task],
      upcomingTasks: [{ ...task }],
      progress: {
        currentStageId: 'stage',
        completedTaskCount: 0,
        totalTaskCount: 1,
        totalWeight: 1,
        completedWeight: 0,
        percentComplete: 0,
      },
    },
  };
}

function fixture() {
  const calls: string[] = [];
  const sessions = ['First chat', 'Second chat'].map((id) => ({
    id,
    title: id,
    chatHistory: [],
    settings: { webSearchEnabled: false },
    guide: { rootNodeIds: [], nodes: {}, expandedNodeIds: [] },
  }));
  const api = {
    read: async () => Response.json(ready()),
    update: async () => Response.json({ error: 'Conflict' }, { status: 409 }),
  };
  globalThis.fetch = async (path, init) => {
    if (path === '/api/sessions') return Response.json({ sessions });
    if (path === '/api/sessions/First%20chat/guide/root')
      return Response.json({ session: sessions[0], sources: [] });
    calls.push((init?.method ?? 'GET') + ' ' + String(path));
    return init?.method === 'PATCH' ? api.update() : api.read();
  };
  return { calls, api };
}

function TaskPage() {
  const { route, assistant } = useWorkspaceController({
    account: { userId: 'fixture' },
    pathname: '/workspace/tasks',
  });
  return (
    <WorkspaceRouteProvider value={route}>
      <TasksDashboard />
      <button type="button" onClick={() => assistant.onSelectSession('Second chat')}>
        Switch chat
      </button>
      <span>{assistant.activeSessionId}</span>
      {route.apiError ? <p role="alert">{route.apiError}</p> : null}
    </WorkspaceRouteProvider>
  );
}

void test('a failed completion remains unchecked and retryable after switching chats', async () => {
  const { calls, api } = fixture();
  let release!: (response: Response) => void;
  api.update = () =>
    new Promise<Response>((resolve) => {
      release = resolve;
    });
  const user = userEvent.setup({ document: window.document });
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
  render(
    <AppRouterContext.Provider value={router}>
      <TaskPage />
    </AppRouterContext.Provider>,
  );
  const checkbox = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Request 1' });
  assert.ok(await screen.findByText('First chat'));
  assert.ok(screen.getByText('Details 1'));
  await user.tab();
  assert.ok(document.activeElement === checkbox);
  await user.keyboard(' ');
  assert.equal(checkbox.disabled, true);
  await user.click(screen.getByRole('button', { name: 'Switch chat' }));
  assert.ok(screen.getByText('Second chat'));
  assert.ok(screen.getByText('Details 1'));
  assert.deepEqual(calls, ['GET /api/onboarding', 'PATCH /api/onboarding/tasks/instance-1']);
  await act(async () => release(Response.json({ error: 'Conflict' }, { status: 409 })));
  assert.ok(screen.getByRole('alert'));
  assert.equal(checkbox.disabled, false);
  assert.equal(checkbox.checked, false);
  assert.deepEqual(calls, [
    'GET /api/onboarding',
    'PATCH /api/onboarding/tasks/instance-1',
    'GET /api/onboarding',
  ]);

  const committed = ready();
  const task = committed.userState.tasks[0]!;
  task.status = 'completed';
  task.taskRevision = 2;
  committed.userState.stateRevision = 2;
  committed.userState.upcomingTasks = [];
  Object.assign(committed.userState.progress, {
    completedTaskCount: 1,
    completedWeight: 1,
    percentComplete: 100,
    currentStageId: null,
  });
  api.update = async () => Response.json({ task, taskRevision: 2, stateRevision: 2 });
  api.read = async () => Response.json(committed);
  await user.click(checkbox);
  assert.ok(await screen.findByText('Completed'));
  assert.ok(screen.getByText(/1 of 1 progress-bearing tasks completed/));
  assert.equal(screen.queryByRole('alert'), null);
  assert.equal(screen.queryByRole('checkbox'), null);
  assert.deepEqual(calls.slice(3), [
    'PATCH /api/onboarding/tasks/instance-1',
    'GET /api/onboarding',
  ]);
});

void test('an older progress read cannot restore retired task details after a newer read', async () => {
  const { api } = fixture();
  const { result } = renderHook(useWorkspaceOnboarding);
  await waitFor(() => assert.equal(result.current.state?.status, 'ready'));
  let finish!: (response: Response) => void;
  api.read = () =>
    new Promise<Response>((resolve) => {
      finish = resolve;
    });
  let earlier!: Promise<WorkspaceOnboardingState | null>;
  act(() => {
    earlier = result.current.reload();
  });
  api.read = async () => Response.json(ready(2));
  await act(async () => {
    await result.current.reload();
  });
  await act(async () => {
    finish(Response.json(ready(1)));
    await earlier;
  });
  assert.deepEqual(result.current.state, ready(2));
  assert.equal(deriveAllTasks(result.current.state!)[0]?.description, 'Details 2');
});

void test('a denied progress refresh removes the old task details and prevents a queued completion', async () => {
  const { calls, api } = fixture();
  const { result } = renderHook(useWorkspaceOnboarding);
  await waitFor(() => assert.equal(result.current.state?.status, 'ready'));
  const stale = result.current.transitionTask;
  api.read = async () => Response.json({ error: 'Access denied' }, { status: 403 });
  await act(async () => {
    await result.current.reload();
  });
  await act(async () => {
    await stale('instance-1', 'completed', 1);
  });
  assert.deepEqual(calls, ['GET /api/onboarding', 'GET /api/onboarding']);
  assert.equal(result.current.state, null);
  assert.match(result.current.error ?? '', /Could not load onboarding progress/);
});

void test('old task callbacks, retired instances and obsolete task revisions cannot submit after refresh', async () => {
  const { calls, api } = fixture();
  const { result } = renderHook(useWorkspaceOnboarding);
  await waitFor(() => assert.equal(result.current.state?.status, 'ready'));
  const stale = result.current.transitionTask;
  api.read = async () => Response.json(ready(2));
  await act(async () => {
    await result.current.reload();
  });
  await act(async () => {
    await stale('instance-1', 'completed', 1);
    await result.current.transitionTask('instance-1', 'completed', 1);
    await result.current.transitionTask('instance-2', 'completed', 0);
  });
  assert.deepEqual(calls, ['GET /api/onboarding', 'GET /api/onboarding']);
});

void test('two completion actions before the next render issue one PATCH', async () => {
  const { calls } = fixture();
  const { result } = renderHook(useWorkspaceOnboarding);
  await waitFor(() => assert.equal(result.current.state?.status, 'ready'));
  await act(async () => {
    const send = () => result.current.transitionTask('instance-1', 'completed', 1);
    await Promise.all([send(), send()]);
  });
  assert.equal(calls.filter((call) => call.startsWith('PATCH')).length, 1);
});

for (const status of [200, 409]) {
  void test(
    'a late task response (' + status + ') cannot replace a newer roadmap or its error state',
    async () => {
      const { calls, api } = fixture();
      let finish!: (response: Response) => void;
      api.update = () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        });
      const { result } = renderHook(useWorkspaceOnboarding);
      await waitFor(() => assert.equal(result.current.state?.status, 'ready'));
      let sent!: Promise<void>;
      act(() => {
        sent = result.current.transitionTask('instance-1', 'completed', 1);
      });
      api.read = async () => Response.json(ready(2));
      await act(async () => {
        await result.current.reload();
      });
      await act(async () => {
        finish(
          status === 409
            ? Response.json({ error: 'Old conflict' }, { status })
            : Response.json({
                task: { ...ready().userState.tasks[0], status: 'completed', taskRevision: 2 },
                taskRevision: 2,
                stateRevision: 2,
              }),
        );
        await sent;
      });
      assert.deepEqual(result.current.state, ready(2));
      assert.equal(result.current.error, null);
      assert.deepEqual(result.current.pendingTaskIds, []);
      assert.equal(calls.length, 3);
    },
  );
}

void test('upcoming tasks omit a retired instance or completed task in the current list', () => {
  for (const kind of ['replaced', 'completed']) {
    const state = ready();
    if (kind === 'replaced') state.userState.tasks[0]!.taskInstanceId = 'new-instance';
    else state.userState.tasks[0]!.status = 'completed';
    assert.equal(deriveAllTasks(state).length, 1);
    assert.deepEqual(createWorkspaceDashboardModel(state).upcomingTasks.items, []);
  }
});

void test('keyboard roadmap navigation preserves the current router history entry', async () => {
  const user = userEvent.setup({ document: window.document });
  const route = { __NA: true, tree: 'workspace' };
  window.history.replaceState(route, '', '/workspace?view=overview');
  const { progress, roadmap } = createWorkspaceDashboardModel(ready());
  render(
    <>
      <ProgressCard progress={progress} isLoading={false} />
      <RoadmapSection roadmap={roadmap} isLoading={false} />
    </>,
  );
  await user.tab();
  await user.keyboard('{Enter}');
  const heading = screen.getByRole('heading', { name: 'Roadmap 1' });
  assert.ok(document.activeElement === heading);
  assert.equal(heading.dataset.roadmapVersionId, 'v1');
  assert.equal(
    window.location.href,
    'https://workspace.test/workspace?view=overview#onboarding-roadmap',
  );
  assert.deepEqual(window.history.state, route);
});
