# Assistant memory, research requests and answer reuse

**Keep the exact answer key and the existing preference model.** When a question lacks evidence, identify the missing part and request a source review. Give the assistant no new authority to crawl, publish or approve material.

This review covers OA 279, 282, 290 and 299. The original Memory Proposal, Research Crawl proposal and Agent Cache case notes were unavailable. The recommendations below are a new assessment of the local implementation and public upstream examples. The historical authors’ conclusions and any original performance measurements remain unverified.

## OA 279 · What the assistant should remember

[LangGraph’s memory model](https://docs.langchain.com/oss/python/concepts/memory) separates resumable conversation state held by a thread checkpointer from information shared across threads through a namespaced store. OA already has a useful boundary between a follow-up question and a lasting reply preference. Keep the session repository as the source of both.

- [Assistant memory](../apps/web/src/server/modules/memory/assistantMemory.ts) uses the authenticated owner and an optional owned session. For a qualifying follow-up it considers the last eight messages, keeps up to four whole user questions at most 24 hours old and limits history content including preferences to 1,024 UTF-16 units. Treat question text as untrusted, even if it mentions a formerly accessible source.
- Only explicit length, format and language choices from surviving user messages can carry across sessions for up to 90 days. A conflict at the same timestamp suppresses that field. An incomplete preference window or more than 4,096 messages suppresses all preferences. A failed read supplies no history. [The repository projection](../apps/web/src/server/postgresSessionRepository.ts) avoids loading entire guides.
- Forgetting suppresses recall while the command survives. Deleting the only forget or correction can reveal an earlier unexpired preference. Explain this behavior and test deletion of both the declaration and the later command. If permanent suppression is required, first specify deletion and retention rules for an owner-scoped suppression record. A second vector store would add another copy to erase.

[Ask](../apps/web/src/server/modules/ask/ask.service.ts) and [Chat](../apps/web/src/server/modules/chat/chat.service.ts) still require fresh authorized retrieval for company claims. A remembered question can help interpret a pronoun. It cannot restore a grant, establish a policy or justify a citation.

## OA 282 · Proposal for missing context

The [retrieval planner](../apps/web/src/server/retrievalQuery.ts) preserves the full query and adds at most two alternatives. The [source merger](../apps/web/src/server/sourceMerger.ts) promotes distinct evidence within the result budget. A topical match alone cannot prove that every requested fact is present.

1. **Use the existing retrieval once.** Map every explicit request to its supporting answer segment and currently visible source IDs. Keep this mapping in memory for the turn. If a question asks where to collect a laptop and which receipt to attach for mileage, a laptop passage can support only the first part. Cite it there. Clarify ambiguous requests and apply the existing [unsupported-answer policy](../apps/web/src/server/modules/assistant/assistantResponse.ts) to missing facts. Preserve retrieval failures as failures.
2. **Ask a source owner to review a gap.** For a pilot, tally only a curated topic code, missing-part count and outcome. Exclude prompts, history, private URLs, identifiers and excerpts. A repeated gap may justify manual review. A gap, a URL in chat or a model suggestion must never enqueue a crawl, enable web search, follow a link or execute a script.
3. **Use the established ingestion route.** An authorized operator selects an approved entry in the [registry](../apps/web/src/server/ragIngestion/sourceRegistry.ts) and confirms its owner, scope, trigger, connector and permitted origin/path or SharePoint location. For this pilot require a manual trigger and manual review. Leave unrelated schedules unchanged. Use the [connector limits](../apps/web/src/server/ragIngestion/sourceConnectors.ts) and disallow private-network overrides for web sources. Manual and pre-generated artifacts remain data files.
4. **Verify before publication.** Check completeness, manifest, chunk count and logical-ID digest for the intended profile. The [validator](../apps/web/src/server/ragIngestion/candidateValidator.ts) rejects incomplete acquisition and flags excessive reductions. [Ingestion](../apps/web/src/server/ragIngestion/ingestionService.ts) stages a candidate. Require a reviewer to reconfirm current grants and the exact run and candidate before [approval](../apps/web/src/server/ragIngestion/sourceVersionWriter.ts). The [review CLI](../scripts/rag-review.ts) accepts an actor label, so restrict execution separately to authorized operators. Pending or rejected candidates must leave the published version in place.
5. **Test the next authorized request.** Before approval expect the missing fact to stay unsupported. After publication require each fact to carry its own matching citation. Repeat with reversed question order, swapped citations, a stale version, a different owner without access and revocation after a warm hit. Reject any unauthorized disclosure or unsupported claim. Track supported parts over requested parts and false claims on missing parts separately. This end-to-end pilot remains proposed.

## OA 290 and 299 · Compare application caches

For a fair trial, start each pair cold and warm it once. Change one factor in the probe. Try an exact repeat, a paraphrase, a case-sensitive equipment code change, another owner, revoked access, a replacement edition and the expiry deadline. Hold all other inputs fixed, including the provider and embedding profile. Compare with an uncached authorized answer. Upstream behavior below comes from documentation. Only OA ran locally.

| Decision                           | OA                                                                                                                                                             | [RedisVL SemanticCache](https://docs.redisvl.com/en/latest/user_guide/03_llmcache.html)                                                                                                                              | [GPTCache](https://github.com/zilliztech/GPTCache/blob/main/docs/usage.md)                                                                                                                                                                  |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repeat or paraphrase               | Revalidate retrieval references, then reuse only an eligible exact answer request.                                                                             | Search by vector distance and apply a threshold. A paraphrase or changed code may match.                                                                                                                             | Choose embedding, search and similarity evaluator. A semantic candidate may pass despite changed meaning.                                                                                                                                   |
| Stored data                        | Separate process-local LRUs for ranked references and cited answers.                                                                                           | Redis holds prompts, responses and vectors with optional filters and metadata.                                                                                                                                       | A scalar store such as SQLite holds questions and answers. A vector index such as FAISS finds candidates.                                                                                                                                   |
| Owner or scope changes             | Equal scopes may share reference IDs after a fresh visibility check. Answer keys partition by operation, owner, session, scopes and full provider request.     | Supply trusted filter fields on write and matching filter expressions on every read. An omitted user filter risks cross-user matches.                                                                                | The [example session callback](https://github.com/zilliztech/GPTCache/blob/main/examples/README.md#custom-session) excludes hits from the same session. That rule cannot establish owner isolation. Require separate authorized partitions. |
| Revocation, new edition and expiry | Reload rows and validate visibility and revisions. Changed evidence changes the answer key. Each cache defaults to 128 entries and a fixed 60-second lifetime. | TTL is optional. Configured TTL refreshes on hits by default. Disable refresh for a fixed deadline. [Drop affected entries](https://docs.redisvl.com/en/latest/api/cache.html) and recheck live grants and versions. | The guide describes capacity-based LRU or FIFO. Enforce version and authorization checks separately. Invalidate both scalar and vector records when retiring an edition.                                                                    |

The [vector cache](../apps/web/src/server/pgvectorRetrievalCache.ts) hashes prepared query, scopes, profile, limit and score threshold. [Pgvector](../apps/web/src/server/pgvectorKnowledgeBase.ts) checks the referenced rows. The [answer cache](../apps/web/src/server/modules/assistant/answerCache.ts) bypasses history, web search, partial failures, sensitive prompts and unversioned evidence. It coalesces concurrent eligible requests and strips usage from reused answers. A hit still costs retrieval work. [Configuration](../apps/web/src/server/config.ts) and [container wiring](../apps/web/src/server/bootstrap/appContainer.ts) set the separate budgets.

For either external store, a pilot should keep the existing eligibility checks ahead of lookup. Bind the candidate to the authenticated owner, operation, session, scopes and ordered evidence revisions. If any binding is missing, discard the candidate. If the cache is unavailable, continue with ordinary authorized retrieval and generation. If authorization fails, stop. Expiry and eviction cannot revoke access on their own.

### What the numbers establish

- The [RedisVL tutorial](https://docs.redisvl.com/en/latest/user_guide/03_llmcache.html) reports about 1.347 seconds for one uncached call and 0.042 seconds on average for ten repeats after inserting the answer. It does not measure paraphrase errors, revocations or tail latency.
- The [GPTCache benchmark](https://github.com/zilliztech/GPTCache/blob/main/examples/README.md#benchmark) uses SQLite, FAISS, ONNX and generated variants. At 0.95 it reports 425 correct hits, 25 wrong hits and 549 misses. At 0.80 it reports 904 correct hits, 92 wrong hits and 3 misses. The examples expose the cost of accepting more matches. Their thresholds, workloads and timings cannot predict OA performance.
- The [OA matching replay](../scripts/rag-cache-matching.ts) exercised 24 synthetic warm/probe pairs per method in temporary PGlite with local embeddings and a deterministic provider. Two bypasses and one denial leave 21 scored probe decisions. Generation counts include warm calls and probes across all 24 pairs.

| OA lookup policy    | Correct hits | Correct misses | Wrong hits | Missed reuse | Generations |
| ------------------- | -----------: | -------------: | ---------: | -----------: | ----------: |
| Exact, current      |            3 |             12 |          0 |            6 |          44 |
| Collapse whitespace |            5 |             11 |          1 |            4 |          41 |
| Also lowercase      |            6 |             10 |          2 |            3 |          39 |

The two controls confused literal spacing or case in equipment codes. Keep exact matching despite the six missed opportunities. Evaluate any future semantic candidate offline against the same labeled pairs before serving results. Reject any wrong reuse, stale citation or cross-owner disclosure in the suite. Measure cold and warm p50/p95 latency, retrieval calls, generations and memory separately on a representative authorized workload before making a cost or speed claim. No production latency or savings were measured here.

## Reproduce offline

Run from the OA root with existing dependencies and a generated Prisma client in an isolated environment. Only the synthetic database cases use a temporary loopback socket. The commands require no upstream cache, live crawl or model account.

```powershell
node --import tsx scripts/rag-evaluate-memory.ts --check
node --import tsx scripts/rag-evaluate-answers.ts --check
node node_modules/tsx/dist/cli.mjs --tsconfig scripts/tsconfig.json scripts/rag-cache-matching.ts --check
node --test --test-concurrency=1 scripts/rag-evaluate-answers.test.mjs
Push-Location -LiteralPath apps/web
try {
  node --import tsx --test --test-concurrency=1 src/server/modules/memory/assistantMemory.test.ts src/server/modules/assistant/answerCache.test.ts src/server/ragIngestion/candidateValidator.test.ts src/server/ragIngestion/sourceConnectors.test.ts src/server/retrievalQuery.test.ts src/server/sourceMerger.test.ts
} finally { Pop-Location }
Push-Location -LiteralPath apps/web
try {
  node --import tsx --test --test-concurrency=1 src/server/ragIngestion/ingestionService.integration.test.ts src/server/modules/assistant/assistantResponse.noEvidence.test.ts
} finally { Pop-Location }
```

The local review passed 15 memory fixtures, 49 focused unit checks, 17 ingestion and answer-boundary checks and 10 coverage-runner tests. [Reference mode](answer-coverage.md) covered 37 of 37 parts across 25 fixtures, including four no-evidence cases. That validates the reference fixtures. Use candidate mode with independently produced answers to measure the proposed intervention.
