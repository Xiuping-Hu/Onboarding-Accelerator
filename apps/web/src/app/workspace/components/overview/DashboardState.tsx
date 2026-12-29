import React from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import type { WorkspaceRouteState } from '../WorkspaceRouteContext';

export const dashboardCardClass =
  'min-w-0 rounded-xl border border-workspace-border bg-workspace-card shadow-[0_5px_18px_rgb(31_38_61_/_5%)]';

// The first render precedes the loading effect. Keep existing content during refreshes.
export function isInitialDashboardLoad({
  onboarding,
  onboardingIsLoading,
  apiError,
}: Pick<WorkspaceRouteState, 'onboarding' | 'onboardingIsLoading' | 'apiError'>) {
  return !onboarding && (onboardingIsLoading || !apiError);
}

export const progressGridClass =
  'mt-5 grid grid-cols-[136px_minmax(0,1fr)] items-center gap-7 max-md:grid-cols-1';

// Only placeholders reserve space. Published descriptions and stage counts remain unconstrained.
export function ProgressSkeleton() {
  return (
    <section aria-hidden="true" className={cn(dashboardCardClass, 'p-5')}>
      <Skeleton className="h-6 w-2/5" />
      <div className={progressGridClass}>
        <Skeleton className="size-32 justify-self-center rounded-full" />
        <div className="grid min-h-38 min-w-0 content-center gap-4 md:min-h-32">
          <Skeleton className="h-5 w-3/5" />
          <Skeleton className="h-12 w-full" />
        </div>
      </div>
    </section>
  );
}

export function RoadmapSkeleton() {
  return (
    <section aria-hidden="true" className="min-w-0">
      <Skeleton className="h-6 w-2/5" />
      <Skeleton className="mt-1 h-4 w-1/5" />
      <div className="mt-4 flex items-start gap-3 max-md:gap-2">
        <Skeleton className="size-9 shrink-0 rounded-full max-md:size-7" />
        <div className={cn(dashboardCardClass, 'min-h-48 flex-1 p-4 md:min-h-36')}>
          <Skeleton className="h-5 w-3/5" />
        </div>
      </div>
    </section>
  );
}

export function DashboardEmptyState({
  compact = false,
  description,
  title,
}: {
  compact?: boolean;
  description: string;
  title: string;
}) {
  return (
    <div className={cn('px-5 py-8 text-center', compact && 'px-0 py-5 text-left')}>
      <strong className="text-sm text-workspace-heading">{title}</strong>
      <p className="mt-1 mb-0 text-sm leading-relaxed text-workspace-muted">{description}</p>
    </div>
  );
}
