'use client';

import type { GuideGraph } from '@onboarding/shared';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getRootGuide } from '../api';
import { formatWorkspaceError } from './useWorkspaceSessions';

export function useWorkspaceGuide({
  activeSessionId,
  guideSessionId,
}: {
  activeSessionId: string | null;
  guideSessionId: string | null;
}) {
  const [graph, setGraph] = useState<GuideGraph | null>(null);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [referencedStepId, setReferencedStepId] = useState<string | null>(null);
  const [knowledgeMapEnabled, setKnowledgeMapEnabled] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  const activeSessionIdRef = useRef(activeSessionId);
  const guideSessionIdRef = useRef(guideSessionId);
  const guideLoadRequestRef = useRef(0);

  // The roadmap stays mounted across chats. A reference belongs to just one turn.
  const clearChatContext = useCallback(() => {
    setSelectedStepId(null);
    setReferencedStepId(null);
  }, []);

  useLayoutEffect(() => {
    activeSessionIdRef.current = activeSessionId;
    clearChatContext();
  }, [activeSessionId, clearChatContext]);

  useEffect(() => {
    guideSessionIdRef.current = guideSessionId;
  }, [guideSessionId]);

  const selectedStep = useMemo(
    () => graph?.steps.find((step) => step.id === selectedStepId) ?? null,
    [graph, selectedStepId],
  );
  const referencedStep = useMemo(
    () => graph?.steps.find((step) => step.id === referencedStepId) ?? null,
    [graph, referencedStepId],
  );
  const referenceCandidate = selectedStep?.id === graph?.rootId ? null : selectedStep;

  const loadGuide = useCallback(async (sessionId: string) => {
    const requestId = ++guideLoadRequestRef.current;
    setIsLoading(true);
    try {
      setApiError(null);
      const response = await getRootGuide({ sessionId, webSearchEnabled: false });
      if (requestId !== guideLoadRequestRef.current || guideSessionIdRef.current !== sessionId) {
        return;
      }
      setKnowledgeMapEnabled(response.knowledgeMapEnabled === true);
      setGraph(response.graph);
      const focusId = response.focusStepId ?? response.graph.rootId;
      setSelectedStepId(response.graph.emptyReason === 'not_created' ? null : focusId);
    } catch (error) {
      if (requestId !== guideLoadRequestRef.current || guideSessionIdRef.current !== sessionId) {
        return;
      }
      setApiError(formatWorkspaceError(error, 'Could not load the onboarding roadmap.'));
    } finally {
      if (requestId === guideLoadRequestRef.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!guideSessionId) return;
    setGraph(null);
    clearChatContext();
    void loadGuide(guideSessionId);
  }, [guideSessionId, loadGuide, clearChatContext]);

  function referenceStep(stepId: string) {
    if (!graph?.steps.some((step) => step.id === stepId)) return;
    setSelectedStepId(stepId);
    setReferencedStepId(stepId);
  }

  function focusFromChat(stepIds: string[] | undefined, responseSessionId: string) {
    if (activeSessionIdRef.current !== responseSessionId) return;
    setSelectedStepId(stepIds?.[0] ?? null);
  }

  return {
    apiError,
    clearChatContext,
    clearReference: () => setReferencedStepId(null),
    focusFromChat,
    graph,
    isGuideEmpty: graph?.emptyReason === 'not_created',
    isLoading,
    knowledgeMapEnabled,
    referenceCandidate,
    referencedStep,
    referenceStep,
    retry: () => {
      if (guideSessionId) void loadGuide(guideSessionId);
      else window.location.reload();
    },
    selectReferenceCandidate: () => {
      if (referenceCandidate) setReferencedStepId(referenceCandidate.id);
    },
  };
}
