'use client';

import type { ChatMessage, GuideStep, OnboardingSession } from '@onboarding/shared';
import { useLayoutEffect, useRef } from 'react';
import { ASSISTANT_FAILURE_RESPONSE } from '@/lib/assistantResponsePolicy';
import { isChatSessionUnavailable, sendChat } from '../api';
import type { WorkspaceSessionAction, WorkspaceSessionState } from './workspaceSessionReducer';

interface PendingChat {
  controller: AbortController;
  previousSession: OnboardingSession | undefined;
  reply?: { session: OnboardingSession; focusStepIds?: string[] };
}

export function useWorkspaceChat({
  clearApiError,
  clearReference,
  dispatch,
  focusFromChat,
  referencedStep,
  state,
}: {
  clearApiError: () => void;
  clearReference: () => void;
  dispatch: React.Dispatch<WorkspaceSessionAction>;
  focusFromChat: (stepIds: string[] | undefined, responseSessionId: string) => void;
  referencedStep: GuideStep | null;
  state: WorkspaceSessionState;
}) {
  const pending = useRef(new Map<string, PendingChat>());
  useLayoutEffect(() => {
    const runs = pending.current;
    return () => {
      for (const run of runs.values()) run.controller.abort();
      runs.clear();
    };
  }, []);
  useLayoutEffect(() => {
    for (const [id, run] of pending.current) {
      const current = state.sessions.find((session) => session.id === id);
      if (current === run.previousSession) continue;
      pending.current.delete(id);
      if (run.reply && current === run.reply.session) {
        // Apply focus only after the reducer accepted this exact response.
        focusFromChat(run.reply.focusStepIds, id);
      } else {
        run.controller.abort();
        if (state.runningSessionIds.includes(id)) dispatch({ type: 'run-finished', sessionId: id });
      }
    }
  }, [state.sessions, state.runningSessionIds, dispatch, focusFromChat]);

  async function sendWorkspaceMessage(message: string) {
    const sessionId = state.activeSessionId;
    if (!sessionId || !message.trim() || pending.current.has(sessionId)) return;

    const previousSession = state.sessions.find((session) => session.id === sessionId);
    const run: PendingChat = { controller: new AbortController(), previousSession };
    const { signal } = run.controller;
    pending.current.set(sessionId, run);
    let recovering = false;
    let refreshed: OnboardingSession | undefined;
    const reference = referencedStep;
    const userMessage: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: message.trim(),
      createdAt: new Date().toISOString(),
      ...(reference
        ? {
            guideNodeIds: [reference.id],
            roadmapReferences: [
              { nodeId: reference.id, title: reference.title, summary: reference.summary },
            ],
          }
        : {}),
    };

    dispatch({ type: 'message-appended', sessionId, message: userMessage, previousSession });
    dispatch({ type: 'run-started', sessionId });
    clearReference();

    try {
      clearApiError();
      const response = await sendChat(
        {
          sessionId,
          message: userMessage.content,
          webSearchEnabled: false,
          referencedNodeId: reference?.id,
        },
        {
          signal,
          previousSession,
          onHistoryRedacted(session) {
            refreshed = session;
          },
          onRecovering() {
            recovering = true;
            dispatch({
              type: 'message-appended',
              sessionId,
              previousSession,
              message: {
                id: `recovering-${userMessage.id}`,
                role: 'assistant',
                content: 'Connection interrupted. Checking for a saved reply…',
                createdAt: new Date().toISOString(),
              },
            });
          },
        },
      );
      if (signal.aborted) return;
      if (!response.session || response.session.id !== sessionId)
        throw new Error('Unconfirmed chat.');
      run.reply = { session: response.session, focusStepIds: response.focusStepIds };
      dispatch({ type: 'session-updated', session: response.session, previousSession });
    } catch (error) {
      if (signal.aborted) return;
      const failure: ChatMessage = {
        id: `assistant-error-${Date.now()}`,
        role: 'assistant',
        content: ASSISTANT_FAILURE_RESPONSE,
        createdAt: new Date().toISOString(),
      };
      const denied = isChatSessionUnavailable(error);
      if (denied || recovering || refreshed) {
        // Update the saved history and visible messages together, including revoked replies.
        const snapshot =
          denied && previousSession ? { ...previousSession, chatHistory: [] } : refreshed;
        const history = refreshed?.chatHistory ?? state.messagesBySessionId[sessionId] ?? [];
        const messages = denied ? [failure] : [...history, userMessage, failure];
        if (snapshot) {
          dispatch({ type: 'session-updated', session: snapshot, previousSession, messages });
        } else {
          dispatch({ type: 'messages-replaced', sessionId, previousSession, messages });
        }
      } else {
        dispatch({ type: 'message-appended', sessionId, message: failure, previousSession });
      }
    } finally {
      if (pending.current.get(sessionId) === run) {
        if (!run.reply) pending.current.delete(sessionId);
        dispatch({ type: 'run-finished', sessionId });
      }
    }
  }

  return { sendWorkspaceMessage };
}
