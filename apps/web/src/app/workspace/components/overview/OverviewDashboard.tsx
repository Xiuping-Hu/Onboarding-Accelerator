'use client';

import React, { useMemo } from 'react';
import { createWorkspaceDashboardModel } from '@/features/workspace/workspaceDashboardModel';
import { UnassignedRoadmap } from '../UnassignedRoadmap';
import { useWorkspaceRoute } from '../WorkspaceRouteContext';
import { isInitialDashboardLoad } from './DashboardState';
import { ProgressCard } from './ProgressCard';
import { RoadmapSection } from './RoadmapSection';
import { UpcomingTasksCard } from './UpcomingTasksCard';

export function OverviewDashboard() {
  const route = useWorkspaceRoute();
  const { onboarding, onTransitionTask, pendingTaskIds } = route;
  const isLoading = isInitialDashboardLoad(route);
  const dashboard = useMemo(() => createWorkspaceDashboardModel(onboarding), [onboarding]);

  if (dashboard.roadmap.status === 'empty' && dashboard.roadmap.reason === 'not-assigned') {
    return (
      <UnassignedRoadmap view="overview" hasResources={dashboard.resources.status === 'ready'} />
    );
  }

  return (
    <div className="grid min-w-0 gap-5 pb-2">
      {isLoading ? (
        <span className="sr-only" role="status">
          Loading onboarding progress, roadmap and upcoming tasks.
        </span>
      ) : null}
      <ProgressCard isLoading={isLoading} progress={dashboard.progress} />
      <RoadmapSection isLoading={isLoading} roadmap={dashboard.roadmap} />
      <UpcomingTasksCard
        isLoading={isLoading}
        onTransitionTask={onTransitionTask}
        pendingTaskIds={pendingTaskIds}
        tasks={dashboard.upcomingTasks}
      />
    </div>
  );
}
