import type { ChatMessage } from '@onboarding/shared';
import type { ThreadMessageLike } from '@assistant-ui/react';
import { matchAssistantComponents } from '../../../../../packages/assistant-sdk';
import {
  ASSISTANT_FAILURE_RESPONSE,
  UNAVAILABLE_HISTORY_RESPONSE,
} from '../../lib/assistantResponsePolicy';

/** Apply the same display policy to the runtime and its custom Markdown preview. */
export function toDisplayMessage(message: ChatMessage): ChatMessage {
  const tags = matchAssistantComponents({ kind: 'chat', message });
  if (message.role === 'assistant' && tags.includes('unavailable')) {
    return {
      id: message.id,
      role: 'assistant',
      createdAt: message.createdAt,
      content:
        message.content === ASSISTANT_FAILURE_RESPONSE
          ? ASSISTANT_FAILURE_RESPONSE
          : UNAVAILABLE_HISTORY_RESPONSE,
      sources: [],
      sourceLinkStatus: 'unavailable',
    };
  }
  const hideReference = message.roadmapReferences && !tags.includes('roadmap-reference');
  const hideFocus = message.focusStepIds?.length && !tags.includes('roadmap-focus');
  if (hideReference || hideFocus) {
    const visible = { ...message };
    if (hideReference) delete visible.roadmapReferences;
    if (hideFocus) delete visible.focusStepIds;
    return visible;
  }
  return message;
}

export function toAssistantMessage(source: ChatMessage): ThreadMessageLike {
  const message = toDisplayMessage(source);
  return {
    id: message.id,
    role: message.role,
    content: [{ type: 'text', text: message.content }],
    createdAt: new Date(message.createdAt),
    metadata: {
      custom: {
        focusStepIds: message.focusStepIds ?? [],
        guideNodeIds: message.guideNodeIds ?? [],
        sources: message.sources ?? [],
        citationSegments: message.citationSegments ?? [],
        usage: message.usage,
      },
    },
  } as ThreadMessageLike;
}

export function getAppendMessageText(message: {
  content?: readonly unknown[];
  role?: string;
}): string {
  return (
    message.content
      ?.map((part) => {
        if (
          typeof part === 'object' &&
          part !== null &&
          'type' in part &&
          part.type === 'text' &&
          'text' in part &&
          typeof part.text === 'string'
        ) {
          return part.text;
        }

        return '';
      })
      .join('')
      .trim() ?? ''
  );
}
