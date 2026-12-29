'use client';

import { ListChecksIcon } from 'lucide-react';
import { useMemo, useRef } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import {
  deriveAllTasks,
  deriveWorkspaceResources,
  isResourcesOnly,
} from '@/features/workspace/workspaceDashboardModel';
import { UnassignedRoadmap } from '../../components/UnassignedRoadmap';
import { useWorkspaceRoute } from '../../components/WorkspaceRouteContext';
import { isInitialDashboardLoad } from '../../components/overview/DashboardState';
import { OnboardingTaskRow } from '../../components/tasks/OnboardingTaskRow';

const tasksHeaderClass = 'mb-4 flex flex-wrap items-end justify-between gap-4';

export function TasksDashboard() {
  const route = useWorkspaceRoute();
  const { onboarding, onTransitionTask, pendingTaskIds } = route;
  const tasks = useMemo(() => (onboarding ? deriveAllTasks(onboarding) : []), [onboarding]);
  const nextTask = useRef<HTMLInputElement>(null);
  const nextIndex = tasks.findIndex(
    (task) => task.recommended && !pendingTaskIds.includes(task.taskInstanceId),
  );

  if (isInitialDashboardLoad(route)) {
    return (
      <section aria-label="Loading onboarding tasks" className="@container pb-2" role="status">
        <div aria-hidden="true" className={tasksHeaderClass}>
          <div className="w-80 max-w-full">
            <Skeleton className="h-7 w-2/3" />
            <Skeleton className="mt-1 h-5 w-full @max-xs:h-10" />
          </div>
          <Skeleton className="h-5 w-28" />
        </div>
        {/* Leave space for wrapped task metadata above the mobile assistant. */}
        <div
          aria-hidden="true"
          className="grid auto-rows-[5.75rem] gap-3 @max-xs:auto-rows-[6.5rem]"
        >
          <Skeleton />
          <Skeleton />
          <Skeleton />
        </div>
      </section>
    );
  }

  if (isResourcesOnly(onboarding)) {
    return (
      <UnassignedRoadmap
        view="tasks"
        hasResources={deriveWorkspaceResources(onboarding).status === 'ready'}
      />
    );
  }

  if (!onboarding || onboarding.status === 'empty' || onboarding.roadmap.stages.length === 0) {
    return (
      <section aria-labelledby="tasks-content-heading" className="grid gap-4 pb-2">
        <div className="grid min-h-52 grid-cols-[64px_minmax(0,1fr)] items-center gap-5 rounded-xl border border-workspace-border bg-workspace-card p-7 shadow-[0_5px_18px_rgb(31_38_61_/_5%)] max-md:min-h-0 max-md:grid-cols-1 max-md:p-5">
          <div
            aria-hidden="true"
            className="grid size-14 place-items-center rounded-xl bg-workspace-assistant-soft text-workspace-assistant"
          >
            <ListChecksIcon className="size-7" />
          </div>
          <div>
            <h2 className="m-0 text-lg font-bold text-workspace-heading" id="tasks-content-heading">
              {onboarding ? 'Roadmap is being prepared' : 'Tasks unavailable'}
            </h2>
            <p className="mt-2 mb-0 max-w-2xl text-sm leading-relaxed text-workspace-muted">
              {onboarding
                ? 'Roadmap is being prepared from the latest knowledge base.'
                : 'Onboarding tasks could not be loaded. Try again from the workspace status message.'}
            </p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby="tasks-content-heading" className="pb-2">
      <div className={tasksHeaderClass}>
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <h2 className="m-0 text-lg font-bold text-workspace-heading" id="tasks-content-heading">
            {onboarding.roadmap.title} tasks
          </h2>
          <p className="mt-1 mb-0 text-sm text-workspace-muted">
            Version {onboarding.roadmap.versionNumber} ·{' '}
            {onboarding.userState.progress.completedTaskCount} of{' '}
            {onboarding.userState.progress.totalTaskCount} progress-bearing tasks completed
          </p>
        </div>
        {nextIndex > 0 ? (
          <button
            className="rounded-sm text-sm font-semibold text-workspace-assistant hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => nextTask.current?.focus()}
            type="button"
          >
            Jump to next task
          </button>
        ) : null}
      </div>
      <ul className="grid list-none gap-3 p-0">
        {tasks.map((task, index) => (
          <OnboardingTaskRow
            key={task.taskInstanceId}
            inputRef={index === nextIndex ? nextTask : undefined}
            onTransitionTask={onTransitionTask}
            pending={pendingTaskIds.includes(task.taskInstanceId)}
            task={task}
          />
        ))}
      </ul>
    </section>
  );
}
