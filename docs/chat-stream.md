# Chat over server-sent events

Send one authenticated `POST /api/sessions/{sessionId}/chat` with the usual JSON body.
Use `fetch` so the request can carry both the body and the session cookie.

```http
POST /api/sessions/example/chat HTTP/1.1
Accept: text/event-stream
Content-Type: application/json

{"message":"Where is the handbook?","webSearchEnabled":false}
```

Only an explicit `text/event-stream` media type with positive weight opts in. Missing
`Accept`, wildcards and `text/event-stream;q=0` keep the existing JSON behavior.
Authentication, origin checks, rate limits and request validation run before streaming.
Failures at that point use the usual HTTP status and JSON error response.

## Reading the stream

A successful handshake returns HTTP 200 with `Content-Type: text/event-stream; charset=utf-8`.
The server reserves a fresh assistant message ID and returns it in
`X-Assistant-Message-Id`. It ignores client-supplied IDs, including `Last-Event-ID`.
Only the terminal message event carries an SSE `id` field. This ID must match the
header, the response message, and the saved assistant turn. Error events carry no ID.
The server immediately emits a status record and sends a comment every 15 seconds while
the reader keeps up. Neither carries chat content.

```text
event: status
data: {"status":"processing"}

: keepalive

```

Read UTF-8 records through the blank line delimiter. Network chunks can contain part of
a record or several records. The stream closes after one terminal event.

| Event     | Data                                                       | Meaning                                                                                               |
| --------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `message` | One complete `ChatResponse` JSON object                    | The service saved the turn and returned the authorized response, including its session and sources.   |
| `error`   | `{"code":"SESSION_NOT_FOUND"}` or `{"code":"CHAT_FAILED"}` | The session was unavailable or the operation failed. No exception details or partial answer are sent. |

The service can save a fallback answer when the provider is unavailable. That still
produces one `message`. The transport never splits the answer into simulated tokens.
The HTTP request log records the handshake. Its 200 status alone cannot confirm a saved turn.

## Interrupted delivery

While a streamed turn is running, another streaming POST for the same user and session
on the same application instance returns HTTP 409 with a JSON error. Closing the reader
does not release this protection until the chat service finishes. Different sessions can
run concurrently. The guard is local to the controller and stores no messages. It does
not deduplicate across instances, after completion or on the regular JSON path.

Use `sendAssistantChat` from `packages/assistant-sdk` with the last saved `previousSession`
from before the optimistic user message. Once the response headers arrive, the SDK
can distinguish two otherwise identical questions submitted in separate tabs by
checking the reserved ID. A response from an older server or a disconnect before
the handshake may lack this ID. Recovery then has only the history checks below.
This stream delivers one saved answer. It does not replay partial tokens.

If delivery breaks before a complete terminal
event, the SDK immediately reads `GET /api/sessions/{sessionId}` without caching. If the same
session still has the original history and revision, it waits 250, 750 and 1,500 milliseconds
between subsequent reads, for at most four reads in total. It accepts only one matching saved
turn. If a list omitted the revision, the first read may establish it when the history and
`updatedAt` are unchanged. A changed, redacted or inaccessible session stops polling. A late save can still fall
outside this window. Never replay the POST automatically.

An explicit cancellation, HTTP failure or terminal `error` ends the attempt without
automatic recovery. Disconnecting releases the heartbeat and request listener. Work
already started by the service may still persist, so reload the session before manually
sending the same question again.
