import type { ChatResponse } from '@onboarding/shared';
import { z } from 'zod';
import { assistantMessage } from '../assistant/assistantInput';

export { SessionIdParamsSchema as ChatParamsSchema } from '../sessions/session.dto';

export const ChatBodySchema = z.object({
  message: assistantMessage(),
  webSearchEnabled: z.boolean().optional(),
  referencedNodeId: z.string().optional(),
});

export function toChatResponseDto(response: ChatResponse): ChatResponse {
  return response;
}
