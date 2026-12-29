import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { tsImport } from 'tsx/esm/api';

// Use the same TypeScript resolver as the actual registry, including its
// transitive imports, without installing a process-wide loader.
const { defaultConnectorKind, loadSourceRegistry } = await tsImport(
  '../apps/web/src/server/ragIngestion/sourceRegistry.ts',
  import.meta.url,
);

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const isDigest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function origin(source, connector) {
  const label = source.metadata?.provenance;
  if (connector === 'local_artifact') {
    return label === 'scripted' || label === 'manual' ? label : 'unclassified';
  }
  if (connector === 'manual_artifact') {
    return label === undefined || label === 'manual' ? 'manual' : 'unclassified';
  }
  return connector === defaultConnectorKind(source.kind) && label === undefined
    ? 'registeredCrawl'
    : 'unclassified';
}

// Same canonical key ordering and separators as buildCanonicalManifest, using stored hashes only.
function documentKeys(version, scope) {
  const { documents, validationSummary } = version;
  if (!Array.isArray(documents) || documents.length !== validationSummary.documentCount) return;
  const keys = new Set();
  for (const doc of documents) {
    if (
      doc?.sourceVersionId !== version.id ||
      doc.accessScope !== scope ||
      !nonempty(doc.documentKey) ||
      !isDigest(doc.contentHash) ||
      keys.has(doc.documentKey)
    )
      return;
    keys.add(doc.documentKey);
  }
  const manifest = documents
    .slice()
    .sort((a, b) => a.documentKey.localeCompare(b.documentKey))
    .map(({ documentKey, contentHash }) => documentKey + '\n' + contentHash)
    .join('\n\n');
  if (sha256(manifest) === version.manifestHash) return keys;
}

function indexComplete(source, version, keys, chunks, profile) {
  if (chunks.length !== version.validationSummary.chunkCount) return false;
  const ids = new Set();
  for (const chunk of chunks) {
    const meta = chunk.metadata;
    const id = meta?.logicalChunkId;
    if (
      !nonempty(id) ||
      ids.has(id) ||
      chunk.id !== version.id + ':' + id ||
      chunk.sourceVersionId !== version.id ||
      chunk.embeddingProfile !== profile ||
      meta.sourceVersionId !== version.id ||
      meta.embeddingProfile !== profile ||
      meta.rootSourceId !== source.id ||
      meta.accessScope !== source.accessScope ||
      meta.version !== version.manifestHash ||
      !keys.has(meta.documentKey) ||
      meta.provenance !== source.metadata?.provenance
    )
      return false;
    ids.add(id);
  }
  // RagIngestionService hashes sorted logical IDs without the physical version prefix.
  return sha256([...ids].sort().join('\n')) === version.validationSummary.chunkIdDigest;
}

function checkSource(source, connector, report, stored, chunks, profile) {
  if (!['indexed', 'unchanged'].includes(report.status)) return 'report_not_published';
  if (
    stored.enabled !== true ||
    stored.uri !== source.uri ||
    stored.accessScope !== source.accessScope ||
    stored.connectorKind !== connector
  )
    return 'source_mismatch';
  const version = stored.currentVersion;
  if (
    !nonempty(version?.id) ||
    version.id !== stored.currentVersionId ||
    version.sourceId !== source.id ||
    version.status !== 'published' ||
    version.connectorVersion !== connector + '-v1' ||
    version.id !== report.sourceVersionId ||
    !isDigest(version.manifestHash) ||
    version.manifestHash !== report.manifestHash
  )
    return 'version_mismatch';

  const summary = version.validationSummary;
  const requiresApproval =
    summary?.outcome === 'requires_review' ||
    source.publicationPolicy === 'manual_review' ||
    source.validation?.requireManualReview;
  if (
    summary?.complete !== true ||
    !['valid', 'requires_review'].includes(summary.outcome) ||
    ((requiresApproval || summary.reviewDecision !== undefined) &&
      summary.reviewDecision !== 'approved') ||
    summary.manifestHash !== version.manifestHash ||
    !positive(summary.documentCount) ||
    !positive(summary.characterCount) ||
    !positive(summary.chunkCount)
  )
    return 'validation_incomplete';
  if (
    report.documentCount !== summary.documentCount ||
    report.characterCount !== summary.characterCount ||
    report.chunkCount !== (report.status === 'unchanged' ? 0 : summary.chunkCount)
  )
    return 'count_mismatch';

  // A later unchanged run did not create the current version. Match its original producer.
  const runs = stored.ingestionRuns?.filter((run) => run.id === version.producingRunId);
  const run = runs?.[0];
  if (
    !nonempty(version.producingRunId) ||
    runs?.length !== 1 ||
    run.status !== 'succeeded' ||
    run.sourceId !== source.id ||
    run.candidateVersionId !== version.id ||
    run.validationSummary?.manifestHash !== version.manifestHash ||
    run.documentCount !== summary.documentCount ||
    run.characterCount !== summary.characterCount ||
    run.chunkCount !== summary.chunkCount
  )
    return 'run_mismatch';
  const keys = documentKeys(version, source.accessScope);
  if (!keys) return 'manifest_mismatch';
  if (!isDigest(summary.chunkIdDigest)) return 'index_unverified';
  if (!indexComplete(source, version, keys, chunks, profile)) return 'index_incomplete';
}

function group(rows, key) {
  if (!Array.isArray(rows) || rows.some((row) => !nonempty(row?.[key]))) {
    throw new Error('Invalid rows');
  }
  return Map.groupBy(rows, (row) => row[key]);
}

export function checkIngestion({ registry, reports, sources, chunks, profile }) {
  if (!nonempty(profile)) throw new Error('Missing profile');
  const registered = group(registry.sources, 'id');
  const byReport = group(reports, 'sourceId');
  const bySource = group(sources, 'id');
  const byChunk = group(chunks, 'sourceId');
  const origins = { registeredCrawl: 0, manual: 0, scripted: 0, unclassified: 0 };
  const verified = { indexed: 0, unchanged: 0, documents: 0, chunks: 0 };
  const issues = [];
  let enabled = 0;
  const seenVersions = new Set();
  const seenRuns = new Set();
  for (const [index, source] of registry.sources.entries()) {
    const { id } = source;
    const fail = (code) => issues.push({ row: index + 1, code });
    const report = byReport.get(id) ?? [];
    const stored = bySource.get(id) ?? [];
    const rows = byChunk.get(id) ?? [];
    const connector = source.connectorKind ?? defaultConnectorKind(source.kind);
    const type = origin(source, connector);
    if (source.enabled !== false) {
      enabled++;
      origins[type]++;
    }
    if (registered.get(id).length > 1) fail('duplicate_registry');
    else if (report.length > 1) fail('duplicate_report');
    else if (stored.length > 1) fail('duplicate_source');
    else if (source.enabled === false) {
      if (
        (report.length && report[0].status !== 'skipped') ||
        (stored.length && stored[0].enabled !== false) ||
        rows.length
      )
        fail('disabled_source');
    } else if (type === 'unclassified') fail('unknown_origin');
    else if (!report.length) fail('missing_report');
    else if (!stored.length) fail('missing_source');
    else {
      const issue = checkSource(source, connector, report[0], stored[0], rows, profile);
      if (issue) {
        fail(issue);
        continue;
      }
      const version = stored[0].currentVersion;
      if (seenVersions.has(version.id) || seenRuns.has(version.producingRunId)) {
        fail('duplicate_producer');
        continue;
      }
      seenVersions.add(version.id);
      seenRuns.add(version.producingRunId);
      verified[report[0].status]++;
      verified.documents += version.documents.length;
      verified.chunks += rows.length;
    }
  }
  if (!enabled) issues.push({ code: 'no_enabled_sources' });
  if (
    [byReport, bySource, byChunk].some((rows) => [...rows.keys()].some((id) => !registered.has(id)))
  ) {
    issues.push({ code: 'unexpected_source' });
  }
  return {
    ok: issues.length === 0,
    enabled,
    disabled: registry.sources.length - enabled,
    origins,
    verified,
    issues,
  };
}

async function main() {
  const { values } = parseArgs({
    options: Object.fromEntries(
      ['registry', 'reports', 'sources', 'chunks', 'profile'].map((key) => [
        key,
        { type: 'string' },
      ]),
    ),
  });
  const { registry, reports, sources, chunks, profile } = values;
  for (const path of [registry, reports, sources, chunks]) {
    if (
      !nonempty(path) ||
      /^[\\/]{2}/.test(path) ||
      path.replace(/^[a-z]:[\\/]/i, '').includes(':') ||
      !path.endsWith(path === reports ? '.jsonl' : '.json') ||
      !(await lstat(path)).isFile()
    ) {
      throw new Error('Expected local data file');
    }
  }
  return checkIngestion({
    registry: await loadSourceRegistry(registry),
    reports: (await readFile(reports, 'utf8'))
      .split(/\r?\n/)
      .filter(nonempty)
      .map((line) => JSON.parse(line)),
    sources: JSON.parse(await readFile(sources, 'utf8')),
    chunks: JSON.parse(await readFile(chunks, 'utf8')),
    profile,
  });
}

if (import.meta.main) {
  try {
    const result = await main();
    console.log(JSON.stringify(result));
    process.exitCode = result.ok ? 0 : 1;
  } catch {
    // Registry errors, JSON parser messages and filesystem errors may include private data.
    console.log(JSON.stringify({ ok: false, code: 'invalid_input' }));
    process.exitCode = 2;
  }
}
