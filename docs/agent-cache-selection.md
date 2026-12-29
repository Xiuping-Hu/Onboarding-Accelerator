# OA 340 · Agent cache eviction

**Keep LRU as the default for both application caches.** Segmented LRU (SLRU) preserved two
frequent questions through a stream of one-off requests. It also held on to those questions
when demand shifted, causing six extra searches and six extra generations in the shift fixture.
These are synthetic counts. The relative frequency of those traffic patterns in production is unknown.

Here KV means key-value entries in an application process. A model's attention KV cache
stores key and value tensors for token generation. This comparison exercises application
lookups only. It makes no claim about model internals, historical performance, latency or cost.

## Where reuse happens

- [RagService](../apps/web/src/server/modules/rag/rag.service.ts) plans retrieval per query.
  Its 512-entry source registry stores routing markers for indexed sources. Opening an
  indexed source still goes through the live resolver. The [workflow](../apps/web/src/server/modules/rag-workflows/ragWorkflow.workflow.ts)
  also shares evidence within a request context using a WeakMap. Neither structure supplies
  cross-request query hits in this comparison.
- [Vector retrieval](../apps/web/src/server/pgvectorKnowledgeBase.ts) hashes prepared text,
  sorted distinct scopes, embedding profile, result limit and minimum score. The
  [reference cache](../apps/web/src/server/pgvectorRetrievalCache.ts) holds ranked IDs,
  scores and revisions. Every potential hit reloads rows and checks visibility, publication
  and row revisions. Failed validation requires another search.
- [Ask](../apps/web/src/server/modules/ask/ask.service.ts) and
  [chat](../apps/web/src/server/modules/chat/chat.service.ts) retrieve authorized evidence
  before consulting the [answer cache](../apps/web/src/server/modules/assistant/answerCache.ts).
  Its key includes operation, owner, session, scopes and the complete provider request.
  Reuse needs versioned knowledge, an eligible request and a reusable cited answer.
  History, web search, partial failures and missing evidence bypass reuse.
  Hits omit usage. An answer hit still incurs retrieval work.
- [Configuration](../apps/web/src/server/config.ts) defaults to 128 entries and a 60,000 ms
  TTL. The [container](../apps/web/src/server/bootstrap/appContainer.ts) gives each cache
  its own budget. Both expire entries on lookup at or after the deadline. Hits update
  recency without extending the deadline.

## Reproduce from the repository root

```sh
node --test --test-concurrency=1 scripts/agent-cache-comparison.test.mjs
node --import tsx scripts/agent-cache-comparison.ts
```

The [script](../scripts/agent-cache-comparison.ts) emits aggregate counts for 45 serial
requests per policy. Each row starts cold, with four entries per layer to force eviction
and a fixed 60,000 ms TTL. LRU evicts the least recently used key. SLRU admits
new keys to probation. A hit promotes a key into a protected segment of at most two entries.
Overflow demotes the least recently used protected key to the newest probationary position.
Eviction takes the oldest probationary key. Both segments share the four slots.

| Trace                     | Requests | Vector hits LRU / SLRU | Answer hits LRU / SLRU | Searches LRU / SLRU | Generations LRU / SLRU |
| ------------------------- | -------: | ---------------------: | ---------------------: | ------------------: | ---------------------: |
| Repeated Q&A              |       10 |                  8 / 8 |                  7 / 7 |               2 / 2 |                  3 / 3 |
| One-off stream            |       14 |                  2 / 4 |                  2 / 4 |             12 / 10 |                12 / 10 |
| Demand shift              |       13 |                  8 / 2 |                  8 / 2 |              5 / 11 |                 5 / 11 |
| Expiry and access changes |        8 |                  2 / 2 |                  2 / 2 |               5 / 5 |                  5 / 5 |

- Repeated Q&A alternates A and B four times, then a second owner asks A twice with
  identical scopes. The first lookup for that owner reuses references and generates a separate answer.
- The stream warms A and B twice, sends C through J once each in separate fresh chat
  sessions, then revisits A and B. Each first turn counts once. SSE frames and tokens
  do not create cache accesses.
- The shift warms A and B twice, then cycles through C, D and E three times. With A and B
  protected, each new key is evicted before its second request.
- The last trace reads A at 0, 59,999 and 60,000 ms, publishes a new version, repeats it,
  narrows scopes, removes all grants, then restores the original scopes with the source hidden.
  Both policies perform four simulated checks and reject two references. The request with
  no grants stops before either cache. A hidden source leaves no evidence, so the fixture counts one
  uncached generation and no reused answer.

The [tests](../scripts/agent-cache-comparison.test.mjs) compare every LRU decision against
the two actual cache classes with a controlled clock and synthetic callbacks. A single visible
version represents the database snapshot and row revision. The replay uses one vector lookup
per authorized request and a marker for each cacheable reply. It runs without SQL, a provider,
network traffic or real prompts. For concurrent in-flight joins see the separate
[pressure check](rag-cache-pressure.md).

Reconsider SLRU per layer if representative, authorized workloads show frequent revisits
after long scans. Compare search and generation counts separately under the same budget,
including shifts in demand. Preserve authorization, evidence checks and fixed expiry in either case.
