import { resolve } from 'node:path';
import { existingIndexOnly, isHobbyProfile } from '../apps/web/src/server/deploymentProfile';

export function prepareIngestionCommand() {
  if (existingIndexOnly())
    throw new Error('HOBBY_EXISTING_INDEX_ONLY prohibits changes to the index.');
  const hobby = isHobbyProfile();
  const production =
    process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';
  if (!hobby || !production) process.env.AUTH_DISABLED ??= 'true';
  else if (process.env.AUTH_DISABLED === 'true') {
    throw new Error('AUTH_DISABLED cannot be true in production');
  }

  return hobby;
}

export function prepareRegistryCommand(args: string[]) {
  const hobby = prepareIngestionCommand();
  const index = args.indexOf('--config');
  const override = index < 0 ? undefined : args[index + 1]?.trim();
  if (
    index >= 0 &&
    (!override || override.startsWith('--') || index !== args.lastIndexOf('--config'))
  ) {
    throw new Error('--config requires exactly one registry path.');
  }
  const defaultPath = hobby ? 'config/rag-sources.hobby.json' : 'config/rag-sources.json';
  return { hobby, registryPath: resolve(override ?? defaultPath) };
}
