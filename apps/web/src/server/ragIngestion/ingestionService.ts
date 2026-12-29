import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import type { EmbeddingProvider } from '../embeddingService';
import { buildCanonicalManifest } from './canonicalManifest';
import { validateCandidate } from './candidateValidator';
import { chunkDocument } from './chunker';
import { acquireAndExtractSources, type SharePointCredentials } from './extractors';
import { createIngestionBudget, HobbyIngestionLimit } from './ingestionBudget';
import {
  embedKnowledgeChunks,
  loadReusableEmbeddings,
  writeKnowledgeChunks,
} from './knowledgeChunkWriter';
import {
  holdSourceVersionForReview,
  loadCurrentSourceState,
  publishSourceVersion,
  rejectSourceVersion,
  stageSourceVersion,
} from './sourceVersionWriter';
import type { ConnectorRuntimeOptions } from './sourceConnectors';
import type { IngestionReport, IngestionSource, PreviousSourceDocument } from './types';

export interface IngestionExecutionOptions {
  runId?: string;
  connectorOptions?: ConnectorRuntimeOptions;
}

export class RagIngestionService {
  constructor(
    private readonly db: PrismaClient | undefined,
    private readonly embeddings: EmbeddingProvider,
    private readonly sharePointCredentials: SharePointCredentials,
    private readonly allowedAccessScopes: string[],
    private readonly embeddingProfile: string,
    // Retained for constructor compatibility. Source versioning is now a baseline ingestion
    // invariant whenever a database is available.
    private readonly _legacySourceVersioningEnabled = false,
    private readonly connectorOptions: ConnectorRuntimeOptions = {},
  ) {}

  async ingest(
    source: IngestionSource,
    dryRun: boolean,
    execution: IngestionExecutionOptions = {},
  ): Promise<IngestionReport> {
    if (!source.enabled) {
      await this.skipRun(execution.runId, 'source_disabled');
      return {
        sourceId: source.id,
        status: 'skipped',
        chunkCount: 0,
        warnings: ['Source is disabled.'],
      };
    }
    if (!this.allowedAccessScopes.includes(source.accessScope)) {
      await this.skipRun(execution.runId, 'access_scope_not_enabled');
      return {
        sourceId: source.id,
        status: 'skipped',
        chunkCount: 0,
        warnings: [`Access scope ${source.accessScope} is not enabled for retrieval.`],
      };
    }

    let candidateVersionId: string | undefined;
    try {
      const budget = createIngestionBudget();
      // Staging registers the source. Do not upsert stale settings before inspecting
      // the published version, especially for a dry run or a conditional fetch.
      const previous = this.db
        ? await loadCurrentSourceState(this.db, source.id)
        : {
            documentCount: 0,
            characterCount: 0,
            documents: [],
          };
      const acquire = (previousDocuments: PreviousSourceDocument[]) =>
        acquireAndExtractSources(
          source,
          this.sharePointCredentials,
          { previousDocuments },
          { ...(execution.connectorOptions ?? this.connectorOptions), budget },
        );
      let { acquisition, documents } = await acquire(previous.documents);
      let manifest =
        acquisition.status === 'acquired' ? buildCanonicalManifest(documents) : undefined;
      const unchanged =
        acquisition.complete &&
        (acquisition.status === 'unchanged' || manifest?.hash === previous.manifestHash);
      if (unchanged && (await this.publishedIndexComplete(source, previous.sourceVersionId))) {
        if (!dryRun) await this.completeUnchangedRun(execution.runId, previous.manifestHash);
        return {
          sourceId: source.id,
          status: 'unchanged',
          chunkCount: 0,
          documentCount: previous.documentCount,
          characterCount: previous.characterCount,
          manifestHash: previous.manifestHash,
          sourceVersionId: previous.sourceVersionId,
          warnings: acquisition.warnings,
        };
      }

      // A 304 only validates the upstream document. Retry once without its validators.
      if (!manifest) {
        try {
          ({ acquisition, documents } = await acquire([]));
        } catch (error) {
          // Preserve the worker's existing retry policy for transient upstream failures.
          if (error instanceof HobbyIngestionLimit || safeErrorCode(error).startsWith('upstream_'))
            throw error;
          throw reindexRequired('Check source access and full document availability.');
        }
        if (acquisition.status !== 'acquired' || !acquisition.complete || !documents.length) {
          throw reindexRequired('Restore full source access.');
        }
        manifest = buildCanonicalManifest(documents);
      }

      const chunks = manifest.documents.flatMap((document) => chunkDocument(document));
      budget?.checkChunks(chunks.length);
      const warnings = [...acquisition.warnings];
      if (unchanged)
        warnings.push(
          'The published index is incomplete or could not be verified for this embedding profile.',
        );
      if (documents.length > 1) warnings.push(`Acquired ${documents.length} source documents.`);
      if (!chunks.length) warnings.push('No indexable text was extracted.');

      const validation = validateCandidate(
        source,
        manifest,
        chunks,
        previous,
        acquisition.complete,
      );
      const digest = chunkIdDigest(chunks.map((chunk) => chunk.id));
      validation.summary.chunkIdDigest = digest;
      // A dry run checks the same budget. Without a database, assume no cached vectors.
      const preflight =
        budget && this.db && validation.outcome !== 'invalid'
          ? await loadReusableEmbeddings(this.db, this.embeddingProfile, chunks)
          : undefined;
      budget?.checkEmbeddings(chunks, preflight);
      if (dryRun) {
        return {
          sourceId: source.id,
          status: validation.outcome === 'requires_review' ? 'requires_review' : 'dry_run',
          chunkCount: chunks.length,
          documentCount: manifest.documentCount,
          characterCount: manifest.characterCount,
          manifestHash: manifest.hash,
          warnings: [...warnings, ...validation.reasons],
        };
      }

      if (!this.db) throw new Error('DATABASE_URL is required for ingestion writes.');
      if ((unchanged || budget) && previous.sourceVersionId) {
        await this.assertRepairAllowed(source, previous.sourceVersionId);
      }
      budget?.checkTime();
      candidateVersionId = await stageSourceVersion(this.db, source, manifest, execution.runId);
      await this.updateRunProgress(execution.runId, {
        candidateVersionId,
        documentCount: manifest.documentCount,
        characterCount: manifest.characterCount,
        chunkCount: chunks.length,
        validationSummary: jsonValue(validation.summary),
      });

      if (validation.outcome === 'invalid') {
        await rejectSourceVersion(this.db, candidateVersionId, validation.summary);
        throw new IngestionFailure('validation_failed', validation.reasons.join(', '));
      }

      const reusableEmbeddings =
        preflight ?? (await loadReusableEmbeddings(this.db, this.embeddingProfile, chunks));
      const embeddedChunks = await embedKnowledgeChunks(this.embeddings, chunks, {
        reusableEmbeddings,
        budget,
      });
      const embeddingCount = chunks.filter(
        (chunk) => !reusableEmbeddings.has(String(chunk.metadata.contentHash ?? '')),
      ).length;
      await writeKnowledgeChunks(
        this.db,
        this.embeddingProfile,
        source.id,
        embeddedChunks,
        candidateVersionId,
        budget,
      );
      await this.updateRunProgress(execution.runId, { embeddingCount });
      if (!(await this.indexMatches(source.id, candidateVersionId, chunks.length, digest))) {
        throw reindexRequired('Check candidate chunk writes for the configured embedding profile.');
      }
      if ((unchanged || budget) && previous.sourceVersionId) {
        await this.assertRepairAllowed(source, previous.sourceVersionId);
      }

      budget?.checkTime();
      if (validation.outcome === 'requires_review') {
        await holdSourceVersionForReview(
          this.db,
          candidateVersionId,
          validation.summary,
          execution.runId,
        );
        return {
          sourceId: source.id,
          status: 'requires_review',
          chunkCount: chunks.length,
          documentCount: manifest.documentCount,
          characterCount: manifest.characterCount,
          manifestHash: manifest.hash,
          sourceVersionId: candidateVersionId,
          warnings: [...warnings, ...validation.reasons],
        };
      }

      await publishSourceVersion(
        this.db,
        source.id,
        candidateVersionId,
        validation.summary,
        execution.runId,
      );
      return {
        sourceId: source.id,
        status: 'indexed',
        chunkCount: chunks.length,
        documentCount: manifest.documentCount,
        characterCount: manifest.characterCount,
        manifestHash: manifest.hash,
        sourceVersionId: candidateVersionId,
        warnings,
      };
    } catch (error) {
      if (this.db && candidateVersionId) {
        await rejectSourceVersion(this.db, candidateVersionId, {
          outcome: 'invalid',
          reasons: [safeErrorCode(error)],
        }).catch(() => undefined);
      }
      await this.failRun(execution.runId, error);
      return {
        sourceId: source.id,
        status: 'failed',
        chunkCount: 0,
        warnings: [],
        error: error instanceof Error ? error.message : 'Unknown ingestion error',
      };
    }
  }

  private async assertRepairAllowed(source: IngestionSource, versionId: string): Promise<void> {
    const current = await this.db?.knowledgeSource.findUnique({
      where: { id: source.id },
      select: {
        currentVersionId: true,
        enabled: true,
        accessScope: true,
        publicationPolicy: true,
        validationConfig: true,
      },
    });
    const policy = current?.validationConfig;
    const requiresReview =
      policy &&
      typeof policy === 'object' &&
      !Array.isArray(policy) &&
      policy.requireManualReview === true;
    if (
      !current?.enabled ||
      current.currentVersionId !== versionId ||
      current.accessScope !== source.accessScope ||
      (current.publicationPolicy === 'manual_review' &&
        source.publicationPolicy !== 'manual_review') ||
      (requiresReview && !source.validation?.requireManualReview)
    ) {
      throw reindexRequired('Reload the current source, permissions and review policy.');
    }
  }

  private async publishedIndexComplete(
    source: IngestionSource,
    sourceVersionId?: string,
  ): Promise<boolean> {
    if (!this.db || !sourceVersionId) return false;
    const sourceId = source.id;
    const version = await this.db.knowledgeSourceVersion.findFirst({
      where: {
        id: sourceVersionId,
        sourceId,
        status: 'published',
        currentForSources: {
          some: { id: sourceId, enabled: true, accessScope: source.accessScope },
        },
      },
      select: { validationSummary: true },
    });
    if (!version) {
      throw reindexRequired('Check the current published version and source permissions.');
    }
    const summary = version.validationSummary;
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return false;
    const count = summary.chunkCount;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) return false;
    // Earlier publications recorded only the validated count. Never count another
    // profile, a candidate, a superseded version or an unversioned snapshot.
    if (summary.chunkIdDigest === undefined) {
      const where = { sourceId, sourceVersionId, embeddingProfile: this.embeddingProfile };
      return (await this.db.knowledgeChunk.count({ where })) === count;
    }
    return (
      typeof summary.chunkIdDigest === 'string' &&
      this.indexMatches(sourceId, sourceVersionId, count, summary.chunkIdDigest)
    );
  }

  private async indexMatches(
    sourceId: string,
    sourceVersionId: string,
    count: number,
    digest: string,
  ): Promise<boolean> {
    if (!this.db) return false;
    const where = { sourceId, sourceVersionId, embeddingProfile: this.embeddingProfile };
    const rows = await this.db.knowledgeChunk.findMany({ where, select: { id: true } });
    const prefix = sourceVersionId + ':';
    return (
      rows.length === count &&
      rows.every(({ id }) => id.startsWith(prefix)) &&
      chunkIdDigest(rows.map(({ id }) => id.slice(prefix.length))) === digest
    );
  }

  private async completeUnchangedRun(
    runId: string | undefined,
    manifestHash?: string,
  ): Promise<void> {
    if (!this.db || !runId) return;
    const now = new Date();
    await this.db.$transaction([
      this.db.ingestionRun.update({
        where: { id: runId },
        data: {
          status: 'unchanged',
          completedAt: now,
          heartbeatAt: now,
          leaseExpiresAt: null,
          updatedAt: now,
        },
      }),
      this.db.ingestionRunEvent.create({
        data: {
          runId,
          eventType: 'source_unchanged',
          outputHash: manifestHash,
          metadata: {},
        },
      }),
    ]);
  }

  private async skipRun(runId: string | undefined, reasonCode: string): Promise<void> {
    if (!this.db || !runId) return;
    const now = new Date();
    await this.db.$transaction([
      this.db.ingestionRun.update({
        where: { id: runId },
        data: {
          status: 'cancelled',
          safeErrorCode: reasonCode,
          completedAt: now,
          leaseExpiresAt: null,
          heartbeatAt: now,
          updatedAt: now,
        },
      }),
      this.db.ingestionRunEvent.create({
        data: { runId, eventType: 'run_cancelled', reasonCode, metadata: {} },
      }),
    ]);
  }

  private async updateRunProgress(
    runId: string | undefined,
    data: Prisma.IngestionRunUpdateInput,
  ): Promise<void> {
    if (!this.db || !runId) return;
    await this.db.ingestionRun.update({ where: { id: runId }, data });
  }

  private async failRun(runId: string | undefined, error: unknown): Promise<void> {
    if (!this.db || !runId) return;
    const now = new Date();
    const code = safeErrorCode(error);
    const message =
      error instanceof Error ? error.message.slice(0, 500) : 'Unknown ingestion error';
    await this.db
      .$transaction([
        this.db.ingestionRun.update({
          where: { id: runId },
          data: {
            status: 'failed',
            safeErrorCode: code,
            safeErrorMessage: message,
            completedAt: now,
            leaseExpiresAt: null,
            heartbeatAt: now,
            updatedAt: now,
          },
        }),
        this.db.ingestionRunEvent.create({
          data: { runId, eventType: 'run_failed', reasonCode: code, metadata: {} },
        }),
      ])
      .catch(() => undefined);
  }
}

function chunkIdDigest(ids: string[]): string {
  return createHash('sha256').update(ids.sort().join('\n')).digest('hex');
}

function reindexRequired(action: string): IngestionFailure {
  return new IngestionFailure(
    'reindex_required',
    `Reindex required. ${action} Rerun versioned ingestion.`,
  );
}

class IngestionFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function safeErrorCode(error: unknown): string {
  if (error instanceof HobbyIngestionLimit) return 'hobby_ingestion_limit';
  if (error instanceof IngestionFailure) return error.code;
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  if (message.includes('status 429')) return 'upstream_rate_limited';
  if (/status 5\d\d/.test(message)) return 'upstream_unavailable';
  if (message.includes('timeout') || message.includes('abort')) return 'upstream_timeout';
  if (message.includes('credential') || message.includes('authentication'))
    return 'authentication_failed';
  if (message.includes('allowlist') || message.includes('public address'))
    return 'source_policy_rejected';
  if (message.includes('unsupported')) return 'unsupported_content';
  return 'ingestion_failed';
}

function jsonValue(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}
