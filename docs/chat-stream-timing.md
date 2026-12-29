# Local chat stream timing

The [timing script](../scripts/chat-stream-timing.mjs) measures when a consumer can decode
a processing status and when the workspace receives a confirmed answer. The current
[stream protocol](chat-stream.md) sends one complete answer after saving. The status
contains no answer text, and the heartbeat is a comment. The SDK consumes both while
waiting for the message. This check does not measure a browser paint or a first answer token.

## Run locally

Use Node.js 24 with the repository dependencies installed. Run from the repository root.

```powershell
node scripts/chat-stream-timing.mjs
node --test --test-concurrency=1 scripts/chat-stream-timing.test.mjs
```

The first command takes about 18 seconds and prints one JSON object. The fixed scenario
accepts no arguments. A failed check or a 30-second deadline exits with code 1. Extra
arguments exit with code 2. Output omits questions, answers, source details and identifiers.
The [tests](../scripts/chat-stream-timing.test.mjs) advance a mock clock through the same
waits and check the missing-heartbeat deadline separately.

## What the measurements mean

Two fresh sessions share one in-memory repository and one real `ChatService`. Both use the
same synthetic question, retrieval result, answer provider and source authorization fixture.
The workspace's `sendChat` calls the SDK through an in-process transport. The transport sets
`Accept: application/json` for the JSON control. The actual chat controller negotiates the
response format and produces both replies. No Next server, external service or database runs.

The repository holds both saves until both requests reach the save step and the first
15-second SSE heartbeat arrives. Each clock starts just before its own `sendChat` call.
The calls start slightly apart and release together. Both must save one user and assistant
turn, match the returned reply to the stored message, and complete without a recovery GET.

| Field             | SSE                                                         | JSON                                         |
| ----------------- | ----------------------------------------------------------- | -------------------------------------------- |
| `firstFeedbackMs` | A parallel SDK decoder reads the complete processing status | The client confirms the complete JSON answer |
| `heartbeatMs`     | The observer reads the first keepalive comment              | `null`                                       |
| `savedMs`         | The in-memory save completes                                | The in-memory save completes                 |
| `terminalMs`      | The workspace client validates the reply                    | The workspace client validates the reply     |

One local wall-clock run on Node.js 24.15.0 produced these elapsed times in milliseconds.

| Transport | First feedback | Heartbeat |     Saved | Answer confirmed |
| --------- | -------------: | --------: | --------: | ---------------: |
| SSE       |          29.03 | 15,025.38 | 15,025.68 |        15,029.21 |
| JSON      |      15,015.39 |         — | 15,012.04 |        15,015.39 |

The controlled delay dominates both terminal times. The observation establishes that a
processing status is available during the wait. It cannot establish production speed,
rendering latency, network buffering or a reduction in model generation time.

## Recovery checks

Three independent sessions exercise the SDK's existing recovery policy. Each sends one POST.
Only an uncached GET of the original session may confirm a lost reply. A successful recovery
must match the reserved message ID, the saved turn and the authorized synthetic source.

| Case                | Transport behavior                                                                         | GETs | Saves | Answer confirmed |
| ------------------- | ------------------------------------------------------------------------------------------ | ---: | ----: | ---------------- |
| `lostFinal`         | Drop the final frame after a successful save                                               |    1 |     1 | Yes              |
| `timeoutBeforeSave` | Fail the body reader after status and release the save only after the first empty snapshot |    2 |     1 | Yes              |
| `missingSave`       | Lose the connection and fail the save                                                      |    4 |     0 | No               |

The simulated timeout is a transport read failure. Explicit user cancellation and a received
terminal error follow separate rules in the SDK. The script never issues a replacement POST.
Persistence here means a completed repository save followed by a session read. Disk durability,
real credentials, proxy behavior and production reconnection remain outside this check.
