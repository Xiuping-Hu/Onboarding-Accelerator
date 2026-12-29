import { randomUUID } from 'node:crypto';
import type { ChatResponse } from '@onboarding/shared';
import { httpResult } from '../../core/http/httpResult';
import { SessionNotFoundError } from '../../sessionRepository';

const encoder = new TextEncoder();

export function acceptsChatStream(accept: string | null): boolean {
  if (!accept) return false;
  // Ignore separators inside quoted parameter values. Wildcards never opt in.
  const ranges = accept.toLowerCase().replace(/"(?:[^"\\]|\\.)*(?:"|$)/gu, '""');
  return ranges.split(',').some((range) => {
    const [type, ...params] = range.split(';');
    if (type?.trim() !== 'text/event-stream') return false;
    const weight = params.find((param) => /^\s*q\s*=/u.test(param));
    if (!weight) return true;
    const q = Number(weight.split('=')[1]);
    return q > 0 && q <= 1;
  });
}

function frame(event: 'status' | 'message' | 'error', data: object, id?: string) {
  const eventId = id ? 'id: ' + id + '\n' : '';
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n${eventId}\n`);
}

export function chatStream(signal: AbortSignal, chat: (replyId: string) => Promise<ChatResponse>) {
  // A question may also be sent in another tab. Reserve the persisted reply's ID
  // before streaming so a reader that loses the terminal event can recognize it.
  const replyId = randomUUID();
  let active: ReadableStreamDefaultController<Uint8Array> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  function cleanup() {
    active = undefined;
    clearInterval(heartbeat);
    signal.removeEventListener('abort', close);
  }

  function close() {
    if (!active) return;
    active.close();
    cleanup();
  }

  async function send() {
    try {
      // The service owns persistence. A disconnect only stops delivery of this one turn.
      const reply = await chat(replyId);
      if (reply.message.id !== replyId) throw new Error('Unexpected reply identity.');
      active?.enqueue(frame('message', reply, replyId));
    } catch (error) {
      const code = error instanceof SessionNotFoundError ? 'SESSION_NOT_FOUND' : 'CHAT_FAILED';
      active?.enqueue(frame('error', { code }));
    } finally {
      close();
    }
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal.aborted) return controller.close();
      active = controller;
      signal.addEventListener('abort', close, { once: true });
      controller.enqueue(frame('status', { status: 'processing' }));
      heartbeat = setInterval(() => {
        if ((controller.desiredSize ?? 0) > 0)
          controller.enqueue(encoder.encode(': keepalive\n\n'));
      }, 15_000);
      void send();
    },
    cancel: cleanup,
  });
  return httpResult.stream(body, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'private, no-store, no-transform',
    'x-accel-buffering': 'no',
    'x-assistant-message-id': replyId,
    vary: 'Accept',
  });
}
