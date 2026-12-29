# Offline vector threshold study

The [study](../scripts/rag-threshold-study.ts) replays the 14 [synthetic vector questions](../scripts/fixtures/onboarding-vector.jsonl)
through `RagService` for each minimum score. It prints one JSON object with thresholds and
aggregate counts. No questions, answers, IDs, source text or per-user data appear in it.

## Reproduce from the OA root

Use the project's installed dependencies and generated Prisma client.

```sh
npx --no-install tsx --tsconfig scripts/tsconfig.json scripts/rag-threshold-study.ts
npx --no-install tsx --tsconfig scripts/tsconfig.json scripts/rag-threshold-study.ts --check
node --test --test-concurrency=2 scripts/rag-threshold-study.test.mjs
```

The [vector harness](../scripts/rag-evaluate-vector.ts) runs local migrations on temporary
in-memory PGlite with pgvector over loopback. It publishes the manager collection and the
initial and updated public editions. Each lookup uses the scenario's access scopes and
current edition, local hash embeddings, disabled web search and disabled seed retrieval.
The study supplies no external database or model connection and writes no runtime settings.

## Observations on the bundled fixtures

| Minimum score | Candidates | Threshold drops | Ranked | Hit@1 | Hit@3 | Hit@5 | Both sources@3 | Both sources@5 | Empty when unsupported | Expected docs@5 |
| ------------: | ---------: | --------------: | -----: | ----: | ----: | ----: | -------------: | -------------: | ---------------------: | --------------: |
|             0 |         21 |               0 |     17 |    12 |    12 |    12 |              2 |              2 |                      2 |              14 |
|           0.4 |         18 |               3 |     17 |    12 |    12 |    12 |              2 |              2 |                      2 |              14 |
|           0.5 |         15 |               6 |     15 |    12 |    12 |    12 |              2 |              2 |                      2 |              14 |
|           0.6 |         14 |               7 |     14 |    12 |    12 |    12 |              1 |              1 |                      2 |              13 |
|          0.75 |         13 |               8 |     13 |    12 |    12 |    12 |              1 |              1 |                      2 |              13 |
|           0.9 |         11 |              10 |     11 |    11 |    11 |    11 |              0 |              0 |                      2 |              11 |
|          0.99 |         11 |              10 |     11 |    11 |    11 |    11 |              0 |              0 |                      2 |              11 |
|             1 |          0 |              21 |      0 |     0 |     0 |     0 |              0 |              0 |                      2 |               0 |

At 0.6 the first hit still covered all 12 supported questions, but one compound question
lost a required document. All missed expected documents in these runs were below the
threshold. There were zero index, matching, candidate-limit or final ranking misses.
These 14 examples cannot establish a production threshold. The local score combines
nonnegative cosine similarity with a word overlap bonus and caps it at 0.99. Other
embedding providers and collections need separate evaluation. This study does not
measure answer quality or select a fallback strategy.

## How to read the counts

- `hitAt1`, `hitAt3` and `hitAt5` count supported questions with any expected document
  inside the final window. `withEvidence` is 12. `compoundAt3` and `compoundAt5`
  require every expected document for each of the two multi-document questions.
- `noEvidenceEmpty` counts the two unsupported questions that returned no ranked
  evidence, including one restricted by access scope. A retrieval failure aborts the run.
- Counts of documents use distinct question/document pairs. Subqueries may each return
  up to five chunks. `candidates` counts their combined documents before reranking.
  `ranked` counts the final results, deduplicated in order. `foundAt5` counts expected
  documents within the first five, out of 14 across the 12 supported questions.
- A separate threshold-zero run sets the per-subquery limit to the number of visible
  chunks. `limitDrops` counts matches lost when returning to five at zero.
  `thresholdDrops` counts additional candidate losses at the tested score.
  Both include non-reference documents. An entry surviving any subquery still counts.

Each missing expected document is counted once under `missesAt5`, at the earliest
stage that lost it. The authorized index comes from published chunks in the current
embedding profile and is independent of the labels. Each returned chunk must match
that index. Labels enter scoring only after retrieval.

| Field            | Meaning                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------- |
| `missingIndex`   | Absent from the current authorized index. This says nothing about other audiences or old editions.         |
| `noMatch`        | Indexed but absent from the wide, zero-threshold candidate union. Local matching requires lexical overlap. |
| `candidateLimit` | Present in the wide union but absent with five candidates per subquery at zero.                            |
| `belowThreshold` | Present at zero with the same limit but dropped at the tested minimum score.                               |
| `ranking`        | Remained a candidate but the final merge, filtering or ordering left it outside the top five.              |

## Exit codes

A completed measurement exits 0. With `--check`, a failed baseline or endpoint check
exits 1 with the same count report. `defaultMatchesZero` compares a separate run using
the vector constructor defaults with explicit limit 5 and score 0, including candidate
scores and final document order. All 14 must agree. At zero all supported questions
must hit first, both compound questions must be complete by rank three and all 14
expected documents must appear by rank five. At one all candidates must disappear
through score filtering. Both endpoints must return empty results for both unsupported
questions. The grid, fixture counts, visible reference coverage and miss accounting
must stay complete throughout. Intermediate scores may reduce retrieval quality.

Invalid arguments, inconsistent candidate scores, failed retrieval or out-of-scope
results exit 2 without a partial report. Every threshold runs an independent vector
retriever. Comparing scores against the zero baseline checks consistency after the run.
