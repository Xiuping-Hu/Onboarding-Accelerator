import { path, replyId, saved, session, sources } from './sample.mjs';

const { ReadableStream, Response, TextEncoder, clearTimeout, setTimeout } = globalThis;
const encoder = new TextEncoder();
const otherId = '8df96b8a-8e53-4711-9566-c5c22cd929af';

// Each run starts with a fresh in-memory session. There is no network fallback.
export function simulate(scenario) {
  const message = saved.chatHistory.at(-1);
  const interrupted = scenario === 'recover' || scenario === 'unrelated';
  const terminal =
    scenario === 'error'
      ? 'event: error\r\ndata: {"code":"CHAT_FAILED"}\r\n\r\n'
      : 'event: message\r\ndata: ' +
        JSON.stringify({ message, session: saved, sources }) +
        '\r\nid: ' +
        (scenario === 'mismatch' ? otherId : replyId) +
        '\r\n\r\n';
  const bytes = encoder.encode(terminal);
  // Split inside the first UTF-8 curly quote. Even the answer text before it is unconfirmed.
  const split = scenario === 'error' ? 15 : bytes.indexOf(0xe2) + 1;
  let reads = 0;
  let started = false;
  return async (url, init) => {
    init.signal.throwIfAborted();
    if (url === path && init.method === 'GET' && interrupted && started) {
      if (++reads <= 2) return Response.json(session);
      return Response.json(
        scenario === 'recover'
          ? saved
          : {
              ...saved,
              chatHistory: [saved.chatHistory[0], { ...message, id: otherId }],
            },
      );
    }
    if (url !== path + '/chat' || init.method !== 'POST' || started)
      throw new Error('Unexpected demo request');
    started = true;
    let timer;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('event: status\r\ndata: {"status":"processing"}\r\n'));
        const chunks = [
          encoder.encode('\r\n: keepalive\r\n\r\n'),
          bytes.slice(0, split),
          interrupted ? null : bytes.slice(split),
        ];
        function advance() {
          const chunk = chunks.shift();
          if (chunk) controller.enqueue(chunk);
          if (chunks.length) timer = setTimeout(advance, 700);
          else controller.close();
        }
        timer = setTimeout(advance, 400);
      },
      cancel() {
        clearTimeout(timer);
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'x-assistant-message-id': replyId,
      },
    });
  };
}
