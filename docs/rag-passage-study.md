# Exact passage retrieval and vector fallback

Run the [offline study](../scripts/rag-passage-study.ts) from the repository root
with local dependencies and the generated Prisma client available.

```sh
npm --silent run rag:study:passages -- --check
node --test --test-concurrency=1 scripts/rag-passage-study.test.mjs
```

The study prints one JSON object with aggregate counts by default. Without `--check`, a completed run
exits 0. With `--check`, a failed regression check exits 1 and includes the counts.
An invalid argument or failed run exits 2 without a partial report.

Use [authorized exports](#review-an-authorized-local-export) to review a saved ranking.
Omitting `--stdin` runs the bundled synthetic comparison below.

## Results on the bundled synthetic questions

The four policies see the same 16 questions. Ten need a single passage and four
need two passages, for 18 required question and passage pairs. The other two
questions cover missing and restricted information. All four policies returned
empty results for both.

| Policy          | Questions sent to vector search | Query embeddings | SQL rankings | Exact passages found at 1 / 3 / 5, out of 18 | Both parts at 3 / 5, out of 4 |
| --------------- | ------------------------------: | ---------------: | -----------: | -------------------------------------------: | ----------------------------: |
| `localOnly`     |                               0 |                0 |            0 |                                   8 / 9 / 10 |                         1 / 1 |
| `onEmpty`       |                               7 |               15 |           15 |                                 13 / 15 / 16 |                         2 / 2 |
| `onMissingPart` |                               9 |               21 |           21 |                                 13 / 17 / 18 |                         4 / 4 |
| `always`        |                              16 |               36 |           36 |                                 12 / 16 / 18 |                         3 / 4 |

Checking each part sent two more questions to vector search than waiting for
an empty result. The six additional rankings recovered both missing references
by rank three. Compared with using vectors for every question, that policy
saved 15 of 36 embeddings and rankings while retaining all 18 references by
rank five. It can still accept an incorrect local match.

| Policy          | Questions with any exact hit at 1 / 3 / 5, out of 14 | Correct document but no correct passage at 1 / 3 / 5 |
| --------------- | ---------------------------------------------------: | ---------------------------------------------------: |
| `localOnly`     |                                            8 / 8 / 9 |                                            1 / 1 / 0 |
| `onEmpty`       |                                         13 / 13 / 14 |                                            1 / 1 / 0 |
| `onMissingPart` |                                         13 / 13 / 14 |                                            1 / 1 / 0 |
| `always`        |                                         12 / 13 / 14 |                                            2 / 1 / 0 |

Four sections in the office handbook share a heading about lost badges.
Reporting, blocking, recovering and replacing a badge require different
instructions. For a replacement request, lexical retrieval ranks the required
passage fourth. The first three passages would all receive credit under a
document-only check.

## How the comparison works

- The [vector fixture](../scripts/rag-evaluate-vector.ts) uses a temporary,
  migrated PGlite database over loopback. It publishes the study's own manuals
  through the [production chunker](../apps/web/src/server/ragIngestion/chunker.ts)
  and writer. The public index contains 15 passages from four manuals. One more
  passage from a restricted manual is visible only with an additional grant.
  Each search uses only public access.
- [Local text ranking](../apps/web/src/server/ragAdapters/textRetrieval.ts)
  searches nine passages from the office and remote work manuals. The
  [vector retriever](../apps/web/src/server/pgvectorKnowledgeBase.ts) can also
  search travel and equipment guidance. Its local hash embeddings, five-candidate
  limit, default minimum score and disabled cache stay fixed in all four modes.
  The study never changes application settings.
- The [query planner](../apps/web/src/server/retrievalQuery.ts) produces
  36 lexical lookups per policy. The [merger](../apps/web/src/server/sourceMerger.ts)
  takes the best five after deduplication. `localOnly` keeps that result.
  `onEmpty` adds vectors only for an empty result. `onMissingPart` also checks
  each explicit request against those five candidates using the same merger
  and adds vectors if a part has no qualifying candidate. `always` adds vectors
  to every question. Each trigger runs the original planned queries, then merges
  both candidate lists. This routing experiment lives entirely in the script.
- Reference phrases are matched to a unique authorized passage after ranking.
  Each match must resolve to the published version and logical chunk ID.
  Unknown IDs, duplicate IDs within a ranking or label set and ambiguous
  reference phrases fail the run. No expected answer determines routing.
- At each cutoff, `found` counts exact references, `hit` counts questions with
  at least one match, and `compoundComplete` requires all references for
  a multi-part question. `wrongSectionOnly` counts questions with a result in
  a required document but no required passage in that window.
- The runner counts actual query embedding calls and SQL vector rankings.
  The checks cover work counts, missing evidence, sibling sections, compound
  coverage and complete top-five recovery under the last two policies.

These are synthetic English examples with different corpus sizes for the two
retrievers. Local hash similarity includes lexical overlap. Changing local
coverage, embedding models or wording can change which policy performs best.
The counts exclude indexing, answer generation, runtime latency and billed
costs. The [threshold study](rag-threshold-study.md) separately varies the
minimum score on its own document-level fixtures.

## Trace exact passage misses

Add `--diagnose` for a question-by-question check of the same four runs.
The default report and policy call counts remain unchanged.

```sh
npx --no-install tsx --tsconfig scripts/tsconfig.json scripts/rag-passage-study.ts --diagnose --check
```

The optional `diagnostics.rows` array contains 72 rows, one per policy and
required question-passage pair. Questions use one-based fixture order, from
`q01` to `q16`. The two questions without references contribute only to the
existing empty-result counts. Passage aliases follow public document key and
chunk order, from `p01` to `p15`. Both aliases are local to these fixtures.
The report omits prompts, bodies, physical IDs, links and credentials.

- `copies` counts candidate occurrences of this physical ID before merging.
  `rank` gives its one-based position after reranking without the final cutoff.
  A missing passage has rank `null`. Every position inside five must agree with
  the actual five-result run.
- `siblingRank` is the first different physical ID from the same document.
  Another part of a compound question may legitimately need that sibling.
- `missAt5` is null for a hit. For a miss, the existing
  [threshold classifier](../scripts/rag-threshold-study.ts) receives the
  physical ID, authorized index, expanded candidates, limited candidates and
  final ranking. It separates `missingIndex`, `noMatch`, `candidateLimit`
  and `ranking`. These runs keep the score floor at zero, so they cannot
  demonstrate a `belowThreshold` loss. An unbound reference in the bundled
  index fails setup before scoring.
- `vectorSkipped` identifies a local miss where an unrequested vector query
  would have supplied the exact candidate within its normal limit. For a
  `ranking` loss, `detail` distinguishes `outsideWindow`, `filtered` and
  `duplicatePassage`. An ID rejected even in isolation is filtered. An ID
  accepted alone but absent after merging the untruncated pool was deduplicated.

In the measured run all 36 vector subqueries agreed with a fresh lookup and
the first five results of a wider lookup. These checks used 72 extra query
embeddings and SQL rankings, counted separately under `diagnostics.calls`.
Nine subqueries contained two different chunks from one document with equal
returned scores. Returned scores are capped, so an equal public score does
not establish an equal raw cosine score. The always-on vector results contained
47 extra occurrences of physical IDs across subqueries within the same question.
This checks one fixed published snapshot.

For `q02`, `p04` ranked fourth behind three siblings under all four policies.
For `q11`, the always-on run saw six copies each of `p01` and `p05` before
merging. Both instructions survived at ranks one and five. Eight local-only
misses and two empty-result-policy misses were attributable to skipped vector
search. The latter missed `q12` / `p11` and `q13` / `p09`. No actual
top-five loss in this run came from deduplication. Separate controlled
[regression cases](../scripts/rag-passage-study.test.mjs) exercise duplicate,
filtering, ordering, missing-index and candidate-limit classifications.

## Review an authorized local export

From the OA root, send one UTF-8 JSON array or one object per line on standard
input. The [export reader](../scripts/rag-passage-export.ts) inspects only the
supplied observations. It performs no retrieval, opens no database and writes no
report file. The command accepts no file path or URL. Use an authorized export
for a single audience, source revision and embedding profile per question.
Prefer local aliases and omit prose, paths and personal data. Keep the export,
its ordering and any mapping private. The reader cannot verify the origin or
completeness of an external snapshot.

This PowerShell example uses synthetic data and deliberately returns exit 1.
The first target ranks sixth beside a different passage with the same heading
and ordering score. The second is authorized but absent from a complete index.
The third is missing from a scoped snapshot with unknown coverage.

```powershell
@'
{"id":"one","unit":"passage","expectedIds":["f"],"rankedIds":["a","b","c","d","e","f"],"trace":{"passages":[{"id":"e","documentKey":"book","headingKey":"h","rankScore":0.8},{"id":"f","documentKey":"book","headingKey":"h","rankScore":0.8}]}}
{"id":"two","unit":"passage","expectedIds":["g"],"rankedIds":[],"indexedIds":[],"trace":{"indexComplete":true,"authorizedIds":["g"]}}
{"id":"three","unit":"passage","expectedIds":["h"],"rankedIds":[],"indexedIds":[]}
'@ | npm.cmd --silent run rag:study:passages -- --stdin --diagnose --check
```

To check a saved export from a shell with input redirection, run
`npm --silent run rag:study:passages -- --stdin --diagnose --check < authorized.jsonl`.
For PowerShell 7 use the following equivalent. Preserve UTF-8 when piping
non-ASCII aliases to native commands.

```powershell
Get-Content -LiteralPath ./authorized.jsonl -Raw -Encoding utf8 |
  npm.cmd --silent run rag:study:passages -- --stdin --diagnose --check
```

### Input and scope

- Each record needs a unique `id`, `expectedIds` and the actual `rankedIds` in
  returned order. An empty expectation means no evidence should be returned.
  An absent ranking is invalid. Supply a longer ordered list to establish
  positions below the first five. Repeated ranked IDs occupy separate slots.
- The JSON arrays from `rag:evaluate` and `rag:evaluate:vector` work directly.
  For a labeled JSONL case with an observed ranking attached, a comma-separated
  `metadata.expectedIds` can replace the array. Both representations must agree
  when supplied together. The reader ignores `input` and `expectedOutput`.
- Specify `unit` as `passage` only for version-bound physical chunks. Use
  `document` for document keys. Omitted units are counted as `unspecified`.
  The vector evaluator emits document keys. Its output cannot prove an exact
  chapter match. Keep each record's identifiers in a single namespace.
- Optional `indexedIds` lists visible entries. Every supplied candidate and
  result must belong to it. Never add another audience's inventory. Use
  `trace.restrictedIds` solely for explicit access decisions on expected IDs.
  A restricted target appearing in the visible data invalidates the batch.
- Input limits are 8 MiB, 5,000 questions, 32 references per question and
  20,000 references total. IDs must be nonempty, trimmed strings of at most
  512 characters. Each stage list accepts up to 20,000 IDs. Preserve original
  order when reconciling anonymous output with the input.

### Evidence for an attribution

All fields below live inside the optional `trace` object. Supply complete sets
for the stages you observed. Omit unknown stages. Every later set must be a
subset of earlier supplied sets. An empty array asserts that a stage produced
no results. The order is `indexedIds`, `wideIds`, `zeroIds`, `candidateIds`,
then `rankedIds`.

| `missAt5`              | Required observations                                                                                                                                                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `restricted`           | The target appears in `restrictedIds` and in no visible stage.                                                                                                                                                                         |
| `missingIndex`         | Independent approval in `authorizedIds`, `indexComplete: true` and absence from the supplied `indexedIds`.                                                                                                                             |
| `vectorSkipped`        | `vectorSearched: false`, no match in the executed branches' `wideIds` and a normal-limit match in `skippedVectorIds` from a separate authorized vector replay against the same snapshot.                                               |
| `noMatch`              | The visible index contains the target and the full zero-threshold candidate union `wideIds` excludes it. An explicitly skipped vector branch without a confirming replay remains inconclusive.                                         |
| `candidateLimit`       | The target occurs in `wideIds` and disappears in `zeroIds` after applying the per-query limit at zero threshold.                                                                                                                       |
| `belowThreshold`       | The target occurs in `zeroIds` and disappears from `candidateIds` when only the score threshold changes.                                                                                                                               |
| `ranking`              | A recorded position exceeds five, or a logged merge decision removed a candidate. `filteredIds` records rejections. `deduplicated` lists pairs such as `[{"id":"discarded","keptId":"retained"}]` with the retained ID in the ranking. |
| `insufficientEvidence` | The supplied observations do not establish why a reference disappeared. A missing ID in a top-five-only export cannot establish rank six or a deduplication decision.                                                                  |

Optional `trace.passages` entries contain `id`, `documentKey`, optional
`headingKey` and optional finite `rankScore`. Use opaque equality keys for
documents and headings. Supply the final comparison score only when observed.
The report shows `siblingRank` for the first other passage in that document and
`sameHeadingRank` for the first sibling with an equal heading. `tiedAt5`
compares an observed later score with the fifth score. A tie or shared heading
alone cannot explain a miss. Unknown comparisons remain null. Without document
metadata, `wrongSectionOnly` counts only confirmed cases and can undercount.

### Reading the export report

The top-level `at1`, `at3`, `at5`, `units` and `missesAt5` describe the supplied
rankings. The optional `--diagnose` adds `diagnostics.questions` for all cases and
`diagnostics.rows` for each expected ID. Question aliases follow input order.
In export mode, passage aliases restart at `p01` for each question and follow
expectation order. `repeatedAt5` counts repeated slots in the first five.
The output excludes input identifiers, paths, prose, scores and headings.

With `--check`, exit 1 flags any expected ID missing from the first five or
any result for a question with no expected evidence. A restricted label also
requires review of the reference set. Keep access rules unchanged. Invalid,
contradictory or empty input exits 2 without a partial report. Run
`node --test --test-concurrency=1 scripts/rag-passage-export.test.mjs` for the
offline regression cases.
