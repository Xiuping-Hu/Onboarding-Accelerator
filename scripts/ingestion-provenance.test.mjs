import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';
import { checkIngestion } from './ingestion-provenance.mjs';

const unregister = register();
const { buildCanonicalManifest } =
  await import('../apps/web/src/server/ragIngestion/canonicalManifest.ts');
const { chunkDocument } = await import('../apps/web/src/server/ragIngestion/chunker.ts');
const { validateCandidate } =
  await import('../apps/web/src/server/ragIngestion/candidateValidator.ts');
unregister();

const profile = 'local:synthetic';
const marker = 'private-fixture';
const script = fileURLToPath(new URL('./ingestion-provenance.mjs', import.meta.url));

function sample() {
  const registry = { sources: [] };
  const reports = [];
  const sources = [];
  const chunks = [];
  for (const [kind, connector, provenance] of [
    ['website', 'http_website'],
    ['sharepoint_page', 'sharepoint'],
    ['transcript', 'manual_artifact'],
    ['document', 'local_artifact', 'scripted'],
  ]) {
    const id = marker + '-' + kind;
    const source = {
      id,
      kind,
      owner: marker,
      accessScope: 'all_users',
      uri: 'https://example.invalid/' + id,
      ...(connector.endsWith('_artifact') && { connectorKind: connector, path: id + '.txt' }),
      ...(provenance && { metadata: { provenance } }),
    };
    registry.sources.push(source);
    const manifest = buildCanonicalManifest(
      ['first', 'second'].map((documentKey) => ({
        source,
        documentKey,
        text: marker + documentKey,
        title: marker,
        updatedAt: '2026-01-01',
      })),
    );
    const logical = manifest.documents.flatMap((document) => chunkDocument(document));
    const { summary } = validateCandidate(
      source,
      manifest,
      logical,
      { documentCount: 0, characterCount: 0 },
      true,
    );
    summary.chunkIdDigest = createHash('sha256')
      .update(
        logical
          .map(({ id }) => id)
          .sort()
          .join('\n'),
      )
      .digest('hex');
    const { documentCount, characterCount, chunkCount } = summary;
    const sourceVersionId = 'version-' + kind;
    const producingRunId = 'run-' + kind;
    reports.push({
      sourceId: id,
      status: 'indexed',
      sourceVersionId,
      manifestHash: manifest.hash,
      documentCount,
      characterCount,
      chunkCount,
      warnings: [marker],
    });
    sources.push({
      id,
      uri: source.uri,
      connectorKind: connector,
      accessScope: source.accessScope,
      enabled: true,
      currentVersionId: sourceVersionId,
      currentVersion: {
        id: sourceVersionId,
        sourceId: id,
        status: 'published',
        manifestHash: manifest.hash,
        connectorVersion: connector + '-v1',
        producingRunId,
        validationSummary: summary,
        documents: manifest.documents
          .map(({ documentKey, contentHash }) => ({
            sourceVersionId,
            documentKey,
            contentHash,
            accessScope: source.accessScope,
          }))
          .reverse(),
      },
      ingestionRuns: [
        {
          id: producingRunId,
          sourceId: id,
          status: 'succeeded',
          candidateVersionId: sourceVersionId,
          validationSummary: { manifestHash: manifest.hash },
          documentCount,
          characterCount,
          chunkCount,
          embeddingCount: 0,
        },
      ],
    });
    for (const chunk of logical) {
      chunks.push({
        id: sourceVersionId + ':' + chunk.id,
        sourceId: id,
        sourceVersionId,
        embeddingProfile: profile,
        metadata: {
          ...chunk.metadata,
          sourceVersionId,
          embeddingProfile: profile,
          logicalChunkId: chunk.id,
        },
      });
    }
  }
  Object.assign(reports[1], { status: 'unchanged', chunkCount: 0 });
  Object.assign(sources[1].currentVersion.validationSummary, {
    outcome: 'requires_review',
    reviewDecision: 'approved',
  });
  registry.sources.push({ ...registry.sources[0], id: 'disabled', enabled: false });
  reports.push({ sourceId: 'disabled', status: 'skipped', chunkCount: 0, warnings: [] });
  return { registry, reports, sources, chunks: chunks.reverse(), profile };
}

function run(t, { profile, ...data }, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), marker));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const options = { profile };
  for (const [name, rows] of Object.entries(data)) {
    const lines = name === 'reports';
    options[name] = join(directory, name + (lines ? '.jsonl' : '.json'));
    writeFileSync(
      options[name],
      lines ? rows.map((row) => JSON.stringify(row)).join('\r\n') + '\r\n' : JSON.stringify(rows),
    );
  }
  const args = Object.entries({ ...options, ...overrides }).flatMap(([key, value]) => [
    '--' + key,
    value,
  ]);
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /private-fixture|example\.invalid|all_users|local:synthetic/);
  return { status: result.status, output: JSON.parse(result.stdout) };
}

test('verifies approved crawls, manual input and pre-generated artifacts, including an unchanged index', (t) => {
  const { status, output } = run(t, sample());
  assert.equal(status, 0);
  assert.deepEqual(output, {
    ok: true,
    enabled: 4,
    disabled: 1,
    origins: { registeredCrawl: 2, manual: 1, scripted: 1, unclassified: 0 },
    verified: { indexed: 3, unchanged: 1, documents: 8, chunks: 8 },
    issues: [],
  });
});

test('identifies missing, duplicate and unregistered rows without printing their contents', (t) => {
  const data = sample();
  data.sources.shift();
  data.reports.splice(1, 1);
  data.reports.push(data.reports[1], { sourceId: marker });
  const { status, output } = run(t, data);
  assert.equal(status, 1);
  assert.deepEqual(output.issues.map(({ code }) => code).sort(), [
    'duplicate_report',
    'missing_report',
    'missing_source',
    'unexpected_source',
  ]);
  assert.equal(output.verified.indexed, 1);
});

test('refuses to infer scripted provenance from a file or from the trigger', (t) => {
  const data = sample();
  delete data.registry.sources[3].metadata;
  data.registry.sources[3].allowedTriggers = ['manual', 'scheduled'];
  data.registry.sources[2].metadata = { provenance: 'scripted' };
  const { status, output } = run(t, data);
  assert.equal(status, 1);
  assert.equal(output.origins.unclassified, 2);
  assert.deepEqual(output.issues, [
    { row: 3, code: 'unknown_origin' },
    { row: 4, code: 'unknown_origin' },
  ]);
});

for (const [name, mutate, code] of [
  [
    'stale report',
    (d) => {
      d.reports[0].sourceVersionId = 'old';
    },
    'version_mismatch',
  ],
  [
    'moved pointer',
    (d) => {
      d.sources[0].currentVersionId = 'other';
    },
    'version_mismatch',
  ],
  [
    'swapped producing run',
    (d) => {
      d.sources[0].currentVersion.producingRunId = 'other';
    },
    'run_mismatch',
  ],
  [
    'run for a different version',
    (d) => {
      d.sources[0].ingestionRuns[0].candidateVersionId = 'old';
    },
    'run_mismatch',
  ],
  [
    'failed run',
    (d) => {
      d.sources[0].ingestionRuns[0].status = 'failed';
    },
    'run_mismatch',
  ],
  [
    'different producer manifest',
    (d) => {
      d.sources[0].ingestionRuns[0].validationSummary.manifestHash = '0'.repeat(64);
    },
    'run_mismatch',
  ],
  [
    'different registered URI',
    (d) => {
      d.sources[0].uri += '/moved';
    },
    'source_mismatch',
  ],
  [
    'scope drift',
    (d) => {
      d.sources[0].accessScope = marker;
    },
    'source_mismatch',
  ],
  [
    'wrong report count',
    (d) => {
      d.reports[0].documentCount++;
    },
    'count_mismatch',
  ],
  [
    'unapproved publication',
    (d) => {
      delete d.sources[1].currentVersion.validationSummary.reviewDecision;
    },
    'validation_incomplete',
  ],
  [
    'incomplete crawl',
    (d) => {
      d.sources[0].currentVersion.validationSummary.complete = false;
    },
    'validation_incomplete',
  ],
  [
    'missing document',
    (d) => {
      d.sources[0].currentVersion.documents.pop();
    },
    'manifest_mismatch',
  ],
  [
    'replaced document',
    (d) => {
      d.sources[0].currentVersion.documents[0].contentHash = '0'.repeat(64);
    },
    'manifest_mismatch',
  ],
  [
    'missing unchanged chunk',
    (d) => {
      d.chunks.splice(4, 1);
    },
    'index_incomplete',
  ],
  [
    'equal count but wrong logical ID',
    (d) => {
      const row = d.chunks[0];
      row.metadata.logicalChunkId = 'swapped';
      row.id = row.sourceVersionId + ':swapped';
    },
    'index_incomplete',
  ],
  [
    'wrong profile',
    (d) => {
      d.chunks[0].embeddingProfile = 'other';
    },
    'index_incomplete',
  ],
  [
    'chunk from another batch',
    (d) => {
      d.chunks[0].sourceVersionId = 'old';
    },
    'index_incomplete',
  ],
  [
    'lost scripted marker',
    (d) => {
      delete d.chunks[0].metadata.provenance;
    },
    'index_incomplete',
  ],
  [
    'count-only version',
    (d) => {
      delete d.sources[0].currentVersion.validationSummary.chunkIdDigest;
    },
    'index_unverified',
  ],
  ...['skipped', 'requires_review', 'dry_run', 'failed'].map((status) => [
    status,
    (d) => {
      Object.assign(d.reports[0], { status, error: marker });
    },
    'report_not_published',
  ]),
]) {
  test('detects ' + name, () => {
    const data = sample();
    mutate(data);
    const output = checkIngestion(data);
    assert.equal(output.ok, false);
    assert.doesNotMatch(
      JSON.stringify(output),
      /private-fixture|example\.invalid|all_users|local:synthetic/,
    );
    assert.deepEqual(
      output.issues.map((issue) => issue.code),
      [code],
    );
    assert.equal(output.verified.documents, 6);
  });
}

test('empty or disabled-only registries cannot certify a completed import', () => {
  for (const sources of [[], sample().registry.sources.slice(-1)]) {
    const output = checkIngestion({
      registry: { sources },
      reports: [],
      sources: [],
      chunks: [],
      profile,
    });
    assert.equal(output.ok, false);
    assert.deepEqual(output.issues, [{ code: 'no_enabled_sources' }]);
  }
});

test('rejects unsafe input paths and malformed registry with fixed diagnostics', (t) => {
  const data = sample();
  delete data.registry.sources[0].owner;
  for (const overrides of [
    {},
    { registry: 'https://example.invalid/private-fixture.json' },
    { reports: marker + '.mjs' },
  ]) {
    assert.deepEqual(run(t, data, overrides), {
      status: 2,
      output: { ok: false, code: 'invalid_input' },
    });
  }
});
