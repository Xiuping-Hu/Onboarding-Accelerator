# When should a missing instruction trigger vector search?

The [fixed synthetic holdout](../scripts/rag-passage-holdout-fixture.ts) tests a failure mode
where a related local passage makes a question look answered. It includes shared titles,
nearby instructions and two-part questions. The experimental `focused` rule recovered
five missed passages in the top five compared with `onMissingPart`. It sent six more
questions to vector search but ran five fewer vector rankings. Some previously correct
answers moved down the list. The rule stays offline.

## Run and inspect

From the repository root with local dependencies and the generated Prisma client available,
run the [study](../scripts/rag-passage-holdout.ts) in PowerShell.

```powershell
$raw = .\node_modules\.bin\tsx.cmd --tsconfig scripts/tsconfig.json scripts/rag-passage-holdout.ts --check
if ($LASTEXITCODE -ne 0) { throw 'Passage holdout failed' }
$report = $raw | ConvertFrom-Json
$report.rows | Where-Object { $_.missAt5 } |
  Select-Object question,part,policy,localRank,rank,sameTitleRank,otherPartIn5,missAt5
$report.controls | ConvertTo-Json -Depth 6
$report.original.vsMissingPart | ConvertTo-Json
node --test --test-concurrency=1 scripts/rag-passage-holdout.test.mjs scripts/rag-passage-study.test.mjs scripts/rag-passage-export.test.mjs
```

The script accepts only the optional `--check` flag. A completed run prints one JSON object.
A failed regression check exits 1 with that flag. Bad arguments or a caught execution error
exit 2 without a partial report. The study uses local hash embeddings and two sequential,
disposable PGlite databases with the project's migrations. It requires no credentials or
external inputs. To reproduce the separate [four-policy baseline](rag-passage-study.md),
run `npm --silent run rag:study:passages -- --diagnose --check`.

## How the comparison works

Each policy sees the same local search plan, up to five candidates per query and the same
merger. The local subset shares physical passage IDs with published rows. Each required
instruction binds to exactly one visible passage by a unique body anchor. Only scoring
and diagnostics use these labels. Another section or a matching title never earns credit.

- `onMissingPart` runs the full vector plan if local results are empty or any explicit
  part of a compound request has no surviving local result after reranking.
- `always` runs every planned vector query.
- `focused` checks the top five local results. Each part needs a single body containing
  all its normalized retrieval concepts. These fixtures have a heading followed by one
  body paragraph. An uncovered single request sends the original query. For two parts,
  only uncovered planned subqueries run. Longer requests retain the full plan. The rule
  sees only the request and those local bodies.

The holdout has 17 public passages from ten manuals, including 11 local passages from
four manuals. Of 20 questions, 11 require one passage and seven require two. The
`original` block applies the same three rules in a fresh database to the original
16 questions with 15 public passages, nine local. Both sets include one restricted
passage outside the search scope. Each policy returned empty results for both the
restricted and the unsupported question in each set.

| Set      | Rule          | Questions using vectors | Uncached rankings | Cached rankings + rechecks | Exact passages at 1 / 3 / 5 | Both parts at 3 / 5 |
| -------- | ------------- | ----------------------: | ----------------: | -------------------------: | --------------------------: | ------------------: |
| Holdout  | onMissingPart |                       9 |                21 |                     14 + 7 |          13 / 18 / 18 of 25 |          4 / 4 of 7 |
| Holdout  | always        |                      20 |                47 |                    23 + 24 |          16 / 22 / 23 of 25 |          6 / 7 of 7 |
| Holdout  | focused       |                      15 |                16 |                      9 + 7 |          16 / 22 / 23 of 25 |          6 / 7 of 7 |
| Original | onMissingPart |                       9 |                21 |                     13 + 8 |          13 / 17 / 18 of 18 |          4 / 4 of 4 |
| Original | always        |                      16 |                36 |                    20 + 16 |          12 / 16 / 18 of 18 |          3 / 4 of 4 |
| Original | focused       |                      10 |                11 |                      7 + 4 |          13 / 17 / 18 of 18 |          4 / 4 of 4 |

Every policy ran 47 holdout or 36 original lexical queries. Each SQL vector ranking
used one query embedding. `cacheReplay` starts an empty cache per policy and dataset
with 128 entries and a 60-second TTL. It replays the same serial query sequence and
checks the full returned sources, including order and scores, against uncached results.
A hit still uses SQL to recheck evidence. `diagnosticCalls` counts the extra wide
searches and controls separately, 65 rankings on the holdout and 36 on the original.
These counts exclude publication and measure neither end-to-end latency nor billing.

## Which stage lost the passage?

`rows` reports one record per policy and required passage. `part` follows request order.
`rank` is the position after merging without the final cutoff. `copies` counts candidate
occurrences before merging. `sameTitleRank` identifies another title match in the top
five and `siblingRank` identifies a different passage in the same document. Neither
field alone establishes why the target was missed. `vectorQueries` repeats the
question's count for each part. Use `policies.*.calls` for totals.

| Probe         | Observation                      | Check that distinguishes the cause                                                                                                                                                |
| ------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| h12           | `missingIndex`                   | Before publication both the document key and the target instruction were absent. After publication the passage ranked first.                                                      |
| h03, h05      | `vectorSkipped`                  | A local result shared the title but served a different action. The skipped vector search retrieved the target and both alternative rules ranked it first.                         |
| h07, h08, h19 | `vectorSkipped`                  | The first two questions kept part one and lost part two. The last kept part two and lost part one. One focused subquery per question restored the missing target.                 |
| h13           | `candidateLimit`, then `ranking` | The five-candidate vector probe had zero target copies. Expanding each query to 17 yielded two copies but a final rank of six. The same pool missed at five and succeeded at six. |
| h11           | `belowThreshold`                 | A real vector rerun raised the score floor from 0 to 0.99. The original first-place target scored about 0.433 and dropped out.                                                    |
| h14           | `noMatch`                        | The authorized target remained absent even with the wider search. The question and instruction use different vocabulary.                                                          |

The publication, depth and score controls isolate vector retrieval and use fresh
queries. Their settings never change policy scores or application defaults. The wide
search validates each narrow result and supplies evidence for skipped branches.
A wider candidate pool alone cannot repair h13.

## Losses and limits

`vsMissingPart` and `vsAlways` pair the exact same question and passage across rules.
They count gains and losses separately. On the holdout, focused gained five and lost
zero at five versus `onMissingPart`, gained five and lost one at three, and gained six
and lost three at one. In h19 the second instruction fell from third to fourth.
Versus `always` it traded one first-place match for another despite identical totals.
On the original questions focused lost no top-five targets against either reference,
but q14 swapped first and second place relative to `onMissingPart`.

A body containing all the requested terms can still prohibit the action. The
[regression test](../scripts/rag-passage-holdout.test.mjs) preserves that negative
example outside the measured set. This small designed sample cannot establish safety
for general language, a representative traffic mix, external embeddings or production
response times. No production routing, score floor or window is changed.
