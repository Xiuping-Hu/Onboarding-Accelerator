# Offline ingestion provenance

From the repository root with Node 24.2+ and the installed dependencies, run the synthetic checks with no credentials, service or database.

```powershell
node --test --test-concurrency=1 scripts/ingestion-provenance.test.mjs
```

The tests use OA's canonical manifest builder, chunker and candidate validator. The passing fixture has two registered crawls, one manual source, one scripted artifact and one disabled entry. Three indexed reports and one unchanged report account for eight documents and eight indexed chunks. Replacing a logical chunk ID while keeping the row count produces `index_incomplete`. Changing the producer's manifest produces `run_mismatch`.

## Check an existing local capture

Use trusted, approved UTF-8 files for the same set of sources. Keep these inputs private and outside version control. The command reads only the four supplied local data files. It never follows registry URIs or artifact paths, launches a producer, contacts Graph or writes an index.

```powershell
node scripts/ingestion-provenance.mjs --registry offline/registry.json --reports offline/reports.jsonl --sources offline/sources.json --chunks offline/chunks.json --profile local:synthetic
```

Use the actual embedding profile for the capture. For a filtered ingestion, scope all four files to that selection.

- `registry.json` uses the existing [source registry](../apps/web/src/server/ragIngestion/sourceRegistry.ts) and its defaults. Supply only approved entries. Keep the original IDs, URIs, scopes, connector settings and provenance markers.
- `reports.jsonl` contains the [rag:ingest](../scripts/rag-ingest.ts) JSON report lines, one per enabled source, without npm banners. Disabled sources may be omitted or skipped. Worker summaries and dry runs lack publication evidence.
- `sources.json` and `chunks.json` are JSON arrays from an existing, consistent snapshot of [Prisma records](../prisma/schema.prisma). Keep the fields below. Chunk rows must cover the current version and requested profile only. Omit text, excerpts, vectors, credentials and unrelated metadata.

| Record or nested field             | Fields to retain                                                                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KnowledgeSource`                  | `id, uri, enabled, accessScope, connectorKind, currentVersionId, currentVersion, ingestionRuns`                                                      |
| `currentVersion`                   | `id, sourceId, status, connectorVersion, manifestHash, producingRunId, validationSummary, documents`                                                 |
| `currentVersion.validationSummary` | `complete, outcome, reviewDecision` when present, `manifestHash, documentCount, characterCount, chunkCount, chunkIdDigest`                           |
| `currentVersion.documents[]`       | `sourceVersionId, documentKey, contentHash, accessScope`                                                                                             |
| `ingestionRuns[]`                  | Include the producing run with `id, sourceId, status, candidateVersionId, documentCount, characterCount, chunkCount, validationSummary.manifestHash` |
| `KnowledgeChunk`                   | `id, sourceId, sourceVersionId, embeddingProfile, metadata`                                                                                          |
| `KnowledgeChunk.metadata`          | `rootSourceId, sourceVersionId, logicalChunkId, embeddingProfile, version, documentKey, accessScope` and `provenance` if supplied                    |

## Reading the result

The registry identifies authorized sources for this check. The checker cannot independently attest upstream access or the producer's identity. A manual trigger can start any supported connector.

| Registry setting                                                                               | Origin                                |
| ---------------------------------------------------------------------------------------------- | ------------------------------------- |
| Website using `http_website`, or SharePoint page/folder using `sharepoint`, including defaults | `registeredCrawl`                     |
| `manual_artifact` or `local_artifact` with explicit `metadata.provenance` of `manual`          | `manual`                              |
| `local_artifact` with `"metadata": {"provenance": "scripted"}`                                 | `scripted`, an already generated file |

The optional marker uses existing primitive metadata and must agree with the stored chunks. Unmarked local files and conflicting labels fail as `unknown_origin`. An old file name or schedule cannot establish its origin.

Exit **0** requires at least one enabled source and complete evidence for every enabled entry. Exit **1** reports inconsistent evidence. `issues[].row` is the one-based registry position when known. Fix the first reported problem per source and rerun. Exit **2** returns `invalid_input` for invalid options, unreadable files or malformed input. Output contains only counts, positions, fixed codes and a success flag.

- `verified` counts only fully checked sources. An `unchanged` report has zero new chunks and still needs the complete published index. Reused embeddings can make the producer's embedding count smaller than the index.
- The checker binds the report to the published pointer and verifies the original successful producing run for that version, including after review or rollback. Reports lack a shared batch ID. The check cannot prove that multiple reports came from one invocation or identify a later unchanged run.
- The document manifest is recomputed from stored keys and hashes. The index digest uses sorted logical IDs as in [RagIngestionService](../apps/web/src/server/ragIngestion/ingestionService.ts). A count-only legacy version returns `index_unverified`. Offline evidence cannot establish current database freshness, verify document bodies or test vector search quality.
