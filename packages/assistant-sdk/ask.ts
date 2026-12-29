import type { AskRequest, AskResponse, SourceProvenance } from '@onboarding/shared';

export type AssistantQuestion = Omit<AskRequest, 'userId'>;

export interface AssistantRequestOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

export class AskError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'AskError';
  }
}

/** Ask once using the host application's existing authenticated session. */
export async function askAssistant(
  { question, conversationId, webSearchEnabled }: AssistantQuestion,
  { fetch = globalThis.fetch, signal }: AssistantRequestOptions = {},
): Promise<AskResponse> {
  signal?.throwIfAborted();
  if (
    !hasText(question) ||
    (conversationId !== undefined && !hasText(conversationId)) ||
    (webSearchEnabled !== undefined && typeof webSearchEnabled !== 'boolean')
  ) {
    throw new TypeError('Invalid assistant question or options.');
  }

  let response: Response;
  try {
    response = await fetch('/api/ask', {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, conversationId, webSearchEnabled }),
      signal,
    });
  } catch {
    signal?.throwIfAborted();
    throw new AskError('The assistant request could not be completed.');
  }
  signal?.throwIfAborted();
  if (!response.ok) throw new AskError('The assistant request failed.', response.status);

  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (type === 'application/json') {
    const value: unknown = await response.json().catch(() => undefined);
    signal?.throwIfAborted();
    if (isAnswer(value)) return value;
  }
  throw new AskError('The assistant returned an invalid answer.');
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isAnswer(value: unknown): value is AskResponse {
  const result = value as Partial<AskResponse> | null;
  if (!hasText(result?.answer) || !Array.isArray(result.sources)) return false;
  const { sources, citationSegments = [], usage } = result;
  if (
    usage !== undefined &&
    (!hasText(usage?.model) ||
      ![usage.inputTokens, usage.outputTokens, usage.totalTokens].every(
        (count) => Number.isSafeInteger(count) && count >= 0,
      ))
  )
    return false;
  if (!Array.isArray(citationSegments)) return false;
  if (citationSegments.length === 0) return sources.length === 0;

  const ids = new Set<string>();
  for (const source of sources) {
    if (!isSource(source) || ids.has(source.id)) return false;
    ids.add(source.id);
  }
  const cited = new Set<string>();
  for (const segment of citationSegments) {
    if (!hasText(segment?.markdown) || !Array.isArray(segment.sourceIds)) return false;
    if (new Set(segment.sourceIds).size !== segment.sourceIds.length) return false;
    for (const id of segment.sourceIds) {
      if (!ids.has(id)) return false;
      cited.add(id);
    }
  }
  return (
    cited.size === ids.size &&
    citationSegments.map(({ markdown }) => markdown).join('\n\n') === result.answer
  );
}

export function isSource(source: SourceProvenance): boolean {
  if (!hasText(source?.id) || !hasText(source.title) || typeof source.excerpt !== 'string')
    return false;
  const { href, metadata, sourceType, kind } = source;
  if (sourceType !== undefined && sourceType !== 'knowledge_base' && sourceType !== 'web')
    return false;
  if (kind !== undefined && kind !== 'knowledge-base' && kind !== 'web') return false;
  if (source.uri !== undefined && typeof source.uri !== 'string') return false;
  if (
    metadata !== undefined &&
    (!metadata ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata) ||
      !Object.values(metadata).every((field) =>
        ['string', 'number', 'boolean'].includes(typeof field),
      ))
  )
    return false;
  if (![source.score, source.confidence].every((n) => n === undefined || Number.isFinite(n)))
    return false;
  if (href === undefined) return true;
  if (!hasText(href)) return false;
  if (href.startsWith('/')) {
    return (
      /^\/api\/sources\/[^/?#\\\s]+(?:\?[^#\\\s]*)?$/u.test(href) &&
      new URL(href, 'https://local.invalid').pathname === href.split('?')[0]
    );
  }
  if (
    (sourceType ?? kind) !== 'web' ||
    metadata?.rootSourceId ||
    metadata?.sourceVersionId ||
    metadata?.sectionKey ||
    metadata?.accessScope
  )
    return false;
  try {
    const url = new URL(href);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
    );
  } catch {
    return false;
  }
}
