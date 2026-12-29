# Offline answer cache replay

Run the following from the Onboarding Accelerator repository root with the
workspace dependencies and generated Prisma client present.

```powershell
npm --silent run rag:evaluate:cache -- --check
```

The command compares two requests per scenario through `AskService`. The baseline
disables the vector and answer caches. The second run uses the production
`PgvectorKnowledgeBase`, `GroundedAnswerCache` and `SourceLinkService`. Both use the
same freshly migrated PGlite database, loopback socket, local embeddings and
[synthetic vector fixtures](rag-vector-cache.md). The replay adds a manager-only
mentoring passage to separate permission checks from sensitive prompt handling.
No production database, web search, provider endpoint or API key is used.

## What the checks cover

| ID  | Scenario                                                                         | Expected answer cache events |
| --- | -------------------------------------------------------------------------------- | ---------------------------- |
| c01 | Repeat a public question                                                         | Miss, hit                    |
| c02 | Ask the same question as another account                                         | Miss, hit                    |
| c03 | Change the first account's permissions while keeping the public question         | Miss, hit                    |
| c04 | Read a passage available only to managers                                        | Miss, hit                    |
| c05 | Revoke that permission and retry the same question. The old link must also fail. | Two bypasses                 |
| c06 | Ask a sensitive question with authorized evidence                                | Two bypasses                 |
| c07 | Ask an unsupported question                                                      | Two bypasses                 |
| c08 | Cite distinct instructions for both parts of a question                          | Miss, hit                    |
| c09 | Read a policy before publication                                                 | Miss, hit                    |
| c10 | Publish a replacement, repeat the question and reject the old link               | Miss, hit                    |
| c11 | Advance the injected answer cache clock to the expiry boundary                   | Miss, hit                    |
| c12 | Start two identical requests together                                            | Miss, coalesced              |

The deterministic provider quotes the final paragraph of the top passage, or
the top two passages for a two-part question. It has no access to the expected
answers or labels. The concurrency check holds the first generation until both
requests enter the cache, with a five-second timeout. The test uses at most two
simultaneous requests. It exercises duplicate suppression without measuring
production latency.

## Reading the report

The default JSON object contains a `summary` and one row per scenario. Each row compares
answer content, citation segments, live source IDs and links, and checks usage
returned by the service against provider calls and recorded usage. The report
contains fixed case IDs, cache states, pass flags and counters. It omits user
identities, permissions, questions, answers, document IDs and URLs.

In the reference run, each configuration received 24 requests and all 12
scenarios passed. The local provider ran 24 times with the caches disabled and
15 times with them enabled. This avoided 9 calls, or 37.5%. The local estimate
fell from 1,230 to 697 tokens in the December 26 replay. The exact figures can change
with the passages selected for a prompt. `usageBasis` is `local_estimate` because
`estimateTokenCount` measures the question, supplied excerpts and local output.
These counts do not measure provider billing, embedding costs or real-model
answer quality.

With `--check`, a mismatch prints the redacted report and exits with code 1.
Invalid input or an execution failure exits with code 2 and produces no partial
report. Without `--check`, inspect the row flags for mismatches. To test revised
labels, add `--stdin` and supply the full
[vector case file](../scripts/fixtures/onboarding-vector.jsonl) as JSONL. The
scenario IDs and permission changes remain fixed. The negative regression test
changes a required document label to confirm the gate detects an incorrect match.

## Score the same requests with Integrated

Use the combined mode to collect the OA checks and the SDK inputs in a single
PGlite run. This mode accepts only the bundled synthetic fixtures.

```powershell
$json = npm --silent run rag:evaluate:cache -- --with-exchange --check
if ($LASTEXITCODE -ne 0) { throw 'OA answer cache check failed' }
$report = $json | ConvertFrom-Json
```

| Mode              | Top-level JSON fields                                      | Custom JSONL via `--stdin` |
| ----------------- | ---------------------------------------------------------- | -------------------------- |
| Default           | `summary`, `rows`                                          | Yes                        |
| `--exchange`      | `cold`, `warm`                                             | Yes                        |
| `--with-exchange` | `summary`, `rows`, `exchange` containing `cold` and `warm` | No                         |

The two exchange flags are mutually exclusive. All modes support `--check` and
retain the same exit codes. Check the OA exit code even when the SDK accepts the
data. Its comparison of citations cannot detect a broken link or duplicate usage.

Pass the two arrays from `report.exchange` to the Integrated SDK's
`evaluateCache(cold, warm)` function. For `--exchange`, pass the top-level arrays
directly. Each side contains 24 `RetrievalCase` objects in the same order. `cold`
covers both requests with caching disabled. `warm` covers both requests with
caching enabled, including misses, hits, bypasses and concurrent reuse.

- `id` is the fixed scenario ID plus the one-based request position, from
  `c01-1` through `c12-2`. Concurrent calls retain their submission order.
- `rankedIds` follows the returned citation segments and their source IDs in
  order, including repetitions. Each ID resolves through the reply's own sources
  to a synthetic document key. An uncited answer yields an empty array.
- `expectedIds` comes from the scenario labels. Unknown custom labels receive
  distinct aliases such as `missing:1` shared across both arrays for this run.
  No raw custom label, physical chunk ID, question, answer, identity or URL is
  needed for scoring.

The bundled replay produced 24 consistent pairs. Every side also passed the
SDK's exact citation check, including the four requests with no expected
evidence. Consistency alone can hide an identical error on both sides.
This fixture does not establish the historical 21.9% matching improvement.

Run the local regressions with `node --test --test-concurrency=1 scripts/rag-evaluate-cache.test.mjs`.
