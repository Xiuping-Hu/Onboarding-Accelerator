import { createHash } from 'node:crypto';
import type { IngestionChunk, IngestionDocument } from './types';

export const chunkerVersion = 'structure-v1';

export interface ChunkingOptions {
  targetTokens: number;
  maximumTokens: number;
  overlapTokens: number;
  minimumTokens: number;
}

const defaultOptions: ChunkingOptions = {
  targetTokens: 400,
  maximumTokens: 650,
  overlapTokens: 50,
  minimumTokens: 80,
};

interface StructuralBlock {
  text: string;
  headingPath: string[];
  sectionKey: string;
}

export function chunkDocument(
  document: IngestionDocument,
  options: ChunkingOptions = defaultOptions,
): IngestionChunk[] {
  validateOptions(options);
  const text = normalizeText(document.text);
  if (!text) return [];

  const drafts = groupBlocks(parseStructuralBlocks(text), document.title, options);
  const documentKey =
    document.documentKey ??
    shortHash(`${document.source.id}\n${document.canonicalUri ?? document.source.uri}`);
  const versionKey = document.versionKey ?? document.contentHash ?? document.updatedAt;
  const uri = document.canonicalUri ?? document.source.uri;
  const occurrences = new Map<string, number>();

  return drafts.map((draft, chunkIndex) => {
    const headingPath = draft.headingPath.join(' > ');
    const contentHash = shortHash(draft.text, 64);
    const occurrence = occurrences.get(contentHash) ?? 0;
    occurrences.set(contentHash, occurrence + 1);
    const reservedMetadata = {
      sourceId: document.source.id,
      rootSourceId: document.source.metadata?.rootSourceId ?? document.source.id,
      sourceKind: document.source.kind,
      sourceUri: uri,
      sourceTitle: document.title,
      owner: document.source.owner,
      accessScope: document.source.accessScope,
      refreshCadence: document.source.refreshCadence ?? 'manual',
      version: versionKey,
      updatedAt: document.updatedAt,
      crawledAt: new Date().toISOString(),
      documentKey,
      section: headingPath || document.title,
      sectionKey: draft.sectionKey,
      chunkIndex,
      chunkerVersion,
      contentHash,
      tokenCount: estimateTokenCount(draft.text),
    };

    return {
      id: deterministicChunkId(
        document.source.id,
        versionKey,
        documentKey,
        draft.sectionKey,
        contentHash,
        occurrence,
      ),
      title: document.title,
      text: draft.text,
      uri,
      metadata: {
        ...document.source.metadata,
        ...document.metadata,
        ...reservedMetadata,
      },
    };
  });
}

export function normalizeText(value: string): string {
  return value
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function estimateTokenCount(value: string): number {
  if (!value.trim()) return 0;
  const lexicalUnits = value.match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu)?.length ?? 0;
  return Math.max(1, Math.ceil(value.length / 4), Math.ceil(lexicalUnits * 1.15));
}

function parseStructuralBlocks(text: string): StructuralBlock[] {
  const headings: string[] = [];
  const blocks: StructuralBlock[] = [];
  let headingPath: string[] = [];
  let lines: string[] = [];
  let fence: string | undefined;

  function flush() {
    const body = lines.join('\n').trim();
    lines = [];
    if (!body) return;
    const sequence = blocks.length;
    const anchor = headingPath.length ? headingPath.join(' > ') : `section-${sequence}`;
    blocks.push({ text: body, headingPath, sectionKey: `${slug(anchor)}-${sequence}` });
  }

  for (const line of text.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker;
      else if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
      lines.push(line);
      continue;
    }
    const heading = /^\s*(#{1,6})\s+(.+)$/u.exec(line);
    if (heading) {
      flush();
      const level = heading[1]!.length;
      headings.splice(level - 1);
      headings[level - 1] = heading[2]!.trim();
      // Each heading starts a new section, even when a label is repeated.
      headingPath = headings.filter(Boolean);
    } else if (!line.trim()) {
      flush();
    } else {
      lines.push(line);
    }
  }
  flush();
  return blocks;
}

const listItem = /^(?:[-*+•]|\d+[.)])\s/u;

function groupBlocks(
  blocks: StructuralBlock[],
  title: string,
  options: ChunkingOptions,
): StructuralBlock[] {
  const chunks: StructuralBlock[] = [];
  let current: StructuralBlock | undefined;
  let context = '';
  let bodyLimit = options.maximumTokens;
  let previous = '';

  function flush() {
    if (!current) return;
    for (const part of splitText(current.text, bodyLimit)) {
      const spare = bodyLimit - estimateTokenCount(part) - 1;
      const overlap = tailWithinTokens(previous, Math.min(spare, options.overlapTokens));
      const body = overlap ? `${overlap}\n\n${part}` : part;
      const text = !context || body.startsWith(context) ? body : `${context}\n\n${body}`;
      chunks.push({ ...current, text });
      previous = part;
    }
  }

  for (const block of blocks) {
    if (current?.headingPath !== block.headingPath) {
      flush();
      previous = '';
      context = boundedContext(title, block.headingPath, options.maximumTokens);
      // Reserve a separator and at least one body character before packing.
      bodyLimit = options.maximumTokens - (context ? estimateTokenCount(context) + 1 : 0);
    } else {
      const combined = `${current.text}\n\n${block.text}`;
      const introducesList =
        listItem.test(block.text) && estimateTokenCount(current.text) < options.minimumTokens;
      const target = introducesList ? bodyLimit : Math.min(bodyLimit, options.targetTokens);
      if (combined.length <= target * 4 && estimateTokenCount(combined) <= target) {
        current = {
          text: combined,
          headingPath: block.headingPath,
          sectionKey: `${current.sectionKey}--${block.sectionKey}`,
        };
        continue;
      }
      flush();
    }
    current = block;
  }
  flush();
  return chunks;
}

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

// The estimator bounds both UTF-16 length and lexical units. A fixed character
// multiplier alone cannot bound punctuation-heavy passages or emoji.
function fittedEnd(text: string, start: number, budget: number, boundaries: Intl.Segments): number {
  let low = start;
  let high = Math.min(text.length, start + budget * 4);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokenCount(text.slice(start, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  const end = boundaries.containing(low)?.index ?? text.length;
  if (end > start) return end;
  // A single grapheme may exceed a very small budget. Advance by a whole code point.
  return start + (text.codePointAt(start)! > 0xffff ? 2 : 1);
}

function sentenceBoundary(text: string, position: number): boolean {
  const before = text[position - 1]!;
  return /[。！？]/u.test(before) || (/[.!?]/u.test(before) && /\s/u.test(text[position]!));
}

function* splitText(text: string, budget: number): Generator<string> {
  if (text.length <= budget * 4 && estimateTokenCount(text) <= budget) {
    yield text;
    return;
  }
  const boundaries = graphemes.segment(text);
  let start = 0;
  while (start < text.length) {
    let end = fittedEnd(text, start, budget, boundaries);
    if (end < text.length) {
      // Keep lines (especially list items) intact, then sentences, then words.
      // Cut the original string so a dot inside a URL or decimal cannot drop text.
      const markerLength = listItem.exec(text.slice(start, end))?.[0].length ?? 0;
      let sentence = 0;
      let word = 0;
      for (let i = end; i > start + markerLength; i--) {
        if (text[i] === '\n') {
          end = i;
          break;
        }
        if (!word && /\s/u.test(text[i]!)) word = i;
        if (!sentence && sentenceBoundary(text, i)) sentence = i;
      }
      if (text[end] !== '\n') end = sentence || word || end;
    }
    yield text.slice(start, end).trim();
    start = end;
    while (start < text.length && /\s/u.test(text[start]!)) start++;
  }
}

function tailWithinTokens(text: string, maximumTokens: number): string {
  if (maximumTokens < 2 || !text) return '';
  const list = listItem.test(text.slice(text.lastIndexOf('\n') + 1).trimStart());
  let complete = '';
  let words = '';
  for (let i = text.length - 1; i >= 0; i--) {
    const line = i === 0 || text[i - 1] === '\n';
    if (list && !line) continue;
    const boundary = line || sentenceBoundary(text, i);
    if (!boundary && !/\s/u.test(text[i - 1]!)) continue;
    const candidate = text.slice(i).trimStart();
    if (estimateTokenCount(candidate) > maximumTokens) break;
    if (boundary) complete = candidate;
    words = candidate;
  }
  return complete || words;
}

function boundedContext(title: string, headingPath: string[], maximumTokens: number): string {
  const budget = Math.min(maximumTokens - 3, Math.max(8, Math.floor(maximumTokens / 4)));
  if (budget < 2) return '';
  const path = [title.trim(), ...headingPath].filter(Boolean);
  // Preserve the nearest heading when a full breadcrumb would displace the body.
  while (path.length) {
    const label = path.join(' > ');
    if (label.length <= budget * 4 && estimateTokenCount(label) <= budget) return label;
    if (path.length === 1) {
      const end = fittedEnd(label, 0, budget, graphemes.segment(label));
      const wordBreak = label.lastIndexOf(' ', end);
      return label.slice(0, wordBreak > 0 ? wordBreak : end).trim();
    }
    path.shift();
  }
  return '';
}

function deterministicChunkId(
  sourceId: string,
  versionKey: string,
  documentKey: string,
  sectionKey: string,
  contentHash: string,
  occurrence: number,
): string {
  return `rag:${shortHash(
    [sourceId, versionKey, documentKey, sectionKey, contentHash, occurrence, chunkerVersion].join(
      '\n',
    ),
    64,
  )}`;
}

function shortHash(value: string, length = 24): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80) || 'section'
  );
}

function validateOptions(options: ChunkingOptions): void {
  if (
    ![
      options.minimumTokens,
      options.targetTokens,
      options.maximumTokens,
      options.overlapTokens,
    ].every(Number.isSafeInteger) ||
    options.maximumTokens < 2 ||
    options.minimumTokens <= 0 ||
    options.targetTokens < options.minimumTokens ||
    options.maximumTokens < options.targetTokens ||
    options.overlapTokens < 0 ||
    options.overlapTokens >= options.maximumTokens
  ) {
    throw new Error('Invalid chunking options.');
  }
}
