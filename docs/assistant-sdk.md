# Assistant SDK

Use `askAssistant` for one question and `sendAssistantChat` for a saved conversation.
Both run in an authenticated page on the application's origin and use its existing session.
The SDK needs no API key, login flow, React runtime or server package. It requires Fetch,
Web Streams, TextDecoder and AbortController.

## Build and verify locally

With the repository dependencies installed, run this command from the repository root.

```sh
node packages/assistant-sdk/check.mjs
```

The check uses the existing TypeScript compiler and esbuild installed with tsx. It builds a
browser ES module, checks the generated declarations independently and tests the built module
against the application's ask controller and service. The tests supply a local identity,
retrieval results and an answer fixture. They need no login, provider or database.

For browser JavaScript, serve `packages/assistant-sdk/dist/index.js` alongside your page.
For TypeScript, copy the entire `dist` directory so that the declaration files travel with it.
The workspace itself imports [the source entry point](../packages/assistant-sdk/index.ts).
There is no published npm package.

## Ask once

This example assumes the page and the built `index.js` are in the same directory.

```js
import { askAssistant, AskError } from './index.js';

const controller = new AbortController();
try {
  const result = await askAssistant(
    { question: 'Where do I request access?', webSearchEnabled: false },
    { signal: controller.signal },
  );
  document.querySelector('#answer').textContent = result.answer;
} catch (error) {
  if (!controller.signal.aborted) {
    document.querySelector('#answer').textContent =
      error instanceof AskError && error.status === 401
        ? 'Sign in to ask a question.'
        : 'The answer is unavailable.';
  }
}
```

`askAssistant` posts JSON to `/api/ask` once. Only `question`, optional `webSearchEnabled`
and optional `conversationId` are sent. The server determines the user from the authenticated
session. A conversation ID supplies context for logging and grants no access to a session.
The request follows no redirects and performs no automatic retries or recovery reads.
Use `controller.abort()` to cancel. Invalid input raises `TypeError`. An `AskError` carries
the HTTP status when available and excludes error response bodies.

The [local round-trip test](../packages/assistant-sdk/sdk.test.mjs) also sends
`conversationId: 'c1'`. The controller returns this JSON after resolving the cited source.

```json
{
  "answer": "Use the portal.",
  "sources": [
    {
      "id": "it",
      "title": "IT handbook",
      "excerpt": "Use the portal.",
      "href": "/api/sources/it"
    }
  ],
  "citationSegments": [{ "markdown": "Use the portal.", "sourceIds": ["it"] }],
  "usage": { "model": "fixture", "inputTokens": 6, "outputTokens": 2, "totalTokens": 8 }
}
```

Only cited sources may appear. Match each segment's `sourceIds` to the returned sources by ID.
IDs may repeat across segments. The Markdown paragraphs joined with a blank line must equal
`answer`. Plain answers can have empty source and citation lists. Usage is optional.
Display text as text or use a reviewed Markdown renderer. Use the validated `href` for
navigation when present. The raw `uri` field describes provenance.

## Send a saved chat message

This example uses an import relative to the repository root. Pass the last session received
from the server, before adding any local messages. Keep the snapshot unchanged while sending.

```ts
import { sendAssistantChat, type OnboardingSession } from './packages/assistant-sdk';

async function sendMessage(
  previousSession: OnboardingSession,
  message: string,
  signal: AbortSignal,
  onRecovering: () => void,
  replaceSession: (session: OnboardingSession) => void,
) {
  const result = await sendAssistantChat(
    { sessionId: previousSession.id, message, webSearchEnabled: false },
    { previousSession, signal, onRecovering, onHistoryRedacted: replaceSession },
  );
  if (result.session) replaceSession(result.session);
  return result;
}
```

The result is a `ChatResponse`. Replace both the stored snapshot and the visible messages
from `result.session` once. An older JSON response with only a message requires a previous
snapshot and one session read confirming the same assistant message ID. If that confirmation
is missing the request fails. The optional `fetch` setting
accepts a Fetch-compatible transport for tests or a host that resolves same-origin paths.
Do not configure the transport to retry mutations.

## Chat wire format

- The SDK sends one authenticated `POST /api/sessions/:sessionId/chat` with
  `Accept: text/event-stream`. Its JSON body contains `message`, `webSearchEnabled` and
  optional `referencedNodeId`. Redirects are disabled. A JSON response from an older server
  is consumed directly.
- For SSE, the client ignores processing status and keepalive comments. The server sends
  one `event: message` containing a JSON `ChatResponse` after saving the turn. The SDK checks
  the session and final assistant message, returns once and releases the reader. An explicit
  `event: error` terminates the request. Raw event or error text never becomes chat content.
- The SSE handshake supplies `x-assistant-message-id`, a UUID v4 reserved by the server
  for this reply. A successful message frame must carry its own matching `id` field.
  The SDK checks it against `message.id` and the final assistant message in the saved
  session. A malformed or reused header, missing frame ID or conflicting IDs end the
  attempt immediately. The SDK can still report verified redactions in the prior history.
- JSON, SSE and recovery snapshots use the same source, paragraph and citation checks as
  `askAssistant`. The reply's message and sources must agree with the saved assistant message.
  The session ID, distinct message IDs, question and selected reference must match.
- `decodeEventStream(stream, signal?)` is an async generator for independent consumers. It
  yields `{ event, id, data }`, joins multiple data lines and accepts LF, CRLF and CR across
  arbitrary UTF-8 chunks. It discards records without a terminating blank line and rejects
  invalid UTF-8. The general decoder preserves the last valid event ID across records.
  There is no event replay or token resumption.

## Recovery and cancellation

When a connection drops or the body ends without a complete reply, `previousSession` enables
an immediate uncached `GET /api/sessions/:sessionId`. The workspace shows a temporary checking
message. Only an unchanged history and revision for the same session allow another read.
If the session list omitted the revision, the first read can supply it when both history
and `updatedAt` are unchanged. Further reads must keep that revision until a new turn arrives.
The SDK waits 250, 750 and 1,500 milliseconds between reads and stops after the fourth GET.
A complete reply that only needs confirmation still gets one verification read. Cancellation
also interrupts a pending delay.
The saved history must have the same session ID, the prior messages in order, unique message
IDs and exactly one additional question and answer. The question and roadmap reference must
match the request. Revisions must advance when both snapshots include them.

Earlier messages retain their IDs, roles, timestamps and text. An assistant answer may
change to the server's fixed unavailable placeholder with `sourceLinkStatus: 'unavailable'`
and no evidence. Never render its old Markdown, excerpts or links. Access can change even
when the stored revision stays the same.

If the server redacts history but the new turn cannot be confirmed, `onHistoryRedacted`
receives the verified prior portion of that session. Replace the old history immediately and
keep this replacement if the promise rejects. Never restore an optimistic copy from before
the call. Discard any separately cached citations or previews for the removed evidence.

If confirmation fails, the workspace removes the temporary message and shows its fixed safe
retry text. HTTP errors, explicit stream errors and cancellation skip recovery. Calling
`AbortController.abort()` stops the client read. The workspace cancels pending reads when a
session is removed or the controller unmounts. A request already received by the server may
still finish. Refresh the conversation to check for late saves before manually resending.

Once the header arrives, every recovery read must match the reserved assistant message ID
before the SDK can return a saved reply. This prevents a second tab's answer to the same
question from being mistaken for this turn. Older servers and connections lost before
the headers arrive still use the history checks above. Without a known reply ID, two
identical questions with the same reference can remain indistinguishable. The SDK never
automatically resends a POST.

## Additional workspace checks

With the workspace dependencies and shared type declarations available, run from the repository root.

```sh
npx --no-install tsc -p packages/assistant-sdk/tsconfig.json --noEmit
cd apps/web
npx --no-install tsx --test --test-concurrency=2 src/features/workspace/api.test.ts src/features/workspace/controller/useWorkspaceChat.test.ts
```
