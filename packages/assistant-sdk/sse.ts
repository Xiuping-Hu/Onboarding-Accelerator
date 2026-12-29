export interface ServerSentEvent {
  event: string;
  data: string;
  id: string;
}

/** Decode complete SSE records. An unterminated record at EOF is never dispatched. */
export function decodeEventStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<ServerSentEvent> {
  return decodeRecords(stream, signal, false);
}

export async function* decodeRecords(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  requireFrameId: boolean,
): AsyncGenerator<ServerSentEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = '';
  let afterCR = false;
  let event = '';
  let id: string | undefined;
  let data: string[] = [];

  function consumeLine(value: string): ServerSentEvent | undefined {
    if (value === '') {
      // A completed chat terminal with missing data must fail validation.
      const terminal = requireFrameId && (event === 'message' || event === 'error');
      const record =
        data.length || terminal
          ? { event: event || 'message', data: data.join('\n'), id: id ?? '' }
          : undefined;
      if (requireFrameId) id = undefined;
      event = '';
      data = [];
      return record;
    }

    const colon = value.indexOf(':');
    const field = colon < 0 ? value : value.slice(0, colon);
    const text = colon < 0 ? '' : value.slice(colon + 1).replace(/^ /u, '');
    if (field === 'data') data.push(text);
    if (field === 'event') event = text;
    if (field === 'id') {
      // Generic SSE inherits the last valid ID. A correlated chat frame must
      // carry exactly one ID of its own, including after a status event.
      if (requireFrameId) id = id === undefined ? text : '';
      else if (!text.includes('\0')) id = text;
    }
  }

  function cancel() {
    void reader.cancel(signal?.reason).catch(() => undefined);
  }
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      const text = decoder.decode(value, { stream: !done });
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        const char = text[i];
        const skipLF = afterCR && char === '\n';
        afterCR = char === '\r';
        if (!afterCR && char !== '\n') continue;
        if (!skipLF) {
          const record = consumeLine(line + text.slice(start, i));
          line = '';
          if (record) {
            yield record;
            signal?.throwIfAborted();
          }
        }
        start = i + 1;
      }
      if (done) return;
      line += text.slice(start);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
