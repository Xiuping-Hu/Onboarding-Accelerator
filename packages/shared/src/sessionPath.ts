// Treat the original ID as opaque. A URL parser drops whole dot segments even after
// encodeURIComponent, and an unpaired surrogate cannot be encoded losslessly.
export function encodeSessionId(id: unknown): string | null {
  if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..') return null;
  try {
    return encodeURIComponent(id);
  } catch {
    return null;
  }
}

export function sessionPath(id: string): string {
  const encoded = encodeSessionId(id);
  if (encoded === null) throw new TypeError('Invalid session ID.');
  return '/api/sessions/' + encoded;
}
