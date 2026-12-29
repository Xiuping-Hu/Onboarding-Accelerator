# Ask and Chat workflow review

OA 64 and 337 concern the direct question and conversation paths. The review compares local
commit `b7a400b` with the working tree. The commit is a source baseline only. No original
two-dimensional study, historical traffic sample or before-and-after latency measurement was
available.

**Share the decisions that have identical inputs and effects. Keep each service responsible
for its own delivery and writes.** A second authorization check after generation is intentional.
A cached answer can outlive permission to read its sources.

## What changed

Paths below are relative to `apps/web/src/server/`.

| Stage                 | At `b7a400b`                                                                                                                          | Current working tree                                                                                                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Request and retrieval | Ask passed a question and web flag to RAG. Chat also passed resolved audience scopes. Both defined their own `retrievalTraceFailure`. | Both services require current scopes before calling [RAG](../apps/web/src/server/modules/rag/rag.service.ts). They share failed-step counting and safe fallback errors.                                                        |
| Context               | Ask supplied a prompt and sources. Chat also sent the session transcript and guide node IDs.                                          | [Ask](../apps/web/src/server/modules/ask/ask.service.ts) can read owner preferences. [Chat](../apps/web/src/server/modules/chat/chat.service.ts) uses bounded, owned follow-up context and rechecks roadmap references.        |
| Reuse                 | RAG already had a source registry. Both services invoked the answer provider directly.                                                | [Container wiring](../apps/web/src/server/bootstrap/appContainer.ts) supplies one answer cache to both services. [Vector lookup](../apps/web/src/server/pgvectorKnowledgeBase.ts) can revalidate ranked references separately. |
| Delivery              | Ask returned its selected citations. Chat saved the turn, resolved links with the earlier scopes and marked unavailable links.        | Ask rechecks cited evidence before returning it. Chat saves the turn, refreshes scopes when evidence or history needs review and hydrates the response. Unavailable cited evidence suppresses the affected answer on delivery. |

The cache, memory and delivery changes above were already present when this review began.
This patch moved only the duplicated trace check, stage-specific failure defaults and evidence
or memory bypass decision into [three pure functions](../apps/web/src/server/modules/assistant/assistantWorkflow.ts).
It keeps typed failures intact, including a permanent denial's `retryable: false`. It leaves
[cache key construction](../apps/web/src/server/modules/assistant/answerCache.ts), provider calls,
log writes, session persistence, streaming and workflow approvals in their existing locations.

## Stages under different settings and permissions

| Stage                   | Regular signed-in request                                                                                                                               | Switch, role or state change                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity                | Both controllers pass the authenticated account. Chat loads the owned session. Ask's optional conversation ID is a log correlation field.               | An admin role alone grants no additional audience in these services. With authenticated knowledge storage, [membership resolution](../apps/web/src/server/knowledgeMapService.ts) checks active account, tenant, expiry and enabled scopes. The local fallback can supply only configured `all_users`. Empty or malformed grants stop retrieval and generation. |
| Retrieval               | One service-level retrieval may plan multiple subqueries. A skipped tool contributes no failure.                                                        | If a step fails, log one aggregate warning. With evidence left, generate afresh. With none left, return the safe failure. A healthy empty retrieval can still yield clarification or an unsupported reply.                                                                                                                                                      |
| Context                 | A ready, empty history can permit reuse. Ask can run without a memory repository.                                                                       | Limited or unavailable memory bypasses reuse even when history is empty. Nonempty history and a resolved Chat roadmap reference also bypass reuse. A body conversation ID cannot opt Ask into Chat history.                                                                                                                                                     |
| Cache                   | Eligible requests include operation, owner, session if present, scopes and the full provider request in the key. Concurrent eligible work can coalesce. | Web search, sensitive prompts, partial evidence and unversioned sources bypass answer reuse. Zero capacity or TTL disables reuse. Ask and the Chat HTTP controller default an omitted web flag to false. A direct Chat service call can inherit the session setting.                                                                                            |
| Failure and retry       | A typed timeout preserves its retry classification. A failed generation leaves no reusable entry.                                                       | Neither service automatically repeats a turn. A subsequent explicit request repeats the authority check. Lower-level [provider](../apps/web/src/server/infrastructure/ai/deepSeekAnswerProvider.ts) and [embedding](../apps/web/src/server/embeddingService.ts) retries have their own bounds. Retrying a Chat submission may create another turn.              |
| Delivery and accounting | A fresh answer can record provider usage. Reuse strips usage.                                                                                           | A cache hit can complete and still fail the final [source check](../apps/web/src/server/sourceLinkService.ts). Count the delivery failure separately. A successful cache lookup alone cannot establish that a user saw the answer.                                                                                                                              |

Chat-specific roadmap errors and source-resolution errors retain their own messages. The
[separate resumable workflow](../apps/web/src/server/modules/rag-workflows/ragWorkflow.tools.ts)
still classifies tool failures independently. This review makes no claim that all duplication
across the repository has been removed.

## Recheck

From the repository root, inspect the baseline without switching branches.

```powershell
git grep -n -E 'retrievalTraceFailure|allowedAccessScopes|chatHistory: session.chatHistory|resolveSources\(' b7a400b -- apps/web/src/server/modules/ask/ask.service.ts apps/web/src/server/modules/chat/chat.service.ts
git show b7a400b:apps/web/src/server/modules/rag/rag.service.ts
```

Run locally with dependencies installed and external access disabled.

```powershell
Push-Location -LiteralPath apps/web
try {
  $tests = @(
    'src/server/modules/assistant/assistantWorkflow.test.ts'
    'src/server/modules/assistant/answerCache.test.ts'
    'src/server/modules/assistant/answerDelivery.test.ts'
    'src/server/modules/assistant/assistantResponse.test.ts'
    'src/server/modules/assistant/assistantResponse.noEvidence.test.ts'
    'src/server/modules/ask/ask.service.test.ts'
    'src/server/modules/chat/chat.service.test.ts'
    'src/server/modules/chat/chat.noEvidenceFollowUp.test.ts'
    'src/server/modules/chat/chat.reference.test.ts'
  )
  node --import tsx --test --test-concurrency=1 @tests
} finally {
  Pop-Location
}
```

The four service scenarios passed before extraction using synthetic traces. The final
[regression suite](../apps/web/src/server/modules/assistant/assistantWorkflow.test.ts) uses
the real RAG planner and merger with synthetic providers, in-memory sessions and the real
answer cache. The focused run passed 59 tests, including six in the new file.

| Sequence per service                                                                                                       | Retrieval calls | Provider calls | Usage records | Observed outcome                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------- | --------------: | -------------: | ------------: | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Warm, partial evidence, failed retrieval with no evidence, limited memory, unavailable memory, web enabled, healthy repeat |               7 |              5 |             5 | Two failed vector steps produced one warning per degraded request. The final hit returned the original answer.                                 |
| Timeout, explicit retry, denied at entry, revoked after retrieval                                                          |               3 |              2 |             1 | The failed miss was retried only by the next call. Entry denial skipped retrieval. The later cache hit exposed no protected text or citations. |

Counts are service calls in these fixtures. They do not measure network attempts, live
permissions, production billing or response times.
