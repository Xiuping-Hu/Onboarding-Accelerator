import { dispatchDueSchedules } from '../apps/web/src/server/ragIngestion/ingestionScheduler';
import { createRagRuntime } from './rag-runtime';
import { prepareIngestionCommand } from './rag-registry-options';

prepareIngestionCommand();

const runtime = createRagRuntime({ requireEmbeddings: false });
try {
  const result = await dispatchDueSchedules(runtime.database);
  console.info(JSON.stringify(result));
} finally {
  await runtime.close();
}
