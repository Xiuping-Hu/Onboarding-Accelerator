export const MAX_DRAFT_LENGTH = 1_000;

// A draft is plain text, never an HTML fragment. Check after joining marked leaves
// so a formatting boundary cannot split a tag. Literal comparisons remain valid.
export function allowedText(text: string): boolean {
  return (
    text.length <= MAX_DRAFT_LENGTH &&
    !/[\p{Cc}\p{Cs}\p{Bidi_Control}\u200b]/u.test(text.replace(/[\r\n\t]/g, '')) &&
    !/<(?:\/?[a-z][^>]*|[!?][^>]*)>/iu.test(text)
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Project only our paragraph and text schema. No HTML, Slate metadata or partial output. */
export function toPlainText(value: unknown): string | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_DRAFT_LENGTH + 1) return null;
  const lines: string[] = [];
  let remaining = MAX_DRAFT_LENGTH - (value.length - 1);
  for (const block of value) {
    if (
      !record(block) ||
      block.type !== 'paragraph' ||
      Object.keys(block).some((key) => key !== 'type' && key !== 'children') ||
      !Array.isArray(block.children) ||
      !block.children.length ||
      block.children.length > MAX_DRAFT_LENGTH + 1
    )
      return null;
    let line = '';
    for (const leaf of block.children) {
      if (
        !record(leaf) ||
        typeof leaf.text !== 'string' ||
        Object.keys(leaf).some(
          (key) =>
            key !== 'text' &&
            !((key === 'bold' || key === 'italic') && typeof leaf[key] === 'boolean'),
        )
      )
        return null;
      remaining -= leaf.text.length;
      if (remaining < 0) return null;
      line += leaf.text;
    }
    lines.push(line);
  }
  const message = lines.join('\n').replace(/\r\n?/g, '\n');
  const visible = /[^\s\p{Default_Ignorable_Code_Point}]/u.test(message);
  return visible && allowedText(message) ? message : null;
}
