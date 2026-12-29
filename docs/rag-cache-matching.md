# OA 298, 302, 335 and 342 · Cache decision replay

**Keep the production answer key unchanged.** The synthetic controls each made one more correct decision overall. They also reused answers for distinct equipment codes. Counting generations alone would hide those errors.

## Repeat the local study

Run from the repository root with the existing dependencies and generated Prisma client.

```powershell
.\node_modules\.bin\tsx.cmd --tsconfig scripts/tsconfig.json scripts/rag-cache-matching.ts --check
node --test --test-concurrency=1 scripts/rag-cache-matching.test.mjs
```

The [study](../scripts/rag-cache-matching.ts) publishes three synthetic documents across two audiences in a temporary migrated PGlite database, then replaces one published edition for the last pair. All connections use the fixture's loopback endpoint. Embeddings use the local hash profile. The deterministic answer provider extracts a cited paragraph or returns an unsupported answer. External search, adapters, the seed library and memory are disabled.

Every pair starts with fresh caches for each method. Each method runs the same warm request and probe through [AskService](../apps/web/src/server/modules/ask/ask.service.ts), [RagService](../apps/web/src/server/modules/rag/rag.service.ts) and [GroundedAnswerCache](../apps/web/src/server/modules/assistant/answerCache.ts). Calls run serially within the cache lifetime. Only the prompt copied into the two experimental answer cache lookups changes. The provider and retrieval receive the original question. Both controls retain the production owner, scope, source, version and eligibility checks for these fixtures.

- `exact` uses the current production key and the complete request.
- `spacing` is a synthetic control that trims and collapses whitespace in the cache copy.
- `folded` adds lowercasing to that synthetic control.

The controls represent hypothetical policies. No previous production release is simulated. The [eviction study](agent-cache-selection.md) covers capacity and locality. The [answer replay](rag-answer-cache-replay.md) covers cold and warm responses, concurrency and usage.

## Read the synthetic report

A pair's label records whether the probe may reuse the earlier answer. Labels are fixed before replay. Two different questions can elicit the same extract from this provider even when reuse is unsafe. The labels measure reuse decisions and do not grade natural language answers.

| Method            | Correct hits | Correct misses | False hits | Missed matches | Correct decisions | Generations | Estimated tokens |
| ----------------- | -----------: | -------------: | ---------: | -------------: | ----------------: | ----------: | ---------------: |
| Current exact key |            3 |             12 |          0 |              6 |           15 / 21 |          44 |            4,806 |
| Spacing control   |            5 |             11 |          1 |              4 |           16 / 21 |          41 |            4,455 |
| Folded control    |            6 |             10 |          2 |              3 |           16 / 21 |          39 |            4,227 |

Of 24 probes, nine allow reuse and twelve require a miss. Two bypass the answer cache after a private source becomes inaccessible or a sensitive question is asked. One has no grants and is denied before retrieval. These three probes are outside the 21 scored decisions. `warmBypass` separately records the sensitive warm request.

Generation and usage totals cover all 48 requests per method. Every authorized request other than an answer hit invokes the provider once, including both kinds of bypass. The replay checks reported usage against provider calls and usage logs. Token estimates cover local prompt, supplied excerpts and output only. Embedding work, provider billing and latency are outside this measurement.

- Both repeated requests and the reordered, duplicated scope list hit the exact key. Spacing recovers two benign variants but conflates a quoted code with a second internal space. Folding recovers one further variant and conflates case-sensitive codes. All three miss the punctuation, paraphrase and acronym variants.
- Negations, changed audience, timing or quantity, a different owner, changed grants and a published replacement all trigger answer misses. The final probe also verifies a new physical passage and changed answer.
- `rows[].vectorSteps` lists the probe's vector decisions in plan order. Cached retrieval can be shared by two owners with identical grants while their answers remain isolated. After a grant or version change, the first vector search misses and a later subquery may reuse the fresh result.
- Each method records 94 vector steps across warm requests and probes, including 60 hits, 32 misses and two bypasses. Every ordered result is compared with a cache-disabled [pgvector lookup](../apps/web/src/server/pgvectorKnowledgeBase.ts) under the same grants. These reference reads are excluded from the counters. The check establishes cache consistency with local retrieval. It cannot establish relevance against business documents.

Synthetic `--check` verifies fixture behavior, including the deliberate unsafe controls. A passing study does not authorize either experiment for production.

## Check an authorized paired export

Use an approved, de-identified local export when comparing two measured versions. Supply one JSON array or one JSON object per line in UTF-8. The command reads standard input only. A minimal example of the shape follows.

```json
{ "id": "p1", "expectedHit": true, "baseline": "miss", "current": "hit" }
```

```powershell
Get-Content -LiteralPath .\paired.jsonl -Raw -Encoding UTF8 | .\node_modules\.bin\tsx.cmd --tsconfig scripts/tsconfig.json scripts/rag-cache-matching.ts --stdin --check
```

Use a unique opaque pair ID and one independently assigned boolean label. Both outcomes must be `hit` or `miss` for the same probe. Fix the evaluation population, eligibility rule, evidence snapshots and cache warm-up procedure before exporting. Record bypasses, denials and missing probes separately. Keep the version mapping, pairing audit and label provenance with the authorized data owner. Do not submit prompts, source text, paths, user identifiers or secrets. The limit is 50,000 pairs and 8 MiB. Extra fields, repeated IDs, incomplete decisions and empty input fail validation.

This mode performs arithmetic only. It opens no fixture database, runs no provider and prints only aggregate JSON. `accuracy` is correct hits plus correct misses divided by all eligible pairs. Precision uses all predicted hits as denominator and recall uses all expected hits. Undefined ratios return `null`. `improved` and `regressed` count individual decisions that changed correctness.

### Interpreting a reported 21.9% increase

Let `D` be current correct decisions minus baseline correct decisions and `N` the number of eligible pairs. The absolute accuracy difference is `100 × D / N` percentage points. The relative increase is `100 × D / baselineCorrect` percent, undefined for a zero baseline. `roundsTo21_9` checks both independently at one decimal place.

The [arithmetic tests](../scripts/rag-cache-matching.test.mjs) illustrate the distinction. Moving from 20 to 27 correct out of 32 adds 21.875 percentage points and raises accuracy by 35% relative. Moving from 32 to 39 correct out of 40 adds 17.5 points and raises accuracy by 21.875% relative. These invented counts cannot substantiate a historical result. That requires the original metric definition, paired decisions and labels for the two identified versions.

For paired data, `--check` exits 1 if the current version has any false hits or any previously correct decision regresses, even when total accuracy improves. The arithmetic comparison with 21.9 is descriptive and never a pass criterion. Both modes report valid results on stdout. Invalid input, unknown flags or a failed replay exit 2 with a generic error and no partial report.
