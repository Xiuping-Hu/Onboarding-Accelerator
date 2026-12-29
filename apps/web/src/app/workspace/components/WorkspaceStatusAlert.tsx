import type { RoadmapUpdateNotice } from '@onboarding/shared';
import { Button } from '@/components/ui/button';
import { RoadmapUpdateNoticeBanner } from './RoadmapUpdateNoticeBanner';
import { WorkspaceNotice } from './WorkspaceNotice';

export function WorkspaceStatusAlert({
  apiError,
  isSigningOut,
  logoutError,
  noticeActionPending,
  noticeError,
  onDismissRoadmapNotice,
  onLogout,
  onRetry,
  onViewRoadmapNotice,
  roadmapNotice,
  syncStatus,
}: {
  apiError: string | null;
  isSigningOut: boolean;
  logoutError: string | null;
  noticeActionPending: boolean;
  noticeError: string | null;
  onDismissRoadmapNotice: (noticeId: string) => Promise<boolean>;
  onLogout: () => void;
  onRetry: () => void;
  onViewRoadmapNotice: () => Promise<void>;
  roadmapNotice: RoadmapUpdateNotice | null;
  syncStatus: 'current' | 'pending' | 'failed' | null;
}) {
  if (isSigningOut) {
    return <WorkspaceNotice message="Signing you out…" />;
  }

  const error = logoutError || apiError;
  if (error) {
    return (
      <WorkspaceNotice kind="error" message={error}>
        <Button
          className="shrink-0 border-red-300 bg-workspace-card text-red-900 hover:bg-red-100"
          onClick={logoutError ? onLogout : onRetry}
          size="sm"
          type="button"
          variant="outline"
        >
          Try again
        </Button>
      </WorkspaceNotice>
    );
  }

  if (!roadmapNotice && syncStatus !== 'pending' && syncStatus !== 'failed') return null;

  return (
    <div>
      {syncStatus === 'pending' || syncStatus === 'failed' ? (
        <WorkspaceNotice
          message={
            syncStatus === 'pending'
              ? 'A newer roadmap is syncing. You can continue using your current version.'
              : 'A newer roadmap could not be synced yet. You can continue using your current version.'
          }
        />
      ) : null}
      {roadmapNotice ? (
        <RoadmapUpdateNoticeBanner
          error={noticeError}
          notice={roadmapNotice}
          onDismiss={() => void onDismissRoadmapNotice(roadmapNotice.id)}
          onView={() => void onViewRoadmapNotice()}
          pending={noticeActionPending}
        />
      ) : null}
    </div>
  );
}
