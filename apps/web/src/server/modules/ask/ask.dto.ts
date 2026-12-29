import type { AskResponse } from '@onboarding/shared';
import { z } from 'zod';
import { assistantMessage } from '../assistant/assistantInput';

export const AskBodySchema = z.object({
  question: assistantMessage(),
  userId: z.string().optional(),
  conversationId: z.string().optional(),
  webSearchEnabled: z.boolean().optional(),
});

export type AskBody = z.infer<typeof AskBodySchema>;

export function toAskResponseDto(response: AskResponse): AskResponse {
  return response;
}
