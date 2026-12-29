import {
  AskError,
  ChatHttpError,
  ChatStreamError,
  askAssistant,
  createAssistantComponentLedger,
  sendAssistantChat,
} from '../../packages/assistant-sdk/dist/index.js';

// One panel owns one session and displays only the latest answer. A display update
// replaces the entire previous view, including old sources and transient states.
export function createAnswerPanel({ fetch, display, session }) {
  if (typeof fetch !== 'function' || typeof display !== 'function') {
    throw new TypeError('Supply a transport and a display function.');
  }
  const controller = new globalThis.AbortController();
  const { signal } = controller;
  const ledger = createAssistantComponentLedger();
  let busy = false;

  function close(state) {
    if (signal.aborted) return;
    controller.abort();
    session = undefined;
    ledger.clear();
    display({ state });
  }

  async function submit(kind, text) {
    if (busy || signal.aborted || typeof text !== 'string' || !text.trim()) return;
    if (kind === 'chat' && !session) return;
    busy = true;
    try {
      display({ state: 'loading' });
      let input;
      if (kind === 'ask') {
        const response = await askAssistant(
          { question: text.trim(), webSearchEnabled: false },
          { fetch, signal },
        );
        input = { kind, response };
      } else {
        const reply = await sendAssistantChat(
          { sessionId: session.id, message: text.trim(), webSearchEnabled: false },
          {
            fetch,
            signal,
            previousSession: session,
            onRecovering: () => display({ state: 'checking' }),
            onHistoryRedacted(snapshot) {
              session = snapshot;
              display({ state: 'unavailable' });
            },
          },
        );
        if (signal.aborted) return;
        session = reply.session;
        input = { kind, message: reply.message };
      }
      if (signal.aborted) return;
      const tags = ledger.match(input);
      display(
        tags.includes('unavailable') ? { state: 'unavailable' } : { state: 'ready', input, tags },
      );
      ledger.record(input);
    } catch (error) {
      if (signal.aborted) return;
      const status =
        error instanceof ChatHttpError
          ? error.response.status
          : error instanceof AskError
            ? error.status
            : undefined;
      if (
        [401, 403, 404].includes(status) ||
        (error instanceof ChatStreamError && error.sessionUnavailable)
      ) {
        close('denied');
        return;
      }
      // An interrupted POST may still commit. Remount with a fresh authorized
      // snapshot before allowing another explicit chat submission.
      if (kind === 'chat') session = undefined;
      display({ state: kind === 'chat' ? 'refresh' : 'failed' });
    } finally {
      busy = false;
    }
  }

  return {
    ask: (question) => submit('ask', question),
    send: (message) => submit('chat', message),
    usage: ledger.snapshot,
    close: () => close('closed'),
  };
}
