# Offline RAG log report

Run `node scripts/rag-log-report.mjs` from the repository root. It reads UTF-8 JSONL from
standard input until EOF and writes one JSON object to standard output. The optional
`--stdin` flag has the same behavior. It accepts no file paths and needs only Node.js.
It never loads application configuration, connects to a service or writes a log file.

## Try a synthetic sample

Run this in PowerShell. The sample omits identifiers and timestamps because the report
only needs the measurement fields.

```powershell
@'
{"type":"retrieval","tool":"vector_knowledge","status":"completed","cacheStatus":"miss","cacheHit":false,"sourceCount":1,"similarityScores":[0.8],"durationMs":40}
{"type":"retrieval","tool":"vector_knowledge","status":"completed","cacheStatus":"coalesced","cacheHit":false,"sourceCount":1,"similarityScores":[0.8],"durationMs":12}
{"type":"retrieval","tool":"vector_knowledge","status":"completed","cacheStatus":"hit","cacheHit":true,"sourceCount":1,"similarityScores":[0.8],"durationMs":3}
{"type":"answer_cache","operation":"ask","cacheStatus":"hit","status":"completed","durationMs":1,"retrieval":{"durationMs":15,"vectorCacheStatus":"mixed"}}
{"type":"answer_cache","operation":"chat","cacheStatus":"bypass"}
{"type":"ai_usage","operation":"chat","usage":{"model":"example","inputTokens":80,"outputTokens":20,"totalTokens":100}}
{"type":"ai_failure","operation":"ask","stage":"provider_timeout"}
'@ | node scripts/rag-log-report.mjs --stdin
```

Expect seven accepted lines. Retrieval p50 is 12 ms and p95 is 40 ms. The vector cache
hit rate is 50% and two of three eligible retrieval steps reused work. The answer cache
has one `ask` hit and one `chat` bypass, so its hit rate is 100% overall and undefined
for `chat`. The paired `ask` entry measured 15 ms of retrieval and 1 ms of answer
composition. The older `chat` entry has no timing. One usage event reports 100 tokens
and one failure records a provider timeout.

## Read the report

The input defines the reporting window. Each nonblank line counts once, including any
duplicates. Use comparable windows and operation mixes when comparing baselines.

| JSON field                                               | Interpretation                                                                                                                                                                                                                     |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lines`                                                  | `total` equals `accepted` + `ignored` + `unknown` + `malformed`. Inspect the last two counts before interpreting a baseline.                                                                                                       |
| `retrieval` and `retrieval.byTool`                       | Step counts for `completed`, `failed` and `skipped`. Attempts are completed plus failed steps. `failureRate` is failures divided by attempts. `durationMs` covers attempts, including zero milliseconds.                           |
| `sourceCount`, `emptyResults`, `scoreCount`, `meanScore` | Completed steps only. Count returned sources before merging, steps with zero sources, and individual recorded scores. Average only the available scores. Different tools can use different scoring scales.                         |
| `vectorCache.byStatus`                                   | Counts and latency percentiles in milliseconds for completed `vector_knowledge` steps, grouped by `hit`, `miss`, `coalesced` and `bypass`.                                                                                         |
| `vectorCache.hitRate`                                    | `hit / (hit + miss)`. Only `hit` sets `cacheHit` to true.                                                                                                                                                                          |
| `vectorCache.reuseRate`                                  | `(hit + coalesced) / eligible`, where `eligible = hit + miss + coalesced`. A coalesced step reused concurrent work. Bypasses contribute to neither rate.                                                                           |
| `answerCache` and `answerCache.byOperation`              | Counts of `answer_cache` decisions overall and for `ask` and `chat`. `events` includes bypasses. `byStatus` counts all four statuses. The same hit and reuse formulas apply independently to these counts.                         |
| `aiFailures`                                             | Counts of `ai_failure` events by fixed pipeline stage and operation. A pipeline failure can occur after usage was logged. Keep these counts separate from failed retrieval steps.                                                  |
| `aiUsage` and `aiUsage.byOperation`                      | Count of `ai_usage` events and sums of the recorded `usage.inputTokens`, `outputTokens` and `totalTokens`. `meanTotalTokens` divides recorded total tokens by usage events. Both AI sections group operations by `ask` and `chat`. |

Each percentile uses the value at one-based rank `ceil(p × count / 100)` in numeric order
for p50, p95 and p99. Rates are fractions. Empty groups have zero counts, with `null`
for undefined rates, means and percentiles. Token sums are `null` until a usage event is
present. An explicitly logged zero remains zero.

## Compare retrieval and answer times

[Ask](../apps/web/src/server/modules/ask/ask.service.ts) and
[Chat](../apps/web/src/server/modules/chat/chat.service.ts) measure elapsed time around
the entire retrieval call. This includes parallel steps, subqueries and merging. The
server passes just the rounded milliseconds and vector cache category to the answer
cache. On completion the application logs both stages in one private `answer_cache`
event. No identifier or fingerprint links the stages. The report ignores event IDs,
request headers, timestamps and line proximity. Standalone `retrieval` records
continue to count individual steps independently.

Read `answerCache.timing` overall, by operation (`byOperation.ask` or
`byOperation.chat`) or by answer cache decision (`byStatus.hit`, `miss`,
`coalesced` or `bypass`).

- `durationMs` measures answer composition from cache lookup through reuse or
  generation and validation. Each caller includes its own wait for concurrent work.
  `completed` includes a normal unsupported response. `failed` includes rejected
  work and explicit failed answers. Both outcomes contribute timing samples.
- `paired` counts answers with both measurements. Compare `pairedDurationMs`
  with `retrievalDurationMs` for that same population. For instance,
  `answerCache.timing.byStatus.hit.retrievalDurationMs.p95` measures retrieval
  before an answer hit. Each question contributes once even with several subqueries.
- `byVectorStatus` counts the vector outcomes within those pairs. A common
  `hit`, `miss`, `coalesced`, `bypass` or `failed` value applies once.
  Different outcomes yield `mixed`. A trace with no attempted vector step gives
  `none`, and an unavailable trace or decision gives `unknown`.
- `unpaired` counts answer events without retrieval timing, including `untimed`
  legacy decisions. These still contribute to the existing cache rates. An
  isolated duration with no status or retrieval object is ignored as a legacy extra. Timed
  records require both `status` and `durationMs`. An optional `retrieval` object
  must contain a valid `durationMs` and `vectorCacheStatus`. Partial measurements
  invalidate the entire line.

Retrieval failures that stop the pipeline before composition produce no answer
cache decision. A later source-link check or delivery can fail after composition
succeeds. Keep AI failures separate. These intervals exclude work between the two
stages and subsequent delivery. Adding percentiles cannot recover HTTP latency.

## Input quality and privacy

The accepted shapes follow [LogService](../apps/web/src/server/logService.ts),
[RagService](../apps/web/src/server/modules/rag/rag.service.ts),
[the vector cache](../apps/web/src/server/pgvectorRetrievalCache.ts),
[the answer cache](../apps/web/src/server/modules/assistant/answerCache.ts) and
[AI failure stages](../apps/web/src/server/core/errors/aiFailure.ts).
Use one raw JSON object per line without console prefixes. The public recent-events list
omits retrieval, answer cache and AI failure events.

- Well-formed `request` and `error` events count as ignored. Requests require a method,
  path, status code and duration. Errors require a string message. Unrecognized event
  types count as unknown.
- Invalid JSON, missing or invalid types, unsupported enum values in measured events,
  contradictory cache flags and invalid measurements count as malformed. The entire
  affected line is excluded. Duration, source and token counts must be nonnegative safe
  integers. Each retrieval needs a `similarityScores` array with at most one finite score
  per source. Lines that would overflow a count, token sum or score sum are excluded.
  Bad lines do not stop the report. Invalid CLI arguments exit nonzero.
- Only fixed groups and numeric aggregates leave the process. It discards raw lines,
  questions, identities, paths, messages, model names, keys and extra fields. Keep even
  aggregate reports private when samples are small. The report retains numeric durations
  and per-step score sums in memory. It sorts these values before aggregation so a
  different line order gives the same percentiles and mean scores. Mean scores are
  rounded to 15 decimal places.

The report never joins cache events to usage or AI failure records. These measurements
cannot establish per-answer token savings, answer quality or reference passage recall.
Missing telemetry also limits coverage.

## Compare matching groups across two windows

Use `node scripts/rag-log-report.mjs --compare` or
`npm run --silent rag:logs:report -- --compare`. The default single-window report
remains unchanged. Add one `comparison_window` header before each block of existing
JSONL events on standard input. These two headers belong to the offline comparison
only. No change to the application logger is required.

### Try two synthetic windows

```powershell
@'
{"type":"comparison_window","window":"baseline","cohort":"sample","configuration":"local","usageBasis":"estimated"}
{"type":"answer_cache","operation":"ask","cacheStatus":"miss","status":"completed","durationMs":80,"retrieval":{"durationMs":15,"vectorCacheStatus":"hit"}}
{"type":"ai_usage","operation":"ask","usage":{"model":"local-estimate","inputTokens":30,"outputTokens":10,"totalTokens":40}}
{"type":"comparison_window","window":"current","cohort":"sample","configuration":"local","usageBasis":"estimated"}
{"type":"answer_cache","operation":"ask","cacheStatus":"miss","status":"completed","durationMs":70,"retrieval":{"durationMs":12,"vectorCacheStatus":"hit"}}
{"type":"answer_cache","operation":"ask","cacheStatus":"hit","status":"completed","durationMs":0,"retrieval":{"durationMs":5,"vectorCacheStatus":"hit"}}
{"type":"ai_usage","operation":"ask","usage":{"model":"local-estimate","inputTokens":25,"outputTokens":10,"totalTokens":35}}
'@ | node scripts/rag-log-report.mjs --compare
```

For the completed `ask` miss with a vector hit, retrieval moves from 15 to 12 ms
and answer composition from 80 to 70 ms. Each side has one sample, so both p50
and p95 change by −3 and −10 ms respectively. The extra answer hit has a measured
zero composition time and no matching baseline, so both of its deltas are `null`.
The independent per-event estimate moves from 40 to 35 tokens. With one sample
per side these changes demonstrate the arithmetic only.

### Prepare an authorized export

Keep each window's original event lines in one block. Use de-identified local
events and avoid including raw queries, passages, account identifiers or paths.
The blocks can arrive in either order. Set `window` once to `baseline` and once
to `current`. Supply short opaque labels for the following two checks. Each label
allows 1–64 ASCII letters, digits, underscores or hyphens.

- Use equal `cohort` labels only when the evaluation population and sampling method
  match. Keep the scope mix, reference versions and warm-up procedure comparable.
- Use equal `configuration` labels only when the controlled settings match. Include
  the embedding profile, model, cache limits and retrieval settings in that review.
  The CLI compares declared labels. It cannot reconstruct them from application logs.
- Set `usageBasis` to `estimated`, `reported` or `unknown` for each block. Use
  `reported` only for a verified provider telemetry export. The report has no
  invoice, price or payment data. Keep mixed or unverified origins `unknown`.

A missing or changed cohort or configuration label and any malformed or unknown
event block all deltas. Check top-level `blockedBy` before interpreting the counts.
Invalid headers, additional header fields, duplicate windows, events before a header
and blocks with no accepted measurements exit nonzero without a partial report.
Labels, raw model names and extra event fields are never emitted.

### Read the comparison

Every `delta` uses current minus baseline. Time groups include event counts and
sample counts with p50, p95 and p99. A missing side or interval gives a null delta.
Deltas compare two distributions. They do not pair individual users or requests.

- `answers` groups by operation, answer cache decision, completion status and vector
  outcome. `retrievalMs` measures the complete retrieval call. `compositionMs` measures
  cache lookup through answer completion, including validation. `unpaired` identifies
  missing retrieval timing. Legacy decisions are `untimed`.
- `generationPath` describes [what the cache does](../apps/web/src/server/modules/assistant/answerCache.ts).
  A miss or bypass requests generation, a hit reuses an answer, and a coalesced caller
  waits for existing work. Legacy records get `unknown`. No event isolates provider
  generation time or proves how many network calls succeeded. Never substitute zero
  for those missing measurements.
- `steps` groups standalone retrieval events by tool, cache decision and status.
  Skipped steps have zero timing samples. Failed steps and failed answer compositions
  are compared only with their own status. Each window also retains its independent
  `aiFailures` stage counts. No join uses line order, request IDs or timestamps.
- `usage.ask` and `usage.chat` compare mean recorded tokens per usage event. Each
  window shows event counts and token totals. No usage event gives null totals and
  cannot establish that a provider was never called. A recorded zero stays zero.
  Unknown or changed usage basis, incomplete model evidence and a local estimate
  labeled as reported usage suppress the usage delta. Mixed or changed model names
  within an operation also suppress that operation's answer timing deltas.
  Standalone retrieval steps have no operation or model key.

Check sample sizes and missing groups even when `blockedBy` is empty. This comparison
cannot verify that the cohort labels are accurate, convert estimates to charges,
or establish that caching caused a measured change.

## Reproduce the file log baseline

With the workspace dependencies installed, run the three suites from the repository root.

```sh
node --test --test-concurrency=1 scripts/rag-log-report.test.mjs scripts/rag-log-baseline.test.mjs scripts/rag-log-comparison.test.mjs
```

The [file integration test](../scripts/rag-log-baseline.test.mjs) uses the app's
`FileLogService` to write synthetic events in a fresh temporary directory, runs the CLI
on the resulting JSONL, then removes the file and directory. It compares the entire
report with a reverse-order replay and checks usage against `FileLogService.summarize()`.
Another fixture exercises two Ask calls and one Chat call with the real retrieval
and answer cache code, synthetic vector results and a local answer provider. It
checks three paired measurements, including a mixed vector outcome on a cold answer.
Both fixtures replay reversed copies as comparison windows and verify zero deltas
where measurements exist. The [comparison suite](../scripts/rag-log-comparison.test.mjs)
also exercises drift, failure segregation, invalid headers and redaction.

| Synthetic input                    | Expected baseline                                                                                                                                                |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Three vector steps                 | Hit rate 1/2, reuse rate 2/3, p50 9 ms, p95 40 ms and mean score 0.8                                                                                             |
| Four answer cache decisions        | Hit rate 1/3 and reuse rate 2/4                                                                                                                                  |
| Two recorded usage events          | 18 tokens for `ask` and 25 for `chat`, totaling 27 input and 16 output tokens                                                                                    |
| Separate denial and failure sample | HTTP 401, HTTP 403 and a generic error are ignored. One failed retrieval and one AI failure are counted separately. No cache lookup or usage sample is inferred. |

The token counts come from the app's local `estimateTokenCount` on synthetic text.
They describe this fixture only and carry no billing information. The separate
[cache evaluation](../scripts/rag-evaluate-cache.ts) compares provider calls with and
without caching. This test checks the logging boundary without running that database
fixture or exercising authentication.
