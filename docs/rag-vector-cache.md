# Vector retrieval cache

The chat, ask and workflow paths use `RagService`. When pgvector is enabled, each
`PgvectorKnowledgeBase` instance keeps a bounded, process-local LRU of ranked chunk
IDs, scores and revision tokens. A warm lookup saves a query embedding and a vector
ranking. It still reads authorized passages from PostgreSQL. The separate
[grounded answer cache](rag-answer-cache-replay.md) determines whether an answer
can be reused. A vector hit alone cannot establish a reduction in model calls or
tokens.

## Configuration

| Variable                | Default | Behavior                                                                                                                                    |
| ----------------------- | ------: | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `RAG_VECTOR_ENABLED`    | `false` | Enable pgvector after deploying the migrations and configuring `DATABASE_URL`.                                                              |
| `RAG_VECTOR_LIMIT`      |     `5` | Positive candidate limit per vector query. One user request can issue several queries.                                                      |
| `RAG_VECTOR_MIN_SCORE`  |     `0` | Inclusive threshold from 0 to 1. Scores must be positive and finite. The 0.99 cap after sorting means a threshold of 1 rejects all results. |
| `RAG_CACHE_MAX_ENTRIES` |   `128` | Integer from 0 to 4,096. Bounds stored entries and simultaneous tracked keys per instance.                                                  |
| `RAG_CACHE_TTL_MS`      | `60000` | Integer from 0 to 86,400,000 milliseconds. Hits preserve the original expiry.                                                               |

The [application container](../apps/web/src/server/bootstrap/appContainer.ts)
applies the two cache settings to separate vector and answer caches. Setting either
to zero disables both kinds of reuse in the application. Each vector entry has an
additional 64 KiB limit on serialized references. A restart clears local entries.

Use the [provider setup](../README.md#ai-providers) to select a 1,536-dimensional
embedding model. `EMBEDDING_PROVIDER` defaults to `openai`, with the default
profile `openai:text-embedding-3-small`. The development provider `local` uses
`local:hash-v1:1536`. Keep `EMBEDDING_PROFILE` unique to each embedding space
when overriding it. `RAG_ALLOWED_ACCESS_SCOPES` defaults to `all_users` and caps
the scopes that an account can receive. Adding a scope to the configuration
does not grant it to every account.

The lookup key hashes the embedding profile, limit, score threshold, sorted unique
access scopes and embedding input. Semantic providers receive the trimmed question.
The local hash provider receives unique significant terms and requires a whole-word
match in the document title, heading or passage. Repeated filler words and hash
collisions cannot establish a local match. Different server processes warm their own
caches. No question text, embedding, passage body or generated answer is stored in
the LRU.

## Publication and access

1. On a miss, the vector query checks both the source's live scope and the chunk
   scope. It reads enabled, current versions and obtains a revision fingerprint from
   authorized source headers in the same SQL snapshot. An explicit empty scope list
   stops all retrieval tools.
2. On a hit, PostgreSQL selects only the candidate IDs for the current profile,
   repeats the authorization checks and verifies the source fingerprint and each
   candidate's update time and PostgreSQL row version. A missing or changed row,
   publication, rollback, scope change or disabled source causes a fresh search.
   Concurrent readers can share the expensive search. Each reader verifies the
   currently accessible rows before receiving evidence.
3. Standalone legacy snapshots can still be searched. If their root is registered,
   its current access and publication policy applies. A child subsequently registered
   under its own ID cannot be read from its former root. Visible unversioned content
   bypasses reuse even if its score falls outside the top results. A candidate
   awaiting its first publication leaves other rankings reusable as long as that
   source exposes no unversioned rows to this audience and profile. Missing revision
   information, empty results and oversized reference lists also bypass reuse. If
   reading revision metadata fails, the fallback uses the same authorization rules.
   A failed database or provider call cannot return earlier evidence.
4. Source links check the database independently. A physical `rag:` chunk identity
   resolves only to that exact chunk. The source registry retains routing markers
   for indexed identities without retaining their passages.

Publish changes through the ingestion workflow. It stages a fresh version before
writing chunks, then switches `knowledge_sources.current_version_id` on publication.
Rollback points back to a previously published version. The pointer belongs to the
source across all profiles. A profile with no rows at the current version returns
no evidence for that source. A published header change can trigger a conservative
refresh even when the profile has no rows there.

Manual insertion, re-embedding or editing of an **unselected** chunk under an
unchanged version can affect ranking without changing the header or cached
candidates. For such maintenance, disable reuse in each process or publish a new
version. Warm reads check the indexed candidate IDs and probe for unversioned rows
using the existing `(source_id, source_version_id)` index. They never need to hash
every passage.

## Legacy snapshot rebuilds

The [snapshot command](../scripts/rag-reindex-snapshots.ts) in the README works
with the configured database. For a legacy root, `--dry-run` previews the work
without embedding or writing. The command reports `skipped_registered` if the root or any
child has a source registration, including a disabled or pending registration.
It reports `skipped_empty` when no indexable text remains. Skipped groups do not
call the embedding provider or change stored chunks.

For an eligible group, the writer checks registration again after embedding and
replaces unversioned rows for one root and embedding profile in one transaction.
Updates and cleanup both protect versioned rows, rows owned by another root and
children that now have their own registration. An ID conflict aborts the group,
including any earlier changes within it. Previously committed groups remain
intact. Use versioned ingestion for registered sources. If an older rebuild
removed published chunks, verify the passage count for the active profile and
version. An `unchanged` ingestion report alone does not prove recovery.

## Verification

From `apps/web` on Windows, run the following with the repository dependencies and
generated Prisma client present.

```powershell
..\..\node_modules\.bin\tsx.cmd --test src/server/pgvectorKnowledgeBase.test.ts src/server/pgvectorKnowledgeBase.integration.test.ts src/server/modules/rag/rag.service.test.ts src/server/ragIngestion/knowledgeChunkWriter.test.ts
```

The [retrieval tests](../apps/web/src/server/pgvectorKnowledgeBase.integration.test.ts)
use an in-memory PGlite PostgreSQL instance with pgvector, synthetic
documents and local embeddings or fixed vectors. They exercise the production SQL
without calling an external database or model. A 64-request cold burst must issue
one embedding and one vector ranking. A 32-request burst after publication must
perform one additional ranking and return the new version to every reader.
Measure production throughput separately on a representative deployment.

From the repository root, run `node --test scripts/rag-reindex-snapshots.test.mjs`.
The [snapshot test](../scripts/rag-reindex-snapshots.test.mjs) uses the migrated
temporary database to exercise two successive publications,
warm lookups, mixed profiles, ID conflicts, transaction rollback and registration
during embedding. It calls the rebuild logic with synthetic snapshots and a local
provider. It does not open the configured database.

### Repeatable local timing comparison

From the repository root, run the [benchmark](../scripts/rag-retrieval-benchmark.ts)
and its [regression tests](../scripts/rag-retrieval-benchmark.test.mjs).

```powershell
npm --silent run rag:benchmark:retrieval -- --check
node --test scripts/rag-retrieval-benchmark.test.mjs
```

For a direct Windows invocation, use
`.\node_modules\.bin\tsx.cmd --tsconfig scripts/tsconfig.json scripts/rag-retrieval-benchmark.ts --check`.
The command uses the same temporary database helper as the vector replay. It
accepts no connection settings or external fixtures and writes a single JSON
object to standard output. It saves no timing file.

One local run measured `PgvectorKnowledgeBase.retrieveWithStats` on a single
machine with Prisma, a two-connection pool and a freshly migrated PGlite instance.
The run used **128 passages** under one public version. It extended the nine
initial public fixture passages with 119 synthetic equipment guides. The query
was `virtual private network`, with `all_users` access, `local:hash-v1:1536`,
a candidate limit of five and the default score threshold. The direct baseline
set `maxEntries` to zero. The comparison used the default 128-entry cache and
60-second lifetime.

After three warm-up pairs, 24 sequential pairs alternated which mode ran first.
Both modes returned the same `network-setup` document on every measured request.
The table uses nearest-rank percentiles for each set of 24 elapsed times.

| Mode                        | p50     | p95     | Query embeddings | Vector rankings | Hit validations |
| --------------------------- | ------- | ------- | ---------------: | --------------: | --------------: |
| Reuse disabled              | 3.29 ms | 4.58 ms |               24 |              24 |               0 |
| Warm, authorization checked | 1.54 ms | 2.12 ms |                0 |               0 |              24 |

The output groups measured requests under `disabled` and `warm`. Each group
reports `byStatus`, `hitRate`, `calls` and `durationMs`. All 24 disabled requests
bypass the cache, so their hit rate is `null`. The warm group should report 24
hits and a hit rate of 1. Call counts come from the local embedding provider
and SQL operations observed during each request. They exclude corpus creation,
warm-up requests and an extra two-result search for `identity dashboard`.

`checks.matchingPairs` counts pairs with the expected physical chunk IDs, order
and identical positive finite scores. `checks.orderedProbe` verifies the separate
two-result search across disabled, cold and warm lookups. `checks.warmup` and
`checks.calls` check cache decisions and work performed per request. With
`--check`, any failed check prints the report with `passed: false` and exits
with code 1. Invalid arguments or execution failures exit with code 2 and produce
no partial report. CI checks results and operations without imposing speed limits.

The measured warm plan used `knowledge_chunks_pkey` for the candidate and
`knowledge_chunks_source_version_idx` for both legacy probes. It also read
authorized source headers. Plans and latency vary with corpus size, header count,
database statistics, hardware and workload. This one-query sample excludes
concurrent load, hosted embeddings, answer generation and application traffic.
The standard 14-question replay below uses a smaller corpus and checks correctness.
It does not generate the timing table or enforce a latency threshold.

## Reading aggregate logs

Pipe server JSONL into `npm --silent run rag:logs:report` from the repository root.
The [log report guide](rag-log-report.md) includes synthetic input and expected
output. Each `retrieval` event describes one tool step. Only completed
`vector_knowledge` steps enter `vectorCache.byStatus`, with `count` and elapsed
milliseconds at `p50`, `p95` and `p99` for each status.

| Status      | Meaning                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------- |
| `hit`       | A stored ranking passed authorization and version checks. Only this status sets `cacheHit` to true.                 |
| `miss`      | A new search produced a reusable ranking.                                                                           |
| `coalesced` | A concurrent request reused an in-flight search and validated the results independently.                            |
| `bypass`    | The lookup ran without reusable references. This includes disabled caching, unversioned evidence and empty results. |

`vectorCache.hitRate` is `hit / (hit + miss)`. `vectorCache.reuseRate` is
`(hit + coalesced) / eligible`, where `eligible = hit + miss + coalesced`.
Both rates exclude bypasses. A zero denominator yields `null`. Check bypass
counts and `retrieval.byTool.vector_knowledge` for failures, skipped steps,
empty results and mean scores. A high hit rate can coexist with many bypasses.
Use `answerCache` and `aiUsage` for answer reuse and recorded token usage.
Retrieval metrics omit question text, passages, IDs and access scopes.

## Offline evaluation against migrated PostgreSQL

The [README seed check](../README.md#offline-retrieval-check) uses five built-in
passages. For versioned vectors, run `npm --silent run rag:evaluate:vector` from
the repository root. To score the output in a sibling Integrated checkout, run
the pipeline below.

```powershell
npm --silent run rag:evaluate:vector | node ../AI-Evaluation-Platform-Integrated/scripts/evaluate-retrieval.mjs --check
```

The [vector runner](../scripts/rag-evaluate-vector.ts) applies the repository
migrations to a [temporary PGlite instance](../apps/web/src/server/testing/migratedDatabase.ts)
bound to loopback. It connects Prisma only to that instance, embeds the 11
[synthetic documents](../scripts/fixtures/onboarding-vector-documents.jsonl)
with the local 1,536-dimensional hash provider, and publishes them through the
normal version writer. Each edition exposes nine public passages plus one extra
passage for managers. The two badge-policy editions are mutually exclusive.
The runner closes its database at the end. It does not consult application or
test database URLs. Seed sources, web search, external embeddings and answer
generation are disabled.

Each [example](../scripts/fixtures/onboarding-vector.jsonl) runs twice. Both
rankings must agree and every positive repeat must include a validated cache hit.
The eligible index comes from published chunks visible to the example's audience.
The runner checks physical chunk IDs against that snapshot, then reports stable
document keys. Each fixture document represents one passage. Standard output
contains one JSON array with only `id`, `expectedIds`, `rankedIds` and `indexedIds`.

The 14 synthetic examples include two-part requests, equivalent terms, repeated
titles with different headings, the same payroll question under two permissions,
and a badge collection policy before and after publication. On this fixture the
reference run found 12 of 14 expected passages at rank one, all 14 in the top
three and five, and no results for both unsupported requests. The two multipart
questions each require two passages, so the maximum first-rank count is 12.
This measures retrieval on controlled material. Production quality, token costs
and latency require separate measurements.

Use `npm --silent run rag:evaluate:vector -- --stdin` for custom JSONL cases
against the same synthetic corpus. Include `id`, `input.question`, `expectedOutput`
and comma-separated `metadata.expectedIds`. Use an empty string for unsupported
questions. Optional `metadata.audience` accepts `all_users` or `managers`, and
`metadata.edition` accepts `initial` or `updated`. Defaults are `all_users` and
`initial`. The script tests passage retrieval. The expected answer text is kept
out of both the search query and the report.
