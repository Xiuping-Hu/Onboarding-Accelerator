import { hostname } from 'node:os';
import { prepareIngestionCommand } from './rag-registry-options';
import { reserveHobbyAction } from '../apps/web/src/server/hobbyBudget';
import { processNextIngestionRun } from '../apps/web/src/server/ragIngestion/ingestionWorker';
import { createRagRuntime } from './rag-runtime';

const hobby = prepareIngestionCommand();
const workerId = `${hostname()}:${process.pid}`;
const args = process.argv.slice(2);
const limitIndex = args.indexOf('--limit');
if (hobby && args.includes('--dry-run')) {
  throw new Error('The worker cannot preview a job. Use rag:ingest -- --dry-run --source <id>.');
}
if (
  hobby &&
  limitIndex >= 0 &&
  (args[limitIndex + 1] !== '1' || args.lastIndexOf('--limit') !== limitIndex)
) {
  throw new Error('Hobby accepts only --limit 1.');
}
const limit = Number.parseInt(limitIndex >= 0 ? (args[limitIndex + 1] ?? '1') : '1', 10);
if (!Number.isInteger(limit) || limit <= 0 || limit > 100) {
  throw new Error('--limit must be an integer between 1 and 100.');
}

const runtime = createRagRuntime();
let processed = 0;
try {
  const decision = await reserveHobbyAction(runtime.database, 'background');
  if (decision && !decision.allowed)
    throw new Error(`Hobby background budget is ${decision.state}.`);
  while (processed < limit) {
    const outcome = await processNextIngestionRun(runtime, { workerId });
    if (!outcome.processed) break;
    console.info(JSON.stringify(outcome));
    if (outcome.status === 'failed') process.exitCode = 1;
    processed += 1;
  }
  console.info(JSON.stringify({ workerId, processed }));
} finally {
  await runtime.close();
}
