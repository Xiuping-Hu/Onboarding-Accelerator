import { isHobbyProfile } from './deploymentProfile';

export const localHashEmbeddingProfile = 'local:hash-v1:1536';

export function embeddingProfileFor(
  provider: 'openai' | 'local',
  openAiModel: string,
  override?: string,
): string {
  // Both ingestion and retrieval must agree even when a cloud profile was left configured.
  if (isHobbyProfile()) return localHashEmbeddingProfile;
  if (override?.trim()) return override.trim();
  return provider === 'local' ? localHashEmbeddingProfile : `openai:${openAiModel}`;
}
