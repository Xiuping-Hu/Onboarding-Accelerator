import { AssistantRuntimeProvider, useExternalStoreRuntime } from '@assistant-ui/react';
import type { AppendMessage, ExternalStoreThreadListAdapter } from '@assistant-ui/react';
import type { ChatMessage, OnboardingSession } from '@onboarding/shared';
import { type ReactNode, useEffect, useRef } from 'react';
import {
  getAppendMessageText,
  toAssistantMessage,
} from '@/features/workspace/assistantMessageMapping';
import { toPlanThreads } from '@/features/workspace/workspaceThreadModel';

export function WorkspaceAssistantRuntimeProvider({
  activeSessionId,
  children,
  isLoading,
  isRunning,
  messages,
  onCreatePlan,
  onDeletePlan,
  onSelectPlan,
  onSendMessage,
  sessions,
}: {
  activeSessionId: string | null;
  children: ReactNode;
  isLoading: boolean;
  isRunning: boolean;
  messages: ChatMessage[];
  onCreatePlan: () => Promise<void>;
  onDeletePlan: (sessionId: string) => Promise<void>;
  onSelectPlan: (sessionId: string) => Promise<void>;
  onSendMessage: (message: string) => Promise<void>;
  sessions: OnboardingSession[];
}) {
  const threadList: ExternalStoreThreadListAdapter = {
    threadId: activeSessionId ?? undefined,
    isLoading,
    threads: toPlanThreads(sessions),
    onSwitchToNewThread: onCreatePlan,
    onSwitchToThread: onSelectPlan,
    onDelete: onDeletePlan,
  };

  const runtime = useExternalStoreRuntime({
    messages,
    isRunning,
    isDisabled: !activeSessionId,
    isSendDisabled: isRunning,
    convertMessage: toAssistantMessage,
    adapters: { threadList },
    onNew: async (message: AppendMessage) => {
      const text = getAppendMessageText(message);
      if (text.length > 0) {
        await onSendMessage(text);
      }
    },
  });

  // The external-store runtime creates a new composer whenever the thread changes.
  // Keep only unsent text in memory, and forget it when its chat is deleted.
  const drafts = useRef(new Map<string, string>());
  useEffect(() => {
    if (!activeSessionId || runtime.threads.getState().mainThreadId !== activeSessionId) return;
    const bySession = drafts.current;
    const draft = bySession.get(activeSessionId);
    if (draft && !runtime.thread.composer.getState().text) runtime.thread.composer.setText(draft);
    bySession.delete(activeSessionId);
    return () => {
      if (runtime.threads.getState().mainThreadId !== activeSessionId) return;
      const text = runtime.thread.composer.getState().text;
      if (text) bySession.set(activeSessionId, text);
    };
  }, [activeSessionId, runtime]);

  useEffect(() => {
    const live = new Set(sessions.map(({ id }) => id));
    for (const id of drafts.current.keys()) {
      if (!live.has(id)) drafts.current.delete(id);
    }
  }, [sessions]);

  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}
