# OA 325 and 328 · Recovery against published evidence

Run the [integration test](../scripts/rag-recovery-golden.test.mjs) from the repository root with the workspace dependencies and generated Prisma client available.

```sh
node --test --test-concurrency=1 --test-reporter=spec scripts/rag-recovery-golden.test.mjs
```

The test uses a temporary migrated PGlite database on loopback with one Prisma connection and one Mastra connection. No Next service, configured database, model API or business export is required. The scorecard appears as a JSON diagnostic after all assertions pass. It contains scenario labels, counts and outcomes only.

## What the test checks

The existing [budget comparison](../scripts/rag-recovery-budgets.mjs) runs [eleven fault schedules](../scripts/rag-recovery-cases.ts) through the real workflow service with in-memory sessions, audit records and Mastra storage. The default worker imports the unchanged contract. The strict and lenient workers override the retry constant in their own module loaders. Their synthetic retriever and answer provider isolate the effect of retry budgets.

This integration test uses the unchanged default budget of two retries. It combines the [14 vector questions](../scripts/fixtures/onboarding-vector.jsonl) with their [synthetic documents](../scripts/fixtures/onboarding-vector-documents.jsonl), the [publication and visibility helpers](../scripts/rag-evaluate-vector.ts), local embeddings, pgvector and the real retrieval service. The [local extractive provider](../scripts/rag-answer-replay.ts) sees the ranked passages and question. Expected document keys are used only for scoring.

Each expected document has one physical passage in its published edition. The test resolves those keys against the permitted index, checks the first five results and verifies exact cited IDs. It closes both pools, reconnects and checks the saved Prisma result, extracted text, Mastra application state and a single terminal audit event. This verifies readback in the same temporary database. It does not test a server restart, provider quality or historical accuracy.

## Read the scorecard

The fourteen unmodified cases are grouped under `golden`. Twelve require one or more passages and two require no citations. Together they expect fourteen passages, including two questions with two targets each. Six navigation prompts take the map route first. This database has no published map, so these cases must record one plan correction and recover through grounded retrieval. The six other answerable cases should finish on the first pass.

The seven `challenges` reuse existing questions. Their expected results are separate from the fourteen original cases.

| Injected condition   | Expected result                                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `transient`          | After two failed attempts the third request returns both target passages.                                                           |
| `outage`             | The same two passages are available but all three attempts fail. Retry exhaustion leaves no citation.                               |
| `revoke`             | A membership is withdrawn after the first attempt. Retry has no private evidence and returns unsupported.                           |
| `restore`            | A membership becomes valid after the first attempt. Retry retrieves and cites the newly visible passage.                            |
| `missing_source`     | The expected source is disabled before retrieval. A context gap stops the workflow before generation.                               |
| `source_withdrawal`  | A source is disabled after the first attempt with unchanged grants. The next attempt must omit its passages and finish unsupported. |
| `source_replacement` | A new edition is published after the first attempt with unchanged grants. The retry must use the replacement passage.               |

For both mid-run publication changes, `expiredReferences` counts stale passages submitted to the provider on retry, returned to the caller and persisted in the result. All three counts must be zero. The test checks the new retrieval before every retry, including when permissions stay the same. The missing-source case records one retrieval and zero generations.

- `expected` and `found` count initial targets and initial top-five matches. `finalExpected` and `finalFound` repeat the check after recovery. The deliberately missing source retains its original target so its absence remains measurable.
- `lost` and `gained` compare the two sets of required physical passages. A replacement removes one old target and adds a new one. `missing` counts final targets absent from the delivered citations, including the deliberate safe stops.
- `reads` counts calls to the retrieval service and `calls` counts local answer attempts, including injected failures. `corrections` and `retries` are checked against the recorded audit events. A completed run can still have an `unsupported` outcome. A failed run can be the intended safe stop.

The combined expected outcomes are six first-pass completions, nine recoveries, four unsupported results, one retry exhaustion and one context gap. The original questions require 14 retrievals and 14 generation attempts. The seven challenges add 15 retrievals and 14 generation attempts, including eight retries. The two safe stops account for all three uncited final targets.

## Reopening saved results

The `replay` counts cover the same 21 runs after the final publication. SQL readback can confirm a historical record even when it is no longer eligible for delivery. The test opens new pools and exercises the [workflow service](../apps/web/src/server/modules/rag-workflows/ragWorkflow.service.ts) with the current [pgvector resolver](../apps/web/src/server/pgvectorKnowledgeBase.ts). Nine records remain accessible, including safe stops without citations. Twelve contain references to a disabled or superseded publication. Get, duplicate start, events, correct and resume must all deny those twelve without starting a workflow or changing its audit. A separate check restricts and then restores one source while keeping the user and publication unchanged.

Every read checks the owner's current grants and the recorded phase grants. Indexed citations and retained phase references must resolve to the exact physical passage under the live source and chunk policy. An unavailable resolver, failed lookup, alias or contradictory version blocks delivery. The [history tests](../apps/web/src/server/modules/rag-workflows/ragWorkflow.history.test.ts) also cover old snapshot IDs and non-indexed citations. Unused planning candidates do not establish support for a saved answer.

The fixture measures deterministic behavior on synthetic material. It cannot establish the historical evaluation set, prove previous production recovery rates or identify an optimal budget for real traffic.
