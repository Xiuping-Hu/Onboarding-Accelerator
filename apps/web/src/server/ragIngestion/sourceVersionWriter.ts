import { randomUUID } from 'node:crypto';
import type { Prisma } from '@/generated/prisma/client';
import { isHobbyProfile } from '../deploymentProfile';
import type { PrismaDatabase } from '../infrastructure/prisma/prismaTypes';
import { enqueueStaticRoadmapRefreshForPublication } from '../modules/static-roadmap/publicationHook';
import {
  staticRoadmapPublicationConfigFromEnv,
  suspendStaticRoadmapForSourceGovernance,
} from '../modules/static-roadmap/publicationHook';
import { chunkerVersion } from './chunker';
import { defaultConnectorKind } from './sourceRegistry';
import type {
  CanonicalManifest,
  IngestionDocument,
  IngestionSource,
  PreviousSourceDocument,
} from './types';

export interface CurrentSourceState {
  sourceVersionId?: string;
  manifestHash?: string;
  documentCount: number;
  characterCount: number;
  documents: PreviousSourceDocument[];
}

export async function ensureKnowledgeSource(
  db: PrismaDatabase,
  source: IngestionSource,
  { preserveExisting = false }: { preserveExisting?: boolean } = {},
): Promise<void> {
  if ('$transaction' in db) {
    await db.$transaction((transaction) =>
      ensureKnowledgeSourceRecord(transaction, source, preserveExisting),
    );
    return;
  }
  await ensureKnowledgeSourceRecord(db, source, preserveExisting);
}

async function ensureKnowledgeSourceRecord(
  db: Prisma.TransactionClient,
  source: IngestionSource,
  preserveExisting = false,
): Promise<void> {
  const connectorConfig = jsonValue({
    legacyKind: source.kind,
    path: source.path,
    reviewed: source.reviewed,
    metadata: source.metadata,
    sharepoint: source.sharepoint,
    website: source.website,
    validation: source.validation,
  });
  const stored = await db.knowledgeSource.upsert({
    where: { id: source.id },
    create: {
      id: source.id,
      uri: source.uri,
      title: source.title ?? source.id,
      owner: source.owner,
      accessScope: source.accessScope,
      refreshCadence: source.refreshCadence ?? 'manual',
      connectorKind: source.connectorKind ?? defaultConnectorKind(source.kind),
      connectorConfig,
      allowedContentTypes: jsonValue(source.allowedContentTypes ?? []),
      allowedTriggers: jsonValue(source.allowedTriggers ?? ['manual']),
      credentialRef: source.credentialRef,
      publicationPolicy: source.publicationPolicy ?? 'auto_after_validation',
      enabled: source.enabled !== false,
      validationConfig: jsonValue(source.validation ?? {}),
    },
    update: preserveExisting
      ? {}
      : {
          uri: source.uri,
          title: source.title ?? source.id,
          owner: source.owner,
          accessScope: source.accessScope,
          refreshCadence: source.refreshCadence ?? 'manual',
          connectorKind: source.connectorKind ?? defaultConnectorKind(source.kind),
          connectorConfig,
          allowedContentTypes: jsonValue(source.allowedContentTypes ?? []),
          allowedTriggers: jsonValue(source.allowedTriggers ?? ['manual']),
          credentialRef: source.credentialRef,
          publicationPolicy: source.publicationPolicy ?? 'auto_after_validation',
          enabled: source.enabled !== false,
          validationConfig: jsonValue(source.validation ?? {}),
          updatedAt: new Date(),
        },
  });
  if (
    preserveExisting &&
    (!stored.enabled ||
      stored.accessScope !== source.accessScope ||
      (stored.publicationPolicy === 'manual_review' &&
        source.publicationPolicy !== 'manual_review') ||
      (record(stored.validationConfig).requireManualReview === true &&
        !source.validation?.requireManualReview))
  ) {
    throw new Error(
      'Source authorization or review policy changed. Reload the source before retrying.',
    );
  }
  const roadmapConfig = staticRoadmapPublicationConfigFromEnv();
  if (
    roadmapConfig.enabled &&
    stored.id === roadmapConfig.authoritativeSourceId &&
    (!stored.enabled || stored.accessScope !== 'all_users')
  ) {
    const root = await db.onboardingRoadmap.upsert({
      where: { key: 'default' },
      create: { id: randomUUID(), key: 'default' },
      update: {},
    });
    await suspendStaticRoadmapForSourceGovernance(db, {
      roadmapId: root.id,
      sourceId: stored.id,
      enabled: stored.enabled,
      accessScope: stored.accessScope,
    });
  }
}

export async function loadCurrentSourceState(
  db: PrismaDatabase,
  sourceId: string,
): Promise<CurrentSourceState> {
  const source = await db.knowledgeSource.findUnique({
    where: { id: sourceId },
    select: {
      currentVersionId: true,
      currentVersion: {
        select: {
          manifestHash: true,
          contentHash: true,
          documents: {
            select: {
              documentKey: true,
              canonicalUri: true,
              contentHash: true,
              etag: true,
              upstreamUpdatedAt: true,
              content: true,
            },
          },
        },
      },
    },
  });
  const documents = source?.currentVersion?.documents ?? [];
  return {
    sourceVersionId: source?.currentVersionId ?? undefined,
    manifestHash:
      source?.currentVersion?.manifestHash ?? source?.currentVersion?.contentHash ?? undefined,
    documentCount: documents.length,
    characterCount: documents.reduce((total, document) => total + document.content.length, 0),
    documents: documents.map((document) => ({
      documentKey: document.documentKey,
      canonicalUri: document.canonicalUri,
      contentHash: document.contentHash,
      etag: document.etag ?? undefined,
      upstreamUpdatedAt: document.upstreamUpdatedAt?.toISOString(),
    })),
  };
}

export async function stageSourceVersion(
  db: PrismaDatabase,
  source: IngestionSource,
  manifest: CanonicalManifest,
  producingRunId?: string,
): Promise<string> {
  // Registration and registry sync own settings. A slow fetch must not undo a later revocation.
  if (isHobbyProfile()) await ensureKnowledgeSourceRecord(db, source, true);
  else await ensureKnowledgeSource(db, source);
  const versionId = randomUUID();
  await db.knowledgeSourceVersion.create({
    data: {
      id: versionId,
      sourceId: source.id,
      contentHash: manifest.hash,
      manifestHash: manifest.hash,
      status: 'candidate',
      producingRunId,
      connectorVersion: `${source.connectorKind ?? defaultConnectorKind(source.kind)}-v1`,
      extractorVersion: 'registry-v1',
      sanitizerVersion: 'deterministic-v1',
      chunkerVersion,
      upstreamUpdatedAt: new Date(latestUpdatedAt(manifest.documents)),
      metadata: jsonValue({
        documentCount: manifest.documentCount,
        characterCount: manifest.characterCount,
        sourceKind: source.kind,
      }),
      documents: {
        create: manifest.documents.map((document) => ({
          documentKey: document.documentKey ?? document.source.id,
          canonicalUri: document.canonicalUri ?? document.source.uri,
          title: document.title,
          mediaType: document.mediaType ?? 'text/plain',
          contentHash: document.contentHash ?? '',
          content: document.text,
          upstreamUpdatedAt: new Date(document.updatedAt),
          etag: document.etag,
          accessScope: source.accessScope,
          metadata: jsonValue(document.metadata ?? {}),
        })),
      },
    },
  });
  return versionId;
}

export async function publishSourceVersion(
  db: PrismaDatabase,
  sourceId: string,
  sourceVersionId: string,
  validationSummary: Record<string, unknown>,
  runId?: string,
): Promise<void> {
  await withLockedSource(db, sourceId, (transaction) =>
    finalizeVersion(transaction, sourceId, sourceVersionId, validationSummary, {
      action: 'publish',
      runId,
    }),
  );
}

async function withLockedSource<T>(
  db: PrismaDatabase,
  sourceId: string,
  work: (transaction: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const execute = async (transaction: Prisma.TransactionClient) => {
    // Serialize changes to the active pointer, including publications from different runs.
    const rows = await transaction.$queryRaw<Array<{ id: string }>>`
      select id from knowledge_sources where id = ${sourceId} and enabled for update`;
    if (!rows.length) throw new Error(`Knowledge source ${sourceId} is missing or disabled.`);
    return work(transaction);
  };
  return '$transaction' in db ? db.$transaction(execute) : execute(db);
}

type VersionDecision =
  | { action: 'publish'; runId?: string }
  | { action: 'approve' | 'reject' | 'rollback'; runId: string };

async function finalizeVersion(
  transaction: Prisma.TransactionClient,
  sourceId: string,
  sourceVersionId: string,
  validationSummary: Record<string, unknown>,
  decision: VersionDecision,
): Promise<void> {
  const { action, runId } = decision;
  const review = action === 'approve' || action === 'reject';
  const now = new Date();
  const summary = jsonValue(validationSummary);
  const conflict = review
    ? `Ingestion run ${runId} does not have a reviewable candidate.`
    : `Source version ${sourceVersionId} is not eligible for ${action} on source ${sourceId}.`;
  if (runId) {
    // The preflight read can be stale. Approval and rejection consume the same pending decision.
    const completed = await transaction.ingestionRun.updateMany({
      where: {
        id: runId,
        sourceId,
        candidateVersionId: sourceVersionId,
        status: review ? 'requires_review' : 'running',
      },
      data: {
        status: action === 'reject' ? 'cancelled' : 'succeeded',
        validationSummary: summary,
        completedAt: now,
        leaseExpiresAt: null,
        heartbeatAt: now,
        updatedAt: now,
      },
    });
    if (completed.count !== 1) throw new Error(conflict);
  }

  // Only the explicit rollback path may reactivate a historical version.
  const changed = await transaction.knowledgeSourceVersion.updateMany({
    where: {
      id: sourceVersionId,
      sourceId,
      status: action === 'rollback' ? { in: ['published', 'superseded'] } : 'candidate',
    },
    data:
      action === 'reject'
        ? { status: 'rejected', rejectedAt: now, validationSummary: summary }
        : { status: 'published', publishedAt: now, rejectedAt: null, validationSummary: summary },
  });
  if (changed.count !== 1) throw new Error(conflict);
  if (action === 'reject') {
    await transaction.ingestionRunEvent.create({
      data: {
        runId,
        eventType: 'candidate_rejected',
        reasonCode: 'review_rejected',
        metadata: jsonValue({ reviewedBy: validationSummary.reviewedBy }),
      },
    });
    return;
  }

  await transaction.knowledgeSourceVersion.updateMany({
    where: { sourceId, id: { not: sourceVersionId }, status: 'published' },
    data: { status: 'superseded' },
  });
  await transaction.knowledgeSource.update({
    where: { id: sourceId },
    data: { currentVersionId: sourceVersionId, lastSuccessfulRunAt: now, updatedAt: now },
  });
  // Each rollback has its own synthetic run and outbox identity.
  const publicationEventId = runId
    ? `ingestion:${runId}:${sourceVersionId}`
    : `publication:${randomUUID()}`;
  await enqueueStaticRoadmapRefreshForPublication(transaction, {
    sourceId,
    sourceVersionId,
    publicationEventId,
    ingestionRunId: runId,
  });
  if (runId) {
    await transaction.ingestionRunEvent.create({
      data: {
        runId,
        eventType: 'version_published',
        outputHash: sourceVersionId,
        metadata: jsonValue({ ...validationSummary, publicationEventId }),
      },
    });
  }
}

export async function holdSourceVersionForReview(
  db: PrismaDatabase,
  sourceVersionId: string,
  validationSummary: Record<string, unknown>,
  runId?: string,
): Promise<void> {
  const now = new Date();
  await db.knowledgeSourceVersion.update({
    where: { id: sourceVersionId },
    data: { status: 'candidate', validationSummary: jsonValue(validationSummary) },
  });
  if (runId) {
    await db.ingestionRun.update({
      where: { id: runId },
      data: {
        status: 'requires_review',
        candidateVersionId: sourceVersionId,
        validationSummary: jsonValue(validationSummary),
        completedAt: now,
        leaseExpiresAt: null,
        updatedAt: now,
      },
    });
    await db.ingestionRunEvent.create({
      data: {
        runId,
        eventType: 'review_required',
        outputHash: sourceVersionId,
        metadata: jsonValue(validationSummary),
      },
    });
  }
}

export async function rejectSourceVersion(
  db: PrismaDatabase,
  sourceVersionId: string,
  validationSummary: Record<string, unknown>,
): Promise<void> {
  await db.knowledgeSourceVersion.update({
    where: { id: sourceVersionId },
    data: {
      status: 'rejected',
      rejectedAt: new Date(),
      validationSummary: jsonValue(validationSummary),
    },
  });
}

export async function reviewSourceVersion(
  db: PrismaDatabase,
  input: { runId: string; approve: boolean; reviewedBy: string },
): Promise<void> {
  const run = await db.ingestionRun.findUnique({
    where: { id: input.runId },
    select: {
      id: true,
      sourceId: true,
      status: true,
      candidateVersionId: true,
      validationSummary: true,
    },
  });
  if (!run || run.status !== 'requires_review' || !run.candidateVersionId) {
    throw new Error(`Ingestion run ${input.runId} does not have a reviewable candidate.`);
  }
  const summary = {
    ...record(run.validationSummary),
    reviewedBy: input.reviewedBy,
    reviewDecision: input.approve ? 'approved' : 'rejected',
    reviewedAt: new Date().toISOString(),
  };
  const { sourceId, candidateVersionId } = run;
  await withLockedSource(db, sourceId, (transaction) =>
    finalizeVersion(transaction, sourceId, candidateVersionId, summary, {
      action: input.approve ? 'approve' : 'reject',
      runId: run.id,
    }),
  );
}

export async function rollbackSourceVersion(
  db: PrismaDatabase,
  input: { sourceId: string; sourceVersionId: string; actor: string; embeddingProfile: string },
): Promise<string> {
  return withLockedSource(db, input.sourceId, async (transaction) => {
    const version = await transaction.knowledgeSourceVersion.findFirst({
      where: { id: input.sourceVersionId, sourceId: input.sourceId },
      select: { id: true, status: true, validationSummary: true },
    });
    if (!version || !['published', 'superseded'].includes(version.status)) {
      throw new Error(`Source version ${input.sourceVersionId} is not rollbackable.`);
    }
    const chunks = await transaction.knowledgeChunk.count({
      where: { sourceVersionId: version.id, embeddingProfile: input.embeddingProfile },
    });
    if (!chunks) {
      throw new Error(
        `Source version ${input.sourceVersionId} has no chunks for ${input.embeddingProfile}.`,
      );
    }
    const run = await transaction.ingestionRun.create({
      data: {
        sourceId: input.sourceId,
        triggerType: 'manual',
        triggerRef: `rollback:${input.sourceVersionId}`,
        requestedBy: input.actor,
        idempotencyKey: `rollback:${input.sourceId}:${input.sourceVersionId}:${randomUUID()}`,
        status: 'running',
        attempt: 1,
        startedAt: new Date(),
        candidateVersionId: input.sourceVersionId,
      },
      select: { id: true },
    });
    await transaction.ingestionRunEvent.create({
      data: {
        runId: run.id,
        eventType: 'rollback_requested',
        metadata: jsonValue({
          actor: input.actor,
          sourceVersionId: input.sourceVersionId,
          embeddingProfile: input.embeddingProfile,
        }),
      },
    });
    await finalizeVersion(
      transaction,
      input.sourceId,
      input.sourceVersionId,
      {
        ...record(version.validationSummary),
        rollback: true,
        rollbackActor: input.actor,
        rollbackAt: new Date().toISOString(),
      },
      { action: 'rollback', runId: run.id },
    );
    return run.id;
  });
}

// Compatibility helper retained for callers that only need a version identifier. New ingestion
// uses stageSourceVersion followed by explicit validation and publication.
export async function registerSourceVersion(
  db: PrismaDatabase,
  source: IngestionSource,
  documents: IngestionDocument[],
): Promise<string> {
  const { buildCanonicalManifest } = await import('./canonicalManifest');
  return stageSourceVersion(db, source, buildCanonicalManifest(documents));
}

function latestUpdatedAt(documents: IngestionDocument[]): string {
  return (
    documents
      .map((document) => document.updatedAt)
      .sort((left, right) => right.localeCompare(left))[0] ?? new Date().toISOString()
  );
}

function jsonValue(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
