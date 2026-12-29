import type { ChatService } from './chat.service';
import { AppError } from '../../core/errors/appError';
import type { Controller } from '../../core/http/controller';
import { requireControllerUser } from '../../core/http/controller';
import { httpResult } from '../../core/http/httpResult';
import { parseJsonBody, parseParams } from '../../core/http/requestParsers';
import { ChatBodySchema, ChatParamsSchema, toChatResponseDto } from './chat.dto';
import { acceptsChatStream, chatStream } from './chat.stream';

export function createChatController(service: ChatService) {
  const pendingStreams = new Set<string>();

  const send: Controller = async (context) => {
    const user = requireControllerUser(context);
    const { sessionId } = parseParams(context.params, ChatParamsSchema);
    const body = await parseJsonBody(context.request, ChatBodySchema);
    const chat = async (reservedReplyId?: string) =>
      toChatResponseDto(
        await service.chat(
          sessionId,
          {
            ...body,
            sessionId,
            webSearchEnabled: body.webSearchEnabled ?? false,
          },
          user.id,
          context.requestId,
          reservedReplyId,
        ),
      );
    if (!acceptsChatStream(context.request.headers.get('accept'))) {
      return httpResult.json(await chat());
    }

    const key = JSON.stringify([user.id, sessionId]);
    if (pendingStreams.has(key)) {
      throw AppError.conflict('A chat reply is already in progress for this session.');
    }
    return chatStream(context.request.signal, (reservedReplyId) => {
      // A disconnected reader can leave a turn saving. Release only when that work settles.
      pendingStreams.add(key);
      return chat(reservedReplyId).finally(() => pendingStreams.delete(key));
    });
  };
  return { send };
}
