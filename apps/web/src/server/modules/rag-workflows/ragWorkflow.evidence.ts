import type { SourceProvenance } from '@onboarding/shared';

// Both the snapshot writer and the publisher reserve the rag: chunk namespace.
// Seed, adapter, map and web references must not trigger source discovery here.
export function isIndexedEvidenceId(id: string): boolean {
  return /(^|:)rag:/.test(id);
}

// The resolver must apply live source and chunk policy, including the current
// version and embedding profile. Reject aliases or contradictory row metadata.
export function matchesIndexedEvidence(
  id: string,
  resolved: SourceProvenance | null,
  scopes: readonly string[],
): boolean {
  if (
    !isIndexedEvidenceId(id) ||
    !scopes.length ||
    !resolved ||
    resolved.id !== id ||
    resolved.sourceType === 'web' ||
    resolved.kind === 'web'
  )
    return false;
  const scope = resolved.metadata?.accessScope;
  if (scope !== undefined && (typeof scope !== 'string' || !scopes.includes(scope))) return false;
  const split = id.indexOf(':rag:');
  const logicalId = split < 0 ? id : id.slice(split + 1);
  if (logicalId.length <= 'rag:'.length) return false;
  const storedLogicalId = resolved.metadata?.logicalChunkId;
  if (storedLogicalId !== undefined && storedLogicalId !== logicalId) return false;
  const version = resolved.metadata?.sourceVersionId;
  return split < 0 ? version === undefined : split > 0 && version === id.slice(0, split);
}
