import type { RoadmapUpdateNotice } from '@onboarding/shared';
import { Button } from '@/components/ui/button';
import { WorkspaceNotice } from './WorkspaceNotice';

export function RoadmapUpdateNoticeBanner({
  error,
  notice,
  onDismiss,
  onView,
  pending,
}: {
  error: string | null;
  notice: RoadmapUpdateNotice;
  onDismiss: () => void;
  onView: () => void;
  pending: boolean;
}) {
  const retained = formatCount(notice.retainedItemCount, 'task state');
  const added = formatCount(notice.addedItemCount, 'task');
  return (
    <WorkspaceNotice
      kind="update"
      message={`Your roadmap now reflects the latest knowledge base. We kept ${retained} and added ${added}.`}
    >
      {error ? (
        <p className="m-0 text-sm font-semibold text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button disabled={pending} onClick={onView} size="sm" type="button">
          View latest roadmap
        </Button>
        <Button disabled={pending} onClick={onDismiss} size="sm" type="button" variant="outline">
          Dismiss
        </Button>
      </div>
    </WorkspaceNotice>
  );
}

function formatCount(count: number, label: string) {
  return `${count} ${label}${count === 1 ? '' : 's'}`;
}
