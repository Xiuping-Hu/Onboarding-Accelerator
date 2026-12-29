import type { KnowledgeSource, SourceReference } from '@onboarding/shared';

type DisplaySource = KnowledgeSource | SourceReference;

export interface DisplaySourceLink {
  id: string;
  title: string;
  excerpt: string;
  href: string;
  label: string;
}

export type DisplaySourceState =
  | { status: 'empty'; links: [] }
  | { status: 'error'; links: [] }
  | { status: 'ready'; links: DisplaySourceLink[] };

export function getDisplaySourceState(sources: DisplaySource[]): DisplaySourceState {
  if (sources.length === 0) {
    return { status: 'empty', links: [] };
  }

  const links = new Map<string, DisplaySourceLink>();

  for (const source of sources) {
    const href = getResolvedSourceHref(source);
    if (!href) {
      return { status: 'error', links: [] };
    }

    // Legacy document links still collapse, while versioned section links stay distinct.
    if (links.has(href)) {
      continue;
    }

    links.set(href, {
      id: source.id,
      title: source.title,
      excerpt: source.excerpt ?? '',
      href,
      label: getSourceLabel(source, href),
    });
  }

  return { status: 'ready', links: [...links.values()] };
}

export function isSafeMarkdownHref(href: string | undefined): href is string {
  if (!href) return false;

  try {
    const url = new URL(href);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

export function isSafeResolvedSourceHref(href: string | undefined): href is string {
  if (!href) return false;
  if (href.startsWith('/')) {
    if (!/^\/api\/(?:sources|onboarding\/evidence)\/[^/?#\\\s]+(?:\?[^#\\\s]*)?$/.test(href))
      return false;
    return new URL(href, 'https://local.invalid').pathname === href.split('?')[0];
  }
  return isSafeMarkdownHref(href);
}

function getResolvedSourceHref(source: DisplaySource): string | undefined {
  const href = source.href;
  if (href?.startsWith('/')) {
    return isSafeResolvedSourceHref(href) && matchesPreview(source, href) ? href : undefined;
  }
  const metadata = source.metadata;
  if (
    source.sourceType === 'knowledge_base' ||
    ('kind' in source && source.kind === 'knowledge-base') ||
    metadata?.rootSourceId ||
    metadata?.sourceVersionId ||
    metadata?.sectionKey ||
    metadata?.accessScope ||
    metadata?.retrievalTool === 'vector_knowledge'
  ) {
    return undefined;
  }
  if (href !== undefined) return isSafeResolvedSourceHref(href) ? href : undefined;
  if (isWebSource(source) && 'uri' in source && isSafeMarkdownHref(source.uri)) return source.uri;
  return undefined;
}

function matchesPreview(source: DisplaySource, href: string): boolean {
  const { pathname, searchParams } = new URL(href, 'https://local.invalid');
  let target: string;
  try {
    target = decodeURIComponent(pathname.slice(pathname.lastIndexOf('/') + 1));
  } catch {
    return false;
  }
  if (!target.trim()) return false;
  // A static roadmap evidence ID already identifies its own saved locator.
  if (pathname.startsWith('/api/onboarding/evidence/')) {
    return target === source.id && !searchParams.size;
  }

  const { rootSourceId, sourceId, sourceVersionId, sectionKey } = source.metadata ?? {};
  const root = rootSourceId ?? sourceId;
  // A rehydrated root citation may link to a physical chunk. Old document-only
  // references can target their root only when no precise locator was supplied.
  const oldDocument = target === root && !sourceVersionId && !sectionKey;
  if (target !== source.id && source.id !== root && !oldDocument) return false;
  return (
    matchesLocator(searchParams, 'version', sourceVersionId) &&
    matchesLocator(searchParams, 'section', sectionKey)
  );
}

function matchesLocator(params: URLSearchParams, name: string, expected: unknown): boolean {
  const values = params.getAll(name);
  if (!values.length) return expected === undefined;
  return (
    values.length === 1 &&
    Boolean(values[0]?.trim()) &&
    (expected === undefined || values[0] === expected)
  );
}

function isWebSource(source: DisplaySource): boolean {
  return source.sourceType === 'web' || ('kind' in source && source.kind === 'web');
}

function getSourceLabel(source: DisplaySource, href: string): string {
  if (isWebSource(source)) {
    if (href.startsWith('/')) return 'Web';
    try {
      return new URL(href, 'http://local.invalid').hostname || 'Web';
    } catch {
      return 'Web';
    }
  }

  const section = source.metadata?.section;
  return typeof section === 'string' && section.trim() && section !== source.title
    ? `Company knowledge · ${section}`
    : 'Company knowledge';
}
