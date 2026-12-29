import { loadSourceRegistry } from '../apps/web/src/server/ragIngestion/sourceRegistry';
import { synchronizeSourceRegistry } from '../apps/web/src/server/ragIngestion/ingestionScheduler';
import { prepareRegistryCommand } from './rag-registry-options';
import { createRagRuntime } from './rag-runtime';
import { existingIndexOnly } from '../apps/web/src/server/deploymentProfile';
import { loadConfig } from '../apps/web/src/server/config';

if (existingIndexOnly()) {
  // The production prebuild still validates auth and storage. It must never
  // register sample sources or enqueue a refresh on a pre-existing index.
  if (process.env.VERCEL_ENV === 'production' && process.env.AUTH_DISABLED === 'true') {
    throw new Error('AUTH_DISABLED cannot be true in production');
  }
  loadConfig();
  console.info(JSON.stringify({ skipped: 'existing_index_only' }));
} else {
  const { registryPath } = prepareRegistryCommand(process.argv.slice(2));
  const runtime = createRagRuntime({ requireEmbeddings: false });
  try {
    const registry = await loadSourceRegistry(registryPath);
    const result = await synchronizeSourceRegistry(runtime.database, registry);
    console.info(JSON.stringify(result));
  } finally {
    await runtime.close();
  }
}
