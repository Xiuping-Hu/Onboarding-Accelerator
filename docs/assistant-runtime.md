# Onboarding assistant request lifecycle

A signed-in person can ask a single question or continue an owned conversation. Company guidance
must be supported by currently available evidence. A saved conversation may outlive its original
permissions or the document version that supported it. Treat the server response as authoritative
when redisplaying earlier turns.

## Responsibilities

| Function      | Weight | Evidence                                                      | Implementation                                                                                           |
| ------------- | ------ | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Perception    | Heavy  | Phrasing, acronyms and multiple requests change retrieval     | Bounded query variants, source-aware ranking and explicit citation IDs                                   |
| Memory        | Heavy  | A follow-up needs context without retaining old access grants | Recent user questions, explicit preferences, an owner-scoped projection and a fail-closed overflow mode  |
| Reasoning     | Light  | Ordinary questions have stable dependencies                   | One grounded request with explicit unsupported outcomes                                                  |
| Action        | Light  | A saved chat adds a turn and returns refreshed state          | One server call and a read-only recovery check                                                           |
| Reflection    | Heavy  | A plausible reply can cite the wrong passage                  | Validate structure, citations, answer policy and current evidence at delivery                            |
| Collaboration | Light  | Some requests need a person or a clearer question             | Ask a specific clarification or name an appropriate contact without claiming a ticket was sent           |
| Governance    | Heavy  | Membership and publication can change mid-turn                | Current account and audience checks, separate retrieval and response authorization, restricted telemetry |

## Flow and stop conditions

The primary flow is a chain. Authentication precedes retrieval. Evidence precedes answer generation.
Validation precedes delivery. Only the separately enabled Mastra workflow adds a bounded recovery loop.
A general planner would add state and retries to a single question without adding evidence.

| Function   | Flow  | Mechanism                                                                 | Failure or exit                                                                                             |
| ---------- | ----- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Perception | Chain | Keep the original query and at most two complementary queries             | Stop after the bounded search. Preserve missing evidence as an unsupported outcome.                         |
| Memory     | Chain | Read user-owned context without adding previous assistant replies         | If unavailable, proceed without hints. The current question remains the authority on presentation.          |
| Action     | Chain | Persist one user message and one assistant response for chat              | After disconnect, read up to four times to check the saved turn. Never retry the write.                     |
| Reflection | Chain | Materialize the structured answer before admitting it to the answer cache | Missing or unauthorized citations prevent delivery of grounded claims.                                      |
| Governance | Chain | Recheck current sources and hydrate prior messages                        | Hide an entire answer when any required passage is unavailable. Keep the stored record unchanged.           |
| Reflection | Loop  | Recheck the actor and resume only eligible workflow phases                | Stop on permission denial, permanent failure, exhausted budget or a saved checkpoint that needs user input. |

1. The HTTP controller obtains the authenticated actor. An ID in the prompt or request body cannot grant access.
   The current account, membership dates, tenant and `RAG_ALLOWED_ACCESS_SCOPES` constrain retrieval.
   An active account without an active assignment can use `all_users` only when configured.
   Local unauthenticated development is limited to that same public scope.
   If the resulting audience is empty, Ask and Chat stop before retrieval, web search,
   memory lookup or answer generation. A later request checks the audience again.
2. The retriever overlaps independent work within each query. Vector lookup, built-in knowledge,
   the adapter queue and web search can run concurrently when enabled. Calls to the same provider
   remain serial within the request. Results and diagnostics retain their planned order.
   The retriever searches authorized candidates, deduplicates passages and preserves distinct evidence
   for compound questions. The grounded prompt has room for five sources. Published versions and
   current scope checks determine whether a vector result may be reused.
3. A one-off question may use explicit reply preferences. Chat may also supply bounded recent questions
   from the same session. These hints carry no permission or factual authority. A saved conversation ID
   passed to the one-off endpoint is for correlation only.
4. A process-local answer cache can share work for an identical account, scope set, operation,
   chat session, prompt and ordered versioned evidence. Previous questions or preferences,
   partial retrieval, web-enabled queries, unversioned sources and selected sensitive patterns
   cause a bypass. Pattern matching cannot identify every kind of personal data.
   Keys are digests. Values contain validated answer text and citations in process memory.
   Reuse omits provider usage so it cannot be charged to telemetry twice.
5. Live delivery rechecks evidence. Historical message hydration strips unavailable bodies, citation
   text and derived links. The browser receives a safe preview URL or an unavailable response.
   An authenticated source preview checks its version and section before returning content.
6. Private logs record counts, scores, duration, cache outcomes and provider usage. Keep the raw
   file restricted. The public log list excludes retrieval and answer-cache records. The
   [offline report](rag-log-report.md) summarizes the two kinds of cache separately.

## Verification and recovery

Use the [retrieval replay](rag-vector-cache.md) for ranking changes and the
[paired answer replay](rag-answer-cache-replay.md) for reuse and billing consistency.
The [memory checks](assistant-memory.md) reject missing and extra remembered facts.
The [safety set](assistant-safety-evaluation.md) counts unsafe acceptance and false rejection
separately. The cross-project check in the README treats any failure in these curated sets as
a regression. Synthetic fixtures do not measure production answer quality or provider charges.

For a minimal deployment use the ordinary question or chat endpoint with approved knowledge,
authenticated sessions and verified source previews. Keep the optional workflow disabled unless
multi-step checkpoint recovery is required. Set either cache bound to zero and restart the instance
to disable reuse if freshness checks fail. Compare the same cases before raising the similarity
floor or enabling a new embedding profile. Rebuild published materials through the approved
versioning process. A legacy snapshot cannot repair a managed publication.

The in-process cache and stream guard do not guarantee deduplication across replicas. Add a durable
request ledger only if multi-instance retry evidence warrants it. Use a separately provisioned
test PostgreSQL service for multi-connection locking and load tests. The local database replays
exercise real migrations and SQL with a serialized engine.
