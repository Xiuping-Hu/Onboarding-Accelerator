import { DRAFT_PREFIX, LIMIT, draftProblem } from '../../../../../extension/src/draftContract.js';

export function clearDraftFragment(): boolean {
  const { hash, pathname, search } = window.location;
  if (!hash.startsWith(DRAFT_PREFIX)) return false;
  window.history.replaceState(window.history.state, '', pathname + search);
  return true;
}

export function takeWorkspaceDraft(): string | null {
  const { hash, pathname } = window.location;
  if (!clearDraftFragment() || pathname !== '/workspace') return null;
  const encoded = hash.slice(DRAFT_PREFIX.length);
  // Each UTF-16 unit needs at most three percent-encoded UTF-8 bytes.
  if (encoded.length > LIMIT * 9 || !/^(?:[a-z0-9.!~*'()_-]|%[a-f0-9]{2})+$/i.test(encoded)) {
    return null;
  }
  let text: string;
  try {
    text = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  // Any page can construct a fragment. Always recheck decoded text here.
  return draftProblem(text) ? null : text;
}
