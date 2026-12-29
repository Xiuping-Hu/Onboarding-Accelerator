import { createStreamingParser } from '@openuidev/lang-core';
import { matchAssistantComponents } from '../../packages/assistant-sdk/index.ts';

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const field of Object.values(value)) freeze(field);
    Object.freeze(value);
  }
  return value;
}

const component = (properties) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const children = (name) => ({ type: 'array', items: { $ref: '#/$defs/' + name } });

// The schema fixes both the local components and their positional argument order.
export const answerSchema = freeze({
  $defs: {
    OAAnswer: component({ paragraphs: children('OAParagraph') }),
    OAParagraph: component({ text: { type: 'string' }, citations: children('OACitation') }),
    OACitation: component({ number: { type: 'integer' }, title: { type: 'string' } }),
  },
});

function safeText(value, limit) {
  if (typeof value !== 'string' || value.length > limit || !value.trim()) return false;
  for (const char of value) {
    const point = char.codePointAt(0);
    if (
      (point < 32 && !'\n\r\t'.includes(char)) ||
      (point >= 127 && point <= 159) ||
      (point >= 0xd800 && point <= 0xdfff) ||
      (point >= 0x202a && point <= 0x202e) ||
      (point >= 0x2066 && point <= 0x2069)
    )
      return false;
  }
  return true;
}

function project(input) {
  const chat = input?.kind === 'chat';
  if (!chat && input?.kind !== 'ask') return;
  const value = chat ? input.message : input.response;
  if (!value || (chat && value.role !== 'assistant') || value.sourceLinkStatus !== undefined)
    return;
  const text = chat ? value.content : value.answer;
  const { sources = [], citationSegments = [] } = value;
  if (
    !safeText(text, 16384) ||
    !Array.isArray(sources) ||
    sources.length > 32 ||
    !Array.isArray(citationSegments) ||
    citationSegments.length > 64
  )
    return;
  const citations = new Map();
  for (const source of sources) {
    if (!safeText(source?.id, 512) || !safeText(source.title, 256)) return;
    citations.set(source.id, { number: citations.size + 1, title: source.title });
  }
  let remainingText = text.length;
  let remainingCitations = 64;
  for (const part of citationSegments) {
    if (!safeText(part?.markdown, remainingText) || !Array.isArray(part.sourceIds)) return;
    remainingText -= part.markdown.length;
    remainingCitations -= part.sourceIds.length;
    if (remainingCitations < 0 || !part.sourceIds.every((id) => citations.has(id))) return;
  }

  const tags = matchAssistantComponents(input);
  if (!tags.includes('text') || (sources.length && !tags.includes('sources'))) return;
  if (tags.includes('citations')) {
    return citationSegments.map((part) => ({
      text: part.markdown,
      citations: part.sourceIds.map((id) => citations.get(id)),
    }));
  }
  return [{ text, citations: [...citations.values()] }];
}

// Only JSON string literals contain response data. Escape markup, protocol
// markers and line separators as well as JSON's own quotes and backslashes.
function literal(text) {
  return JSON.stringify(text).replace(
    /[<>&@#$`:=/()[\]{}\u2028\u2029]/gu,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}

function props(node, name, count) {
  if (
    node?.type !== 'element' ||
    node.typeName !== name ||
    node.partial !== false ||
    node.hasDynamicProps !== false ||
    Object.keys(node.props).length !== count
  )
    throw new Error('Unexpected OpenUI element.');
  return node.props;
}

function compile(rows, unavailable) {
  const paragraphs = rows.map(({ text, citations }) => {
    const refs = citations.map(({ number, title }) => `OACitation(${number}, ${literal(title)})`);
    return `OAParagraph(${literal(text)}, [${refs.join(', ')}])`;
  });
  const program = `root = OAAnswer([${paragraphs.join(', ')}])`;
  // Finalize a fresh official parser per answer. Never start a renderer runtime.
  const parsed = createStreamingParser(answerSchema, 'OAAnswer').set(program, true);
  const { meta } = parsed;
  if (
    meta.incomplete ||
    meta.statementCount !== 1 ||
    meta.errors.length ||
    meta.unresolved.length ||
    meta.orphaned.length ||
    parsed.rootExpression ||
    Object.keys(parsed.stateDeclarations).length ||
    parsed.queryStatements.length ||
    parsed.mutationStatements.length ||
    parsed.root?.statementId !== 'root'
  )
    throw new Error('Invalid OpenUI answer.');
  const verified = props(parsed.root, 'OAAnswer', 1).paragraphs.map((node) => {
    const { text, citations } = props(node, 'OAParagraph', 2);
    return { text, citations: citations.map((cite) => props(cite, 'OACitation', 2)) };
  });
  if (JSON.stringify(verified) !== JSON.stringify(rows)) throw new Error('OpenUI answer changed.');
  return freeze({ program, paragraphs: verified, unavailable });
}

const unavailable = compile([{ text: 'Answer unavailable.', citations: [] }], true);

/** Accept only the current authorized Ask response or saved assistant message. */
export function toOpenUIAnswer(input) {
  try {
    const rows = project(input);
    return rows ? compile(rows, false) : unavailable;
  } catch {
    return unavailable;
  }
}

/** Replace the entire display, including any previous citations, on every update. */
export function renderOpenUIAnswer(target, input) {
  const { paragraphs } = toOpenUIAnswer(input);
  const doc = target.ownerDocument;
  target.replaceChildren(
    ...paragraphs.map(({ text, citations }) => {
      const paragraph = doc.createElement('p');
      paragraph.textContent = text;
      for (const { number, title } of citations) {
        const citation = doc.createElement('cite');
        citation.textContent = ` [${number}] ${title}`;
        paragraph.append(citation);
      }
      return paragraph;
    }),
  );
}
