import type { OnboardingTaskStatus } from '@onboarding/shared';
import type { Ref } from 'react';
import { Badge } from '@/components/ui/badge';
import type { WorkspaceTask } from '@/features/workspace/workspaceDashboardModel';
import { cn } from '@/lib/utils';

export function OnboardingTaskRow({
  compact = false,
  inputRef,
  onTransitionTask,
  pending,
  task,
}: {
  compact?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  onTransitionTask: (
    taskId: string,
    status: OnboardingTaskStatus,
    expectedTaskRevision: number,
  ) => Promise<void>;
  pending: boolean;
  task: WorkspaceTask;
}) {
  const inputId = `onboarding-task-${task.taskInstanceId}`;
  const completed = task.status === 'completed' || task.status === 'waived';
  const recommended = task.recommended && !pending;
  return (
    <li
      className={cn(
        'flex min-w-0 items-start gap-3 rounded-lg border border-workspace-border bg-workspace-card',
        recommended && 'border-workspace-assistant',
        compact ? 'p-3' : 'p-4',
      )}
    >
      {completed ? (
        <Badge className="mt-0.5 border-transparent bg-workspace-success-soft text-workspace-success">
          {task.status === 'waived' ? 'Waived' : 'Completed'}
        </Badge>
      ) : (
        <input
          aria-describedby={`${inputId}-meta`}
          ref={inputRef}
          checked={pending}
          className="mt-1 size-4 shrink-0 accent-workspace-assistant"
          disabled={pending || Boolean(task.lockedReason)}
          id={inputId}
          onChange={(event) => {
            if (!pending && !task.lockedReason && event.currentTarget.checked) {
              void onTransitionTask(task.taskInstanceId, 'completed', task.taskRevision);
            }
          }}
          type="checkbox"
        />
      )}
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <label
          className="block font-semibold text-workspace-heading"
          htmlFor={completed ? undefined : inputId}
        >
          {task.title}
        </label>
        {task.description && !compact ? (
          <p className="mt-1 mb-0 text-sm leading-relaxed text-workspace-muted">
            {task.description}
          </p>
        ) : null}
        <div
          className="mt-1 grid grid-cols-1 gap-1 text-xs text-workspace-muted"
          id={`${inputId}-meta`}
        >
          {recommended ? (
            <span>
              <strong className="text-workspace-assistant">Next up</strong> · First available task
              in roadmap order
            </span>
          ) : null}
          {task.lockedReason ? <span>{task.lockedReason}</span> : null}
          <span>
            {pending
              ? 'Saving…'
              : task.status === 'blocked'
                ? 'Blocked'
                : task.overdue
                  ? 'Overdue'
                  : formatDueDate(task.dueAt)}
          </span>
        </div>
      </div>
    </li>
  );
}

function formatDueDate(dueAt: string | undefined): string {
  if (!dueAt) return 'No due date';
  return `Due ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(dueAt))}`;
}
