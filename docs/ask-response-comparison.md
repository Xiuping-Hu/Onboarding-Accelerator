# Ask response time with both caches off and on

**Local finding for row 212** — The same 576 measured requests needed 576 local answer calls with caching disabled and 24 with caching enabled. Embedding calls fell from 1,152 to 12. Both modes made 1,728 SQL reads. Response times moved in both directions. This experiment does not establish a consistent latency improvement.

Run from the OA root with the existing Node 24 dependencies installed.

```sh
node --test scripts/ask-response-comparison.test.mjs
```

The [test](../scripts/ask-response-comparison.test.mjs) launches the [comparison](../scripts/ask-response-comparison.ts) with a minimal process environment. It blocks network sockets, global fetch and environment files. The worker uses one in-memory PGlite instance with the vector extension and two test tables following the [retrieval fixture](../apps/web/src/server/pgvectorKnowledgeBase.integration.test.ts). No database server or Next process is started.

## Measurement

- Each pair uses new clients, one with the vector and answer caches disabled and one with both enabled. The same question, published passage, SQL engine, local embedding service and extractive answer provider serve both modes. There are no added sleeps, generation barriers or simulated latency.
- Two unmeasured pairs warm the runtime. Twelve measured pairs alternate which mode runs first. Each mode receives three waves of 16 concurrent requests per pair. Cold starts with empty application caches. Warm repeats the first user's question. The second user has identical source access and must generate an independent answer.
- Timing starts immediately before [askAssistant](../packages/assistant-sdk/ask.ts) and ends after the SDK reads and validates the response. Its injected in-memory transport calls [authenticateRequest](../apps/web/src/server/auth.ts), the [Ask controller](../apps/web/src/server/modules/ask/ask.controller.ts) and [AskService](../apps/web/src/server/modules/ask/ask.service.ts). Cookie verification uses synthetic session and user stores. The service runs pgvector retrieval and resolves authorized versioned links before returning the JSON response.
- Every timed reply must match the expected text, source, citation and version. After both clients have warm entries, disabling the source must yield an unsupported answer with no references for both users in both modes. Two additional anonymous requests must fail before retrieval. These six probes are outside the timings.

## One local run

Node 24.15.0, 192 responses per mode per row. Values are nearest-rank milliseconds pooled across the 12 pairs. The last column counts pairs where the cache-on wave had a lower p95. With 16 requests in a wave its nearest-rank p95 is the slowest request.

| Wave        | Off p50 | On p50 | Off p95 | On p95 | Off / on answer calls | Lower p95 pairs |
| ----------- | ------: | -----: | ------: | -----: | --------------------: | --------------: |
| Cold        |  32.268 | 32.867 |  37.858 | 37.024 |              192 / 12 |          5 / 12 |
| Warm        |  32.861 | 32.211 |  38.960 | 40.732 |               192 / 0 |          7 / 12 |
| Second user |  32.748 | 32.115 |  39.724 | 44.873 |              192 / 12 |          7 / 12 |

The pooled warm p95 increased by 1.772 ms despite seven pairs favoring the cache. All 576 enabled answers comprised 24 misses and 552 hits, with no pending generations joined. The authorization and citation checks still ran. The test asserts correctness and counts and imposes no timing threshold.

This measures SDK response time inside one process with a single synthetic passage. The database and runtime remain warm between pairs. The comparison excludes HTTP transport, Next middleware, rate limiting, real identity services, remote model latency and production load. See the [cache pressure check](rag-cache-pressure.md) for separate exercises of expiry, overlapping generation, failures and recovery.
