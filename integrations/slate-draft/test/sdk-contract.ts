import type { ChatRequest } from '../../../packages/assistant-sdk/index';
import type { DraftEditorProps, toPlainText } from '@onboarding/slate-draft';

// Type-check against the repository source, including when the SDK has not been built.
type RequireMessage<T extends ChatRequest['message']> = T;
export type Confirmed = RequireMessage<Parameters<DraftEditorProps['onConfirm']>[0]>;
export type Converted = RequireMessage<NonNullable<ReturnType<typeof toPlainText>>>;
