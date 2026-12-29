import React from 'react';
import { Badge } from '@/components/ui/badge';
import type { WorkspaceRoadmapStage } from '@/features/workspace/workspaceDashboardModel';
import { cn } from '@/lib/utils';
import { dashboardCardClass } from './DashboardState';

// Leave native painting to the browser in forced colors, including the filled segment.
const progressClass = cn(
  'block h-2 w-full min-w-0',
  'not-forced-colors:appearance-none not-forced-colors:overflow-hidden not-forced-colors:rounded-full not-forced-colors:border-0 not-forced-colors:bg-workspace-assistant-soft',
  'not-forced-colors:[&::-webkit-progress-bar]:rounded-full not-forced-colors:[&::-webkit-progress-bar]:bg-workspace-assistant-soft',
  'not-forced-colors:[&::-webkit-progress-value]:rounded-full not-forced-colors:[&::-webkit-progress-value]:bg-workspace-assistant',
  'not-forced-colors:[&::-moz-progress-bar]:rounded-full not-forced-colors:[&::-moz-progress-bar]:bg-workspace-assistant',
);

const stageStyles: Record<
  WorkspaceRoadmapStage['status'],
  { marker: string; badge: string; card: string }
> = {
  completed: {
    marker: 'border-workspace-success bg-workspace-success text-white',
    badge: 'border-transparent bg-workspace-success-soft text-workspace-success',
    card: 'border-l-4 border-l-workspace-success',
  },
  'in-progress': {
    marker: 'border-workspace-gold bg-workspace-gold text-slate-950',
    badge: 'border-transparent bg-workspace-gold-soft text-amber-800',
    card: 'border-l-4 border-l-workspace-gold',
  },
  upcoming: {
    marker: 'border-slate-300 bg-white text-slate-600',
    badge: 'border-slate-200 bg-slate-50 text-slate-600',
    card: '',
  },
  overdue: {
    marker: 'border-red-600 bg-red-600 text-white',
    badge: 'border-red-200 bg-red-50 text-red-700',
    card: 'border-l-4 border-l-red-600',
  },
  'status-unavailable': {
    marker: 'border-slate-300 bg-white text-slate-600',
    badge: 'border-slate-200 bg-slate-50 text-slate-600',
    card: '',
  },
};

export function RoadmapStageCard({ stage }: { stage: WorkspaceRoadmapStage }) {
  const statusLabel =
    stage.status === 'completed'
      ? 'Completed'
      : stage.status === 'in-progress'
        ? 'In progress'
        : stage.status === 'upcoming'
          ? 'Upcoming'
          : stage.status === 'overdue'
            ? 'Overdue'
            : 'Status unavailable';
  const styles = stageStyles[stage.status];
  const progressText = [
    stage.requiredOnly ? 'Required tasks' : 'Tasks',
    `${stage.completedTaskCount} of ${stage.totalTaskCount} satisfied`,
    ...(stage.waivedTaskCount ? [`${stage.waivedTaskCount} waived`] : []),
  ].join(' · ');

  return (
    <li
      aria-current={stage.status === 'in-progress' ? 'step' : undefined}
      className="relative grid grid-cols-[36px_minmax(0,1fr)] gap-3 before:absolute before:top-9 before:bottom-[-12px] before:left-[17px] before:w-px before:bg-workspace-border last:before:hidden max-md:grid-cols-[30px_minmax(0,1fr)] max-md:gap-2 max-md:before:left-3.5"
    >
      <span
        aria-hidden="true"
        className={cn(
          'z-10 grid size-9 place-items-center rounded-full border-2 text-sm font-bold max-md:size-7',
          styles.marker,
        )}
      >
        {stage.position}
      </span>
      <article className={cn(dashboardCardClass, 'p-4 [overflow-wrap:anywhere]', styles.card)}>
        <div className="flex items-start justify-between gap-3 max-md:flex-col max-md:gap-2">
          <h3 className="m-0 min-w-0 text-sm font-bold text-workspace-heading">{stage.title}</h3>
          <Badge className={cn(styles.badge, 'max-w-full whitespace-normal')} variant="outline">
            {statusLabel}
          </Badge>
        </div>
        <p className="mt-2 mb-3 text-sm leading-relaxed text-workspace-muted">
          {stage.description}
        </p>
        {stage.status !== 'status-unavailable' ? (
          <div className="mb-3 grid grid-cols-1 gap-1 text-xs text-workspace-muted">
            <span>{progressText}</span>
            <progress
              aria-label={`${stage.title} stage progress`}
              aria-valuetext={progressText}
              className={progressClass}
              max={stage.totalTaskCount}
              value={stage.completedTaskCount}
            />
          </div>
        ) : null}
        {stage.dueAt ? (
          <p className="mt-0 mb-3 text-xs font-semibold text-workspace-muted">
            Due{' '}
            {new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(
              new Date(stage.dueAt),
            )}
          </p>
        ) : null}
      </article>
    </li>
  );
}
