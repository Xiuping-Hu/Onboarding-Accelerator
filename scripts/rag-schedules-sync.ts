import { loadSourceRegistry } from '../apps/web/src/server/ragIngestion/sourceRegistry';
import { synchronizeSourceRegistry } from '../apps/web/src/server/ragIngestion/ingestionScheduler';
import { prepareRegistryCommand } from './rag-registry-options';
import { createRagRuntime } from './rag-runtime';

const { registryPath } = prepareRegistryCommand(process.argv.slice(2));
const runtime = createRagRuntime({ requireEmbeddings: false });
try {
  const registry = await loadSourceRegistry(registryPath);
  const result = await synchronizeSourceRegistry(runtime.database, registry);
  console.info(JSON.stringify(result));
} finally {
  await runtime.close();
}
