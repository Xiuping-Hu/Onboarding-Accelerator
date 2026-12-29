# Choose an assistant integration for another project

Start with [the offline panel](../integrations/host-example/panel.mjs) if the project
already owns its interface. It calls the built browser SDK and displays one answer at a
time. The example demonstrates local reuse with synthetic data. External adoption,
production sign-in and provider availability remain unverified.

## Choose the smallest entry point

| Host need                                         | Use                                                         | What the host still owns                                                                                                                                                                            |
| ------------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A single question in a help page                  | [`askAssistant`](../packages/assistant-sdk/ask.ts)          | Submit on user intent and display the validated JSON answer. An optional `conversationId` provides correlation only. There is no saved-turn recovery.                                               |
| Continue a saved conversation                     | [`sendAssistantChat`](../packages/assistant-sdk/index.ts)   | Obtain the authorized session, keep its last server snapshot and coordinate cancellation, refresh and the display.                                                                                  |
| An existing stream consumer only needs framing    | [`decodeEventStream`](../packages/assistant-sdk/sse.ts)     | Handle transport, identity, body validation and recovery yourself. Prefer the chat helper for saved replies.                                                                                        |
| Choose existing UI controls                       | [Component tags and ledger](assistant-components.md)        | Map fixed tags to local views. Record a use only after display. Version 1 counters are per ledger, with no server telemetry.                                                                        |
| Review formatted input in React                   | [Slate draft editor](../integrations/slate-draft/README.md) | Match the package's React peers. Keep marks and undo history local. `onConfirm` supplies plain text to an editable composer. A separate Send action submits it.                                     |
| Show a read-only answer with numbered citations   | [OpenUI Lang adapter](../integrations/openui/README.md)     | Use the current authorized Ask response or assistant message. The adapter verifies a fixed subset and renders text and citation titles. It provides no links, tools or arbitrary program execution. |
| Hand a passage from another page to the workspace | [Browser extension](browser-extension.md)                   | Pair an already signed-in workspace tab, review the passage, then use or discard the imported draft. The extension has no assistant transport or independent session.                               |

## Try the standalone browser demo

Use Node 24 from the repository root. With the repository dependencies installed,
`node packages/assistant-sdk/check.mjs` prepares the standalone module and declarations
in `packages/assistant-sdk/dist/`. Skip that step if the current SDK build is available.
The [browser host](../integrations/host-example/browser.mjs) bundles only the SDK and
plain browser code. It uses the repository's esbuild for packaging and jsdom for tests.
React, an assistant UI package and a server process are unnecessary.

```sh
node integrations/host-example/build.mjs
node --test --test-concurrency=1 integrations/host-example/browser.test.mjs
```

Open `integrations/host-example/dist/index.html` directly in a modern browser. Select
a scenario, Tab to **Run demo** and press Enter. Cancel with Escape or the **Cancel**
button. Each run uses a fixed question and a new in-memory [simulator](../integrations/host-example/simulate.mjs).
The self-contained page blocks network access, accepts no user text and stores no history.
Rebuild it after changing the example or its SDK.

| Scenario                                  | What to check                                                                                                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Receive a reply in parts                  | The first incomplete status waits for its blank line. Processing appears after that delimiter. A split UTF-8 character in the message cannot expose a partial answer or source. |
| Disconnect and recover                    | The stream ends mid-frame. Two unchanged reads precede the matching saved turn. The SDK sends a single POST. Cancelling during the wait stops further reads.                    |
| Mismatched frame ID or another saved turn | The frame or recovered message disagrees with the handshake. The page clears the old answer and sources and announces a verification error.                                     |
| Server error                              | A terminal error shows a fixed message. No raw payload or unverified answer is displayed.                                                                                       |

Only the [server's processing event](chat-stream.md) provides live server progress.
The connection and recovery notices describe local transport state. The response arrives
as a single saved message. Simulated chunk delays provide no evidence of token latency.

### Use the stream helper on a trusted origin

Keep the standalone demo offline. In an authenticated browser project, copy
[`stream.mjs`](../integrations/host-example/stream.mjs) beside the built SDK and adjust
its import to the copied `index.js`. Supply the latest authorized server snapshot and
use a fresh abort controller for each deliberate send. For example, the host can call
this function with its own state and display callbacks.

```js
import { sendStreamTurn } from './stream.mjs';

export function requestReply(session, message, signal, progress, replaceHistory) {
  return sendStreamTurn({
    session,
    message,
    signal,
    progress,
    onHistoryRedacted: replaceHistory,
    fetch: (path, init) => globalThis.fetch(path, { ...init, mode: 'same-origin' }),
  });
}
```

Map `connected`, `processing` and `checking` to local status text. The helper observes
only the first complete SSE record on a cloned response. The SDK reads the original,
validates the terminal event and checks saved history if interrupted. This strict
example requires the SSE handshake ID even for recovered results. For older servers
or JSON, use the [general panel](../integrations/host-example/panel.mjs) below.

Clear previous output at the start. On success, replace the snapshot with
`reply.session` from the returned `{ reply, recovered }`. Render `reply.message.content`
and the titles and excerpts from `reply.sources` with `textContent`. On a redaction,
replace history immediately, including all references. On cancellation, failure or
session change, discard pending output and reload authorized state before another
send. Abort the controller before unmounting or switching accounts. A local abort
cannot roll back a server write.

## Verify the general panel offline

```sh
node --test --test-concurrency=1 integrations/host-example/demo.mjs
```

The [fixture](../integrations/host-example/demo.mjs) supplies a local Fetch-compatible
function with no network fallback. It exercises the real SDK. Check these outcomes.

1. One Ask POST returns cited JSON. Two simultaneous Send calls result in one chat POST.
   The SSE handshake reserves a reply ID, then the stream stops. The first GET sees
   unchanged history and the second confirms the matching saved reply.
2. A newly withdrawn prior answer clears the view even when the new reply is missing.
3. A denied read or another tab's answer to the same question cannot replace the display
   with private or unrelated content. Further chat sends require a fresh session.
4. Closing the host during a pending read prevents a late response from repainting it.

For the optional path, first follow the independent install and build instructions for
[Slate](../integrations/slate-draft/README.md) and [OpenUI](../integrations/openui/README.md).
Only their built entry points are imported by this extra check.

```sh
node integrations/host-example/demo.mjs --components
```

This repeats the four checks and adds a fifth. A marked Slate value becomes a plain
question through `toPlainText`. Conversion issues no request. Explicit submission sends
only the message and web search setting. The official OpenUI Lang parser checks the saved
answer and its citation before the host uses the resulting paragraph. This verifies the
data handoff. The editor's interactive behavior has its own package tests.

## Move the panel to a browser host

Copy the SDK `dist/` folder and `panel.mjs` into the host. Update the import at the top of
`panel.mjs` to the copied `index.js`. Serve them on the authenticated application origin.
The SDK does not create accounts or sessions. The workspace obtains its initial snapshots
through [its session API](../apps/web/src/features/workspace/api.ts). An Ask-only host
can omit `session` and expose only the Ask button.

```js
import { createAnswerPanel } from './panel.mjs';

export function mountAnswer(target, session) {
  return createAnswerPanel({
    session,
    fetch(path, init) {
      const url = new URL(path, location.origin);
      if (url.origin !== location.origin) throw new TypeError('Unexpected assistant origin');
      return globalThis.fetch(url, { ...init, mode: 'same-origin' });
    },
    display(view) {
      if (view.state !== 'ready') {
        target.textContent = view.state === 'checking' ? 'Checking for a saved reply…' : '';
        return;
      }
      const { input } = view;
      target.textContent = input.kind === 'ask' ? input.response.answer : input.message.content;
    },
  });
}
```

Call `panel.ask(text)` or `panel.send(text)` from a deliberate user action. The minimal
display above shows text. A citation-aware display can call
`renderOpenUIAnswer(target, view.input)` in the ready branch instead. Use fixed UI copy
for `denied`, `refresh`, `failed` and `unavailable`. Replace the entire prior view, including
citations and previews. Call `panel.close()` before switching session or account or
unmounting. Construct a new panel with fresh authorized state after a denial or refresh.

### Authorization and transport checks

- Keep the browser's existing same-origin credentials and redirect policy. Preserve the
  SDK's URL, method, body, headers, `AbortSignal`, response headers, stream and HTTP status.
  No automatic POST retries, hard-coded identity, copied cookies or model keys are needed.
  An unrelated origin needs an approved integration boundary before sending real requests.
- Forward `x-assistant-message-id` and the terminal frame's own ID unchanged. The SDK
  matches these against the saved assistant message. A disconnect before the handshake
  or an older server can lack this ID. Two identical questions can then be ambiguous.
- The [stream protocol](chat-stream.md) sends processing status and one saved reply.
  Recovery checks the session immediately and, while unchanged, up to three more times
  after 250, 750 and 1,500 ms. HTTP failures, explicit error frames and cancellation
  stop recovery. A late save is possible. Reload the session before manually resending.
- The [workspace controller](../apps/web/src/features/workspace/controller/useWorkspaceChat.ts)
  coordinates several sessions and updates the stored transcript. Its
  [message mapping](../apps/web/src/features/workspace/assistantMessageMapping.ts) also
  removes unavailable evidence before Markdown display. The example deliberately owns
  one panel and one active request. It drops an unconfirmed chat snapshot and requires
  remounting. Use the workspace pattern for a persistent multi-session interface.
