import {
  decodeEventStream,
  matchAssistantComponents,
  sendAssistantChat,
} from '../../packages/assistant-sdk/dist/index.js';

// Observe only the opening status on a short-lived branch. Keep the original
// Response intact for the SDK's terminal-frame, identity and history checks.
async function observeStatus(body, signal, progress) {
  for await (const record of decodeEventStream(body, signal)) {
    if (record.event === 'status' && JSON.parse(record.data)?.status === 'processing') {
      progress('processing');
    }
    break;
  }
}

export async function sendStreamTurn({
  session,
  message,
  fetch,
  signal,
  progress,
  onHistoryRedacted,
}) {
  const observer = new globalThis.AbortController();
  let expectedId;
  let recovered = false;
  try {
    const reply = await sendAssistantChat(
      { sessionId: session.id, message, webSearchEnabled: false },
      {
        previousSession: session,
        signal,
        onHistoryRedacted,
        onRecovering() {
          observer.abort();
          recovered = true;
          progress('checking');
        },
        async fetch(path, init) {
          const response = await fetch(path, init);
          // A custom transport may finish after cancellation, before the SDK owns its reader.
          if (signal.aborted) {
            void response.body?.cancel().catch(() => undefined);
            signal.throwIfAborted();
          }
          if (
            init.method === 'POST' &&
            response.ok &&
            response.body &&
            response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ===
              'text/event-stream'
          ) {
            expectedId = response.headers.get('x-assistant-message-id');
            progress('connected');
            // A missing or invalid status must never substitute for a saved answer.
            void observeStatus(response.clone().body, observer.signal, (state) => {
              if (!signal.aborted && !observer.signal.aborted) progress(state);
            }).catch(() => {});
          }
          return response;
        },
      },
    );
    signal.throwIfAborted();
    // This host opts out of the SDK's legacy uncorrelated fallback.
    if (
      !expectedId ||
      reply.message.id !== expectedId ||
      !reply.session ||
      !matchAssistantComponents({ kind: 'chat', message: reply.message }).includes('text')
    ) {
      throw new Error('No verified saved answer.');
    }
    return { reply, recovered };
  } finally {
    observer.abort();
  }
}
