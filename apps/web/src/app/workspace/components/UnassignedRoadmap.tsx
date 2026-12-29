import { BookOpenIcon } from 'lucide-react';
import Link from 'next/link';
import React from 'react';
import { cn } from '@/lib/utils';
import { dashboardCardClass } from './overview/DashboardState';

export function UnassignedRoadmap({
  hasResources,
  view,
}: {
  hasResources: boolean;
  view: 'overview' | 'tasks';
}) {
  return (
    <section
      aria-labelledby="unassigned-heading"
      className={cn(dashboardCardClass, 'flex items-start gap-5 p-7 max-md:flex-col max-md:p-5')}
    >
      <div className="grid size-14 shrink-0 place-items-center rounded-xl bg-workspace-assistant-soft text-workspace-assistant">
        <BookOpenIcon aria-hidden="true" className="size-7" />
      </div>
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <h2 className="m-0 text-lg font-bold text-workspace-heading" id="unassigned-heading">
          {view === 'overview' ? 'No roadmap assigned' : 'No tasks assigned'}
        </h2>
        <p className="mt-2 mb-0 max-w-2xl text-sm leading-relaxed text-workspace-muted">
          {view === 'overview'
            ? 'You have no assigned tasks to track. '
            : 'There is no onboarding roadmap assigned to you. '}
          Ask the Onboarding Assistant about your role, team, or tools.
        </p>
        {hasResources ? (
          <Link
            className="mt-3 inline-block rounded-sm text-sm font-semibold text-workspace-assistant hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            href="/workspace/resources"
          >
            Browse resources
          </Link>
        ) : null}
      </div>
    </section>
  );
}
