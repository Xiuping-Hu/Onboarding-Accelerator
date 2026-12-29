import { useAui, useAuiState } from '@assistant-ui/react';
import { usePathname } from 'next/navigation';
import { type RefObject, useLayoutEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { WorkspaceController } from '@/features/workspace/controller/workspaceController.types';
import { takeWorkspaceDraft } from '@/features/workspace/importedDraft';

export interface PendingDraft {
  text: string;
  discard: () => void;
}

export function useImportedDraft({
  activeSessionId,
  sessions,
  setMinimized,
}: Pick<
  WorkspaceController['assistant'],
  'activeSessionId' | 'sessions' | 'setMinimized'
>): PendingDraft | null {
  const [drafts, setDrafts] = useState(() => new Map<string | null, string>());
  const pathname = usePathname();

  useLayoutEffect(() => {
    // Strip a fragment immediately on page load, then bind it to the first loaded chat.
    if (!activeSessionId || !drafts.size) return;
    const live = new Set(sessions.map(({ id }) => id));
    const next = new Map(drafts);
    const initial = next.get(null);
    if (initial) next.set(activeSessionId, initial);
    for (const id of next.keys()) {
      if (id === null || !live.has(id)) next.delete(id);
    }
    if (initial || next.size !== drafts.size) setDrafts(next);
  }, [activeSessionId, sessions, drafts]);

  useLayoutEffect(() => {
    function receive() {
      const text = takeWorkspaceDraft();
      if (!text) return;
      setDrafts((current) =>
        current.has(activeSessionId) ? current : new Map(current).set(activeSessionId, text),
      );
      setMinimized(false);
    }
    receive();
    window.addEventListener('hashchange', receive);
    return () => window.removeEventListener('hashchange', receive);
  }, [activeSessionId, pathname, setMinimized]);
  const text = drafts.get(activeSessionId);
  if (!text) return null;
  return {
    text,
    discard: () =>
      setDrafts((current) => {
        const next = new Map(current);
        next.delete(activeSessionId);
        return next;
      }),
  };
}

export function ImportedDraft({
  draft,
  inputRef,
}: {
  draft: PendingDraft;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const aui = useAui();
  const occupied = useAuiState((state) => state.composer.text.length > 0);

  function accept() {
    const input = inputRef.current;
    const composer = aui.composer();
    // An in-progress IME edit may exist in the textarea before it reaches the runtime.
    if (!input || input.value || composer.getState().text) return;
    composer.setText(draft.text);
    draft.discard();
    input.focus({ preventScroll: true });
  }

  return (
    <section
      aria-label="Imported draft"
      className="grid min-w-0 gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/60 p-2 text-xs"
    >
      <strong className="text-indigo-900">Review imported draft</strong>
      <p
        className="m-0 max-h-16 overflow-y-auto whitespace-pre-wrap text-slate-800 [overflow-wrap:anywhere]"
        dir="auto"
        tabIndex={0}
      >
        {draft.text}
      </p>
      {occupied ? (
        <span className="text-workspace-muted">Clear your message first to use this draft.</span>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button disabled={occupied} onClick={accept} size="sm" type="button">
          Use draft
        </Button>
        <Button onClick={draft.discard} size="sm" type="button" variant="ghost">
          Discard draft
        </Button>
      </div>
    </section>
  );
}
