# Offline answer cache pressure check

From the repository root with workspace dependencies installed, run the check and its CLI tests.

```sh
npm exec --offline -- tsx --tsconfig scripts/tsconfig.json scripts/rag-cache-pressure.ts --check
node --test --test-concurrency=1 scripts/rag-cache-pressure.test.mjs
```

The CLI requires exactly `--check`. It prints one JSON summary with counts, timings and
pass flags. Exit code 0 means all checks passed. Exit code 1 indicates a failed check in
the summary. Exit code 2 indicates invalid arguments or an execution error. Diagnostics
omit argument values and fixture content.

## What runs

Eight waves each launch 64 concurrent calls through a single [AskService](../apps/web/src/server/modules/ask/ask.service.ts)
and [GroundedAnswerCache](../apps/web/src/server/modules/assistant/answerCache.ts).
Every request retrieves the same synthetic passage under the same scopes. The local
provider quotes the passage and yields one event-loop turn before finishing so concurrent
callers can join a pending generation. Only the cache clock is simulated.

| Wave                | Expected behavior                                                                                             | Provider calls | Usage records |
| ------------------- | ------------------------------------------------------------------------------------------------------------- | -------------: | ------------: |
| `cold`              | One miss, 63 callers join the pending answer                                                                  |              1 |             1 |
| `warm`              | All 64 requests hit the saved answer                                                                          |              0 |             0 |
| `isolated`          | Two new identities alternate. Each group of 32 generates once and logs its own usage                          |              2 |             2 |
| `expired`           | At the exact TTL boundary the original identity needs a fresh answer                                          |              1 |             1 |
| `updated`           | Changing only the source version forces another generation                                                    |              1 |             1 |
| `failed`            | A new version triggers one rejected generation. All 64 callers receive the failure response without citations |              1 |             0 |
| `recovered`         | The same key succeeds on retry                                                                                |              1 |             1 |
| `warmAfterRecovery` | All 64 requests hit the recovered answer                                                                      |              0 |             0 |

The expected totals are **512 requests, 7 provider calls and 6 usage records**.
The current [question](../scripts/fixtures/onboarding-vector.jsonl) and
[passage](../scripts/fixtures/onboarding-vector-documents.jsonl) yield 42 estimated
tokens per successful generation, or 252 in total. The check compares each generation's
input, output and total token counts with both returned usage and logged usage. A hit or
coalesced response carries no new usage. The 64 expected failures count affected calls
to the service, all from one rejected provider call.

Each wave reports `byStatus` and nearest-rank `durationMs.p50` and `durationMs.p95` for
the full `ask` calls. Timing varies by machine and never determines pass or fail.
This single-process exercise uses no database, network, credentials or paid provider.
For evidence checks against a temporary index see [cache replay](../scripts/rag-evaluate-cache.ts).
For vector search timings see [retrieval benchmark](../scripts/rag-retrieval-benchmark.ts).
