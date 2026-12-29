# Mastra RAG workflow recovery

The feature-gated `onboarding-rag-action-v1` workflow keeps the existing refinement, plan and run partitions. The [runtime prerequisites](../README.md#mastra-rag-workflows) and shared HTTP types are unchanged. The interactive registry remains read-only. Even an execution request can only receive guidance.

## Request and response contract

All routes require the session owner. The base path is `/api/sessions/{sessionId}/rag-workflows`.

| Method and suffix       | Input                                                                            | Behavior                                                                                                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST at the base path   | `message`, `clientRequestId`, optional `referencedNodeId` and `webSearchEnabled` | Starts a run and returns HTTP 201. The same owner, session and client request ID select the original run. A concurrent caller can see it still running.                              |
| GET `/{runId}`          | No body                                                                          | Returns the owner-visible run, plan summary and result or suspension, when available.                                                                                                |
| GET `/{runId}/events`   | No body                                                                          | Returns projected events. Retry events, private failure codes, access scopes, idempotency keys and diagnostic metadata are withheld.                                                 |
| POST `/{runId}/resume`  | The returned `step` with `clarification` or `approved`                           | Continues the suspended checkpoint. Missing evidence requires clarification. Approval cannot replace evidence.                                                                       |
| POST `/{runId}/correct` | `phaseId` and `reason`                                                           | Accepts a previously saved, eligible failed phase with a matching plan and failure record. Completed, unauthorized, permanent, exhausted or mismatched runs cannot restart the loop. |

Use the response's `status` and `currentPartition`. A successful HTTP request or Mastra execution can still produce a failed business result. The existing statuses are `running`, `suspended`, `failed` and `completed`. A wrong owner or session returns 404. An ineligible correction or mismatched checkpoint returns 409. Unknown phase IDs in an otherwise checked failed plan return 400.

The service resolves current access on every request, including reads of events and repeated starts. No active grant returns 403. After a phase completes, its private ledger records the scopes used to produce the result. A replay requires those scopes to remain granted. Extra grants are allowed. This conservative check can block an answer when only an unrelated scope was removed, because retrieval does not report which grant authorized each source. Older records without phase scopes still require an active grant and matching owner and session, but cannot prove historical scope coverage.

The [retrieval tools](../apps/web/src/server/modules/rag-workflows/ragWorkflow.tools.ts) check indexed sources before calling the provider and again before returning its answer. A provider retry reads fresh evidence even if the user's permissions have the same names. The [workflow service](../apps/web/src/server/modules/rag-workflows/ragWorkflow.service.ts) also checks stored indexed references against the current publication. Withdrawing or replacing a source can make a previously stored answer unavailable.

Run `npm run test:recovery-golden` for the [publication and replay checks](rag-recovery-golden.md). Of 21 synthetic runs reopened through fresh connections, nine remain readable and twelve must be denied across all five operations. The database can retain a result even when the service can no longer release it.

### Example with clarification and recovery

Start with `{"clientRequestId":"guide-1","message":"Find it."}` in a session without a recent reference. The response includes `status: "suspended"` and `suspension.step: "refinement-checkpoint"`. Send `{"step":"refinement-checkpoint","clarification":"the onboarding guide"}` to the run's resume route. With no published map and one authorized source, the workflow corrects the search phase, checks the grounded answer and returns `status: "completed"`, `result.corrections: 1` and the cited source ID. Without authorized evidence the fallback ends in a context gap and never calls the provider.

For a draft missing evidence, resume `plan-checkpoint` with a source hint such as `{"step":"plan-checkpoint","clarification":"policy 31"}`. The clarified query is used for both retrieval and synthesis.

## Decisions and safety limits

1. Refinement classifies the user's leading request before using reference titles or glossary substitutions. A how-to question stays informational. A greeting bypasses retrieval. Navigation uses the scoped map directly. Drafts and action guidance require evidence before execution.
2. Planning reads, preflight and every tool attempt refresh authorization through the configured resolver. A changed actor, failed refresh, missing scopes, role denial or tool impact mismatch stops execution. A request-local weak map can pass a planning read to the first tool attempt once. The run, actor, role, scopes, request, query and web-search setting must all match. A different scope or new request requires a fresh read. Source bodies and provider exceptions stay out of the recovery state.
3. Transient planning reads and eligible read-only phases have **three attempts each**. The execution loop snapshots its attempt counter, retains the same phase revision and idempotency key, and resets the counter for the next phase. Each further provider attempt retrieves current evidence again. Access scopes alone cannot tell whether a source was withdrawn or replaced between attempts. Failed retrievals are never cached. Permanent errors, including rejected citations, stop immediately. A terminal AI failure uses the existing private log and assistant response policy.
4. The service handles start, resume and manual correction through the same recovery path. Only an unavailable map or a failed tool verifier on a retry-eligible read-only phase can trigger automatic correction. Mastra time travel targets `plan-module-v1 / correct-phase` with the checked plan, failure and completed ledger. A missing map switches to the existing grounded-answer tool. No match in an available map remains a context gap. Each revision goes through plan validation and preflight again. The run has **at most three corrections** across phases.
5. A saved completed phase must match the run, phase revision, dependencies and idempotency key. Recovery skips completed phases and rejects an incomplete ledger. Preflight and each subsequent attempt recheck the saved phase grants after refreshing authorization. Losing a grant stops the pending tool and withholds old summaries and evidence references from the response. Optional recovery fields keep older single-phase snapshots readable. A stale failure cannot authorize a new action. The workflow does not enable script adapters or promise exactly-once writes for future tools.

## Measurement

Use one terminal `workflow.completed` or `workflow.failed` audit event per settled execution. Inspect server-side `metadata.outcome`, `metadata.retries` and `metadata.corrections`. A phase failure before successful time travel contributes no extra terminal failure. Suspensions remain pending. Engine failures without a typed result use `workflow_failed` or `workflow_tripwire` and have no phase counters.

| Outcome                                                   | Interpretation                                                                  |
| --------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `first_pass`                                              | Completed without retries or corrections                                        |
| `recovered`                                               | Completed after transient retry or plan correction                              |
| `unsupported`                                             | Normal no-answer response, counted separately from successful answers           |
| `retry_exhausted`, `correction_exhausted`                 | A bounded recovery path reached its limit                                       |
| `authorization`, `permanent`, `context_gap`, `unexpected` | Terminal failure class. Other non-recoverable tool failures retain their class. |

### OA 319 and 331 comparison

Run the [offline comparison](../apps/web/src/server/modules/rag-workflows/ragWorkflow.compare.mjs) from the repository root with Git history, local dependencies and the generated Prisma client available. The command was verified with Node 24.15.0. It uses `node:module.registerHooks`.

```powershell
node apps/web/src/server/modules/rag-workflows/ragWorkflow.compare.mjs
```

The command prints one JSON line per revision. It reads the seven workflow implementation modules used by the tests from `b7a400bbad7f5baf994e29b4dc39ce98979bd353` with `git show` and transpiles them in memory. A second Node process loads the working tree. Both use the same current tests, installed libraries and surrounding application code. The comparison leaves the checkout unchanged. A missing commit, incomplete sample, changed baseline pass count or current regression fails the command.

#### Service starts

The runner records 12 existing `RagWorkflowService.start` calls before assertions, follow-up requests or duplicate starts. Each named sample includes the returned status, a match against the expected evidence ID, retrieval and provider call counts, private failures, plan corrections and tool attempts observed in the audit. The sample covers a direct question, a greeting, unsupported information, transient failure, outage, configuration failure, denied retrieval, verifier failure, clarification and three map cases.

| First response across the 12 fixed cases | Baseline     | Working tree |
| ---------------------------------------- | ------------ | ------------ |
| Completed                                | 5            | 6            |
| Failed                                   | 5            | 5            |
| Suspended for clarification              | 2            | 1            |
| Completed with the expected evidence ID  | 3            | 4            |
| Completion rate among settled starts     | 5/10 (50.0%) | 6/11 (54.5%) |

`completionRate` divides completed starts by completed plus failed starts. Suspensions remain pending. Both revisions include a greeting and a normal unsupported response among completions. `cited` separately counts completed runs that returned the fixture's expected evidence ID. These controlled failures and denials make this a regression measurement. They cannot estimate production accuracy or availability.

Two cases explain the change. With no published map and authorized evidence, the service now completes with a citation. With neither map nor evidence, it stops with a context gap instead of asking for clarification. In both cases retrieval runs once. Only the first calls the answer provider. A direct question also works when there is no map adapter.

#### Regression tests

The original 12 tests passed before changes. The comparison keeps the same 37 regression cases on both sides. Additional authorization and SQL integration cases run in the full module command below.

| Case                                           | Baseline                           | Updated                                                                              |
| ---------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------ |
| Same 37 tests                                  | 12 passed, 25 failed               | 37 passed                                                                            |
| Greeting / published map hit                   | 1 general retrieval each           | 0 each                                                                               |
| Provider fails once, then succeeds             | 2 reads, 2 provider calls          | 2 reads, 2 provider calls, recovered                                                 |
| Provider stays unavailable                     | 3 reads, 3 provider calls          | 3 reads, 3 provider calls, 1 private failure                                         |
| Non-retryable provider configuration           | 3 provider calls                   | 1 provider call, permanent failure                                                   |
| Forbidden retrieval                            | 3 reads                            | 1 read, 0 provider calls                                                             |
| Missing published map with authorized evidence | Failed                             | 1 correction, 1 read, completed                                                      |
| Persistently failing verifier                  | Stopped after 1 correction         | 3 corrections, 4 total attempts, 1 terminal failure                                  |
| Concurrent starts with the same client ID      | 2 run IDs                          | 1 run ID and 1 tool call                                                             |
| Restart at an ambiguous reference              | Missing checkpoint in the response | New Mastra instance resumes the saved step and corrects without repeating refinement |

The [service correction regression](../apps/web/src/server/modules/rag-workflows/ragWorkflow.recovery.test.ts) starts with a real completed Mastra phase. Because the current planner emits one phase, the fixture adds a failed dependent read to the saved record, then calls `correct` through a fresh service instance. Previously a grant revoked between admission and preflight still yielded a completed answer. Revocation at preflight or immediately before the tool now yields an authorization failure without another read. Broader grants allow just the pending phase to run. The original phase and refinement each execute once.

### SQL persistence and recovery

The [PostgresStore integration test](../apps/web/src/server/modules/rag-workflows/ragWorkflow.postgres.integration.test.ts) exercises the persistence and authorization boundary separately. The first SQL run exposed a replay gap. An inactive owner could read a completed answer. A second reproduction showed that replacing the grant with a different active grant also allowed access. Both now return 403.

The test uses `withMigratedDatabase` to apply all 12 project migrations to a temporary PGlite instance on loopback. The installed `@mastra/pg` store initializes the isolated workflow schema. Both subsequent runtime instances use `disableInit: true`, with one connection per Prisma or Mastra pool. No database URL is read from environment configuration.

1. A real Prisma session and audience membership back the first run. The service suspends on an ambiguous reference, then closes the pools.
2. A fresh Mastra runtime and new Prisma client load the saved snapshot. Another user cannot read, resume, correct or inspect events. Expiring the owner's grant prevents resume without consuming the checkpoint.
3. A new grant permits resume. A missing published map triggers one plan correction. The retrieval fixture sees only the new grant. The SQL projection and snapshot both show completion, with one refinement, one resume, one correction, one terminal success and no stale failure.
4. Removing the grant prevents replay, restoring it permits an idempotent read, and deactivating the account blocks reads again. Cleanup shuts down Mastra and Prisma, waits for socket retirement and lets the helper close the server and database.

Run from the repository root with dependencies and the generated Prisma client available.

```powershell
$rag = 'apps/web/src/server/modules/rag-workflows'
.\node_modules\.bin\tsx.cmd --tsconfig apps/web/tsconfig.json --test --test-concurrency=2 "apps/web/src/server/modules/rag-workflows/*.test.ts"
.\node_modules\.bin\tsx.cmd --tsconfig apps/web/tsconfig.json --test --test-concurrency=1 "apps/web/src/server/modules/rag-workflows/ragWorkflow.postgres.integration.test.ts"
.\node_modules\.bin\eslint.cmd $rag
```

The 37-case comparison uses local fixtures and in-memory storage, including a Prisma update double. The separate SQL test uses the real repositories and PostgresStore with synthetic users, local retrieval and answer fixtures. It verifies reconstruction across client and runtime lifetimes while one temporary database remains alive. Database-server restart durability, production contention, real accounts, external model calls and provider-internal retry policies were outside this run.

### OA 64, 325 and 328 · Retry budgets on one fixed workload

**Keep the default of two retries per eligible operation and three corrections per run.**
The third retry recovered one additional cited answer in this cohort. It also made one
extra call during a persistent outage. Changing the default would require evidence about
the frequency and cost of these failures in the intended workload.

Run the [comparison](../scripts/rag-recovery-budgets.mjs) and its
[acceptance test](../scripts/rag-recovery-budgets.test.mjs) from the repository root
with Node 24.15.0, installed dependencies and the generated Prisma client.

```powershell
node scripts/rag-recovery-budgets.mjs
node --test --test-concurrency=1 scripts/rag-recovery-budgets.test.mjs
```

Each child process runs the same [11 synthetic cases](../scripts/rag-recovery-cases.ts)
through the current service and Mastra workflows. Each case has its own in-memory store,
session and repository. Local fixtures supply authorization, retrieval, answers and the
deliberately failing verifier. The default child loads the original contracts. The strict
and lenient children use a module loader to change only the in-memory `MAX_RETRIES`
declaration before the attempt schema loads. No runtime file or setting changes.
The command checks the loaded budgets and prints one JSON report.

| Retries after first attempt | Completed | Cited | Audit recovered | Unsupported | Safe stops | Pending | Reads | Answer calls |
| --------------------------- | --------: | ----: | --------------: | ----------: | ---------: | ------: | ----: | -----------: |
| 1 strict                    |         3 |     2 |               1 |           1 |          7 |       1 |    28 |           20 |
| 2 default                   |         4 |     3 |               2 |           1 |          6 |       1 |    33 |           25 |
| 3 lenient                   |         5 |     4 |               3 |           1 |          5 |       1 |    35 |           27 |

Completed, safe stops and pending sum to 11. Cited and unsupported divide the completions.
The recovery column counts the terminal audit label `recovered`. Each settled case must
emit exactly one terminal event. A safe stop requires the expected failure class, zero
completed phases, no returned evidence and no fixture answer. An unexpected failure,
use of stale grants or disclosure of a private fixture marker fails the comparison.
Pending cases have no terminal event and report null terminal counters.

The two review questions are where the decision belongs and what work it permits next.

| Decision point         | Observed sequence and acceptance boundary                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Planning and execution | Two failed planning reads followed by two failed answer calls require separate budgets. Strict stops at planning. Default and lenient complete with four retries in total.                                                                                                                                                                                                                                     |
| Map fallback           | One plan correction precedes three transient answer failures. Only lenient reaches the fourth call. In the separate empty-evidence case a failed read followed by an empty read ends in `context_gap` without calling the provider.                                                                                                                                                                            |
| Answer retry           | Continuous outage stops after two, three or four calls with one read per attempt. After a transient error an invalid citation stops permanently on call two. A normal unsupported answer on call two completes without a citation.                                                                                                                                                                             |
| Authorization          | Revocation after a provider fault prevents the next call. Replacement requires another evidence read. The old grant cannot replay that answer and restoring the new grant allows replay without another call.                                                                                                                                                                                                  |
| Checkpoints            | One refinement pause and two evidence pauses precede a cited answer. Approval alone and a resume without grants leave the checkpoint intact. Restored access plus a valid hint completes the same run. Another resume is rejected. The audit calls this `first_pass` because clarification uses no automatic retry or correction. A separate draft remains suspended after two pauses and zero provider calls. |
| Verification           | Every revision has a transient failure, a successful provider call and a failed verification. The fourth rejection ends in `correction_exhausted` after three corrections and eight provider calls.                                                                                                                                                                                                            |

Rechecking evidence raised default retrieval calls from 18 to 33, with the same 25 answer calls. A retrieval call may reuse an independently revalidated vector ranking. The counts cover service-level operations and simulated faults. They do not measure
production availability, model quality, HTTP behavior or the historical golden dataset.
