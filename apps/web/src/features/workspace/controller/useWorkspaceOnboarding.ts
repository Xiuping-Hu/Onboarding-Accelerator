'use client';

import type { OnboardingTaskStatus, WorkspaceOnboardingState } from '@onboarding/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  acknowledgeRoadmapNotice,
  getOnboardingState,
  transitionOnboardingTask,
  WorkspaceApiError,
} from '../api';
import { deriveAllTasks } from '../workspaceDashboardModel';
import { formatWorkspaceError } from './useWorkspaceSessions';

export function useWorkspaceOnboarding() {
  const [state, setState] = useState<WorkspaceOnboardingState | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [pendingTaskIds, setPendingTaskIds] = useState<string[]>([]);
  const [pendingNoticeId, setPendingNoticeId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noticeError, setNoticeError] = useState<string | null>(null);
  const requestSequence = useRef(0);
  const latest = useRef<WorkspaceOnboardingState | null>(null);
  const saving = useRef(new Set<string>());

  const reload = useCallback(async (): Promise<WorkspaceOnboardingState | null> => {
    const sequence = ++requestSequence.current;
    setIsLoading(true);
    setError(null);
    try {
      const next = await getOnboardingState();
      if (requestSequence.current !== sequence) return null;
      latest.current = next;
      setState(next);
      return next;
    } catch (cause) {
      if (requestSequence.current === sequence) {
        if (cause instanceof WorkspaceApiError && (cause.status === 401 || cause.status === 403)) {
          latest.current = null;
          setState(null);
        }
        setError(formatWorkspaceError(cause, 'Could not load onboarding progress.'));
      }
      return null;
    } finally {
      if (requestSequence.current === sequence) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();

    const reloadOnFocus = () => void reload();
    const reloadWhenVisible = () => {
      if (document.visibilityState === 'visible') void reload();
    };

    window.addEventListener('focus', reloadOnFocus);
    document.addEventListener('visibilitychange', reloadWhenVisible);
    return () => {
      requestSequence.current++;
      latest.current = null;
      window.removeEventListener('focus', reloadOnFocus);
      document.removeEventListener('visibilitychange', reloadWhenVisible);
    };
  }, [reload]);

  async function transitionTask(
    taskId: string,
    status: OnboardingTaskStatus,
    expectedTaskRevision: number,
  ) {
    if (state?.status !== 'ready' || saving.current.has(taskId)) return;
    // Chat tabs share a roadmap. A rollout or a newer personal revision can supersede a row.
    const isCurrent = () => {
      const current = latest.current;
      return (
        current?.status === 'ready' &&
        current.roadmap.versionId === state.roadmap.versionId &&
        current.userState.appliedVersionId === current.roadmap.versionId &&
        current.userState.stateRevision === state.userState.stateRevision &&
        deriveAllTasks(current).some(
          (task) =>
            task.taskInstanceId === taskId &&
            task.taskRevision === expectedTaskRevision &&
            task.status !== 'completed' &&
            task.status !== 'waived',
        )
      );
    };
    if (!isCurrent()) return;
    saving.current.add(taskId);
    setPendingTaskIds((current) => [...current, taskId]);
    setError(null);
    try {
      await transitionOnboardingTask(taskId, {
        status,
        expectedTaskRevision,
        expectedStateRevision: state.userState.stateRevision,
        clientRequestId: crypto.randomUUID(),
      });
      if (isCurrent()) await reload();
    } catch (cause) {
      if (!isCurrent()) return;
      const message = formatWorkspaceError(cause, 'Could not update the onboarding task.');
      const refreshed = await reload();
      if (refreshed && isCurrent()) setError(message);
    } finally {
      saving.current.delete(taskId);
      setPendingTaskIds((current) => current.filter((id) => id !== taskId));
    }
  }

  const acknowledgeNotice = useCallback(
    async (noticeId: string): Promise<boolean> => {
      if (pendingNoticeId) return false;
      setPendingNoticeId(noticeId);
      setNoticeError(null);
      try {
        await acknowledgeRoadmapNotice(noticeId);
        setState((current) => {
          if (current?.status !== 'ready' || current.newestUnreadNotice?.id !== noticeId) {
            return current;
          }
          return { ...current, newestUnreadNotice: null, unreadNoticeCount: 0 };
        });
        await reload();
        return true;
      } catch (cause) {
        setNoticeError(formatWorkspaceError(cause, 'Could not dismiss the roadmap update.'));
        return false;
      } finally {
        setPendingNoticeId(null);
      }
    },
    [pendingNoticeId, reload],
  );

  return {
    acknowledgeNotice,
    clearNoticeError: () => setNoticeError(null),
    error,
    isLoading,
    noticeError,
    pendingNoticeId,
    pendingTaskIds,
    reload,
    reportNoticeError: setNoticeError,
    state,
    transitionTask,
  };
}
