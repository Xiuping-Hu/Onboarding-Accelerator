import type { CitationSegment } from '@onboarding/shared';
import { detectAssistantOutputViolation } from '../../core/policies/assistantOutputPolicy';
import type { AnswerProvider, AnswerRequest, AnswerResult } from '../../core/ports/answerProvider';

const MAX_EXCERPTS = 3;
const MAX_EXCERPT_CHARS = 300;

/** Show passages in retrieval order. The normal delivery path still revalidates every citation. */
export class ExcerptAnswerProvider implements AnswerProvider {
  readonly usesConversationHistory = false;

  async answer({ sources }: AnswerRequest): Promise<AnswerResult> {
    const citationSegments: CitationSegment[] = [];
    for (const source of sources) {
      const excerpt = source.excerpt.replace(/\s+/gu, ' ').trim();
      if (!source.id.trim() || !excerpt) continue;
      const text =
        excerpt.length > MAX_EXCERPT_CHARS
          ? excerpt
              .slice(0, MAX_EXCERPT_CHARS)
              .replace(/[\uD800-\uDBFF]$/u, '')
              .trimEnd() + '…'
          : excerpt;
      if (detectAssistantOutputViolation(text)) continue;
      // A retrieved document must not inject Markdown images, links or citation markers.
      const plain = text.replace(/[\\`*_[\]<>~|&]/gu, '\\$&');
      citationSegments.push({ markdown: '**Excerpt** “' + plain + '”', sourceIds: [source.id] });
      if (citationSegments.length === MAX_EXCERPTS) break;
    }
    if (!citationSegments.length) return { kind: 'unsupported', subject: 'information' };
    return {
      kind: 'answered',
      content: citationSegments.map((segment) => segment.markdown).join('\n\n'),
      citationSegments,
    };
  }
}
