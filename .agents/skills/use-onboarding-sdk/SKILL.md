---
name: use-onboarding-sdk
description: Integrate, test or troubleshoot Onboarding Accelerator's browser SDK for single questions, saved chat, SSE recovery and source citations.
---

# Use the onboarding assistant SDK

Use [the SDK entry point](../../../packages/assistant-sdk/index.ts) and the
[browser examples](../../../docs/assistant-sdk.md). Run commands from the Onboarding Accelerator root.

## Choose the call

- Use `askAssistant({ question, webSearchEnabled: false }, { signal })` for one question. An optional `conversationId` is for correlation. Authentication determines the account.
- Use `sendAssistantChat({ sessionId, message, webSearchEnabled: false }, { signal, previousSession, onRecovering })` when the user wants to save a turn in their current session. Supply the last server snapshot before any optimistic UI changes. Send `referencedNodeId` only for a node selected by the user.
- Use the source module in this workspace. For an independent browser consumer run `node packages/assistant-sdk/check.mjs` and serve the generated ES module and declarations from `packages/assistant-sdk/dist/` on the application origin.

## Preserve session boundaries

Use the browser's existing same-origin session. Keep credentials out of snippets, URLs and logs. Local integration tests can inject a fixture fetcher through the options. A real saved chat changes history and can invoke a paid provider, so only submit the actual question when the request authorizes it.

The chat helper accepts JSON and SSE. With a prior snapshot it can reconcile an interrupted reply using up to four uncached session reads. It checks immediately and waits 250, 750 and 1,500 milliseconds between further reads while history and revision stay unchanged. If the list omitted a revision, the first read can supply it only when the history and `updatedAt` still match. Cancellation or a redaction stops polling. Do not automatically send another POST after disconnection or cancellation. Render the confirmed session once. If recovery is inconclusive, let the user refresh the session before sending again.

Use the validated citation segments and matching authorized sources in the response. When a refreshed server snapshot redacts an older reply, replace the displayed transcript with the authorized snapshot. If reconciliation fails, refresh the session before restoring earlier content. Show a plain unavailable state for withdrawn answers. Never reconstruct a link or passage from an earlier transcript.

## Check the result

Run `node packages/assistant-sdk/check.mjs` to build and exercise the browser bundle with local fixtures. For changes to saved chat or recovery, also run the workspace tests from `apps/web`.

```sh
node --import tsx --test src/features/workspace/api.test.ts src/features/workspace/controller/useWorkspaceChat.test.ts
```

Report which paths ran and whether the evidence came from fixtures or an authorized live request.
