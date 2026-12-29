import { randomUUID } from 'node:crypto';
import { loadConfig } from '../apps/web/src/server/config';
import { reserveHobbyAction } from '../apps/web/src/server/hobbyBudget';
import { getPrismaClient } from '../apps/web/src/server/infrastructure/prisma/prismaClient';
import {
  LocalHashEmbeddingService,
  OpenAiEmbeddingService,
} from '../apps/web/src/server/embeddingService';
import { closeProviderFetch } from '../apps/web/src/server/infrastructure/ai/providerFetch';
import { RagIngestionService } from '../apps/web/src/server/ragIngestion/ingestionService';
import { loadSourceRegistry } from '../apps/web/src/server/ragIngestion/sourceRegistry';
import { loadSharePointCredentials } from '../apps/web/src/server/ragIngestion/sharePointCredentials';
import {
  claimRequestedIngestionRun,
  loadIngestionSource,
  manualIdempotencyKey,
  requestIngestionRun,
} from '../apps/web/src/server/ragIngestion/ingestionScheduler';
import { ensureKnowledgeSource } from '../apps/web/src/server/ragIngestion/sourceVersionWriter';
import type { IngestionSource } from '../apps/web/src/server/ragIngestion/types';
import { prepareRegistryCommand } from './rag-registry-options';

const args = process.argv.slice(2);
const { hobby, registryPath } = prepareRegistryCommand(args);
const dryRun = args.includes('--dry-run');
const sourceId = argumentValue('--source');
if (
  hobby &&
  (!sourceId?.trim() ||
    sourceId.startsWith('--') ||
    args.indexOf('--source') !== args.lastIndexOf('--source'))
) {
  throw new Error('Hobby ingestion requires exactly one --source <id>.');
}
const sourceKind = argumentValue('--type');
const config = loadConfig();

if (!config.databaseUrl && !dryRun)
  throw new Error('DATABASE_URL is required unless --dry-run is used.');
if (config.embeddingProvider === 'openai' && !config.openAiApiKey && !dryRun)
  throw new Error('OPENAI_API_KEY is required unless --dry-run is used.');

const registry = await loadSourceRegistry(registryPath);
const sources = registry.sources.filter(
  (source) => (!sourceId || source.id === sourceId) && (!sourceKind || source.kind === sourceKind),
);
if (!sources.length) throw new Error('No registered sources match the supplied filter.');
if (hobby && sources.length !== 1) throw new Error('Hobby --source must identify a single source.');

const database = config.databaseUrl
  ? getPrismaClient({
      connectionString: config.databaseUrl,
      max: config.postgresPoolMax,
      ssl: config.postgresSsl,
    })
  : undefined;
const service = new RagIngestionService(
  database,
  config.embeddingProvider === 'local'
    ? new LocalHashEmbeddingService()
    : new OpenAiEmbeddingService({
        apiKey: config.openAiApiKey,
        model: config.openAiEmbeddingModel,
        timeoutMs: config.openAiTimeoutMs,
        maxRetries: config.openAiMaxRetries,
      }),
  loadSharePointCredentials(),
  config.ragAllowedAccessScopes,
  config.embeddingProfile,
  true,
  {
    maximumFileBytes: config.ragMaxFileBytes,
    websiteAllowlist: config.ragWebsiteAllowlist,
  },
);

try {
  const reports = [];
  for (const requested of sources) {
    let source = requested;
    if (hobby) {
      assertManualPolicy(requested);
      const existing = await database?.knowledgeSource.findUnique({
        where: { id: requested.id },
        select: { id: true },
      });
      // Registry sync owns policy changes. A stale local file must never overwrite the
      // stored connector, audience, manual trigger permission or review requirements.
      if (existing && database) {
        source = await loadIngestionSource(database, requested.id);
        assertManualPolicy(source);
        if (source.accessScope !== requested.accessScope || source.kind !== requested.kind) {
          throw new Error('Source policy changed. Reload the registered source.');
        }
        if (
          requested.publicationPolicy === 'manual_review' ||
          requested.validation?.requireManualReview
        ) {
          source.publicationPolicy = 'manual_review';
        }
      }
      if (!dryRun) {
        const decision = await reserveHobbyAction(database, 'background');
        if (decision && !decision.allowed)
          throw new Error(`Hobby background budget is ${decision.state}.`);
      }
    }
    let runId: string | undefined;
    if (database && !dryRun) {
      await ensureKnowledgeSource(database, source, { preserveExisting: hobby });
      const run = await requestIngestionRun(database, {
        sourceId: source.id,
        triggerType: 'manual',
        idempotencyKey: manualIdempotencyKey(source.id, randomUUID()),
        requestedBy: 'rag:ingest-cli',
      });
      const claimed = await claimRequestedIngestionRun(database, run.id, 'rag:ingest-cli');
      if (!claimed) {
        throw new Error(`Source ${source.id} already has an active ingestion run.`);
      }
      runId = claimed.id;
    }
    const report = await service.ingest(source, dryRun, { runId });
    // Review takes the ingestion run ID. The candidate version has a different ID.
    reports.push(
      hobby && runId && report.status === 'requires_review' ? { ...report, runId } : report,
    );
  }
  for (const report of reports) console.info(JSON.stringify(report));
  if (reports.some((report) => report.status === 'failed')) process.exitCode = 1;
} finally {
  await Promise.all([closeProviderFetch(), database?.$disconnect()]);
}

function assertManualPolicy(source: IngestionSource): void {
  if (!source.enabled || !config.ragAllowedAccessScopes.includes(source.accessScope)) {
    throw new Error('Source or access scope is not enabled for manual ingestion.');
  }
  if (!source.allowedTriggers?.includes('manual')) {
    throw new Error('Source policy does not allow manual ingestion.');
  }
}

function argumentValue(name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}
