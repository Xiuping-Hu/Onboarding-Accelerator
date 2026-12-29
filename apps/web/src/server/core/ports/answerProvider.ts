import type {
  AiUsageStats,
  ChatMessage,
  CitationSegment,
  SourceProvenance,
} from '@onboarding/shared';

export interface AnswerRequest {
  prompt: string;
  sources: SourceProvenance[];
  chatHistory?: ChatMessage[];
  guideNodeIds?: string[];
}

export interface AnsweredAnswerResult {
  kind: 'answered';
  content: string;
  citationSegments: CitationSegment[];
  usage?: AiUsageStats;
}

export type UnsupportedAnswerSubject = 'information' | 'service' | 'unknown';

export interface UnsupportedAnswerResult {
  kind: 'unsupported';
  subject: UnsupportedAnswerSubject;
  usage?: AiUsageStats;
}

export type AnswerResult = AnsweredAnswerResult | UnsupportedAnswerResult;

export interface StructuredOutputRequest {
  system: string;
  prompt: string;
  responseSchema?: {
    name: string;
    schema: Record<string, unknown>;
  };
}

export interface StructuredOutputResult {
  content: string;
  usage?: AiUsageStats;
}

export interface AnswerProvider {
  /** Providers that only show retrieved text can skip the cross-session memory query. */
  readonly usesConversationHistory?: boolean;
  answer(input: AnswerRequest): Promise<AnswerResult>;
  generateStructured?(input: StructuredOutputRequest): Promise<StructuredOutputResult | undefined>;
}
