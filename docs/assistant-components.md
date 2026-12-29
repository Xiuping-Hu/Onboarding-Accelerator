# Local assistant component tags

This is a local version 1 addition to the [browser SDK](assistant-sdk.md) for OA 243.
It makes no OpenUI compatibility claim. It leaves the HTTP bodies, SSE records and chat
options unchanged. An existing client can opt in after it receives an answer or displays a
saved message. No framework, credentials or separate service are required.

## Choose a display

Import the helpers from the same SDK entry point as `askAssistant` and `sendAssistantChat`.
The host supplies the input kind. Use the current authorized response or message and
the host's own suggested questions.

```ts
import {
  matchAssistantComponents,
  type AskResponse,
  type ChatResponse,
} from './packages/assistant-sdk';

export function askTags(response: AskResponse) {
  return matchAssistantComponents({ kind: 'ask', response });
}

export function chatTags(message: ChatResponse['message']) {
  return matchAssistantComponents({ kind: 'chat', message });
}

const questions = ['What should I focus on next?', 'Which resources can help me?'];
const showSuggestions = matchAssistantComponents({ kind: 'suggestions', questions }).includes(
  'suggestions',
);
```

The returned array is frozen. Match on these fixed strings to choose existing local views.

| Tag                 | When to use it                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `text`              | Show authorized text with a text node or a reviewed Markdown renderer.                                                           |
| `sources`           | The answer has validated evidence. Older chat messages can have an aggregate source list without paragraph bindings.             |
| `citations`         | Place source controls beside the matched paragraphs. This requires `sources` and consistent citation segments.                   |
| `roadmap-reference` | A user message includes named roadmap references.                                                                                |
| `roadmap-focus`     | An assistant message has focus step IDs. Show the related-step indicator.                                                        |
| `suggestions`       | The host supplied a nonempty list of question strings. Require a user action to send one.                                        |
| `unavailable`       | Show fixed safe copy in place of a withdrawn, malformed or unsupported answer. Suppress its text, source controls and map hints. |

The matcher produces no HTML, commands, component names from the payload, URLs or callbacks.
Never use message fields to resolve an import or execute an action. A tag grants no access.
After recovery or `onHistoryRedacted`, replace old messages and recompute tags from the
replacement snapshot. Discard old previews and links. Never use the ledger to rebuild text.

The [workspace message adapter](../apps/web/src/features/workspace/assistantMessageMapping.ts)
applies this policy to the external chat runtime and the custom Markdown preview.
Both discard the earlier text and evidence on redaction or conflicting citations.
The server still resolves access on each authorized read.

## Track a host integration

`assistantComponentPatterns` is the frozen list of supported `{ tag, version }` pairs.
`createAssistantComponentLedger()` starts with all of them. To model a smaller client,
register only the controls it implements. The following host supports aggregate sources.

```ts
import { createAssistantComponentLedger, type AskResponse } from './packages/assistant-sdk';

const ledger = createAssistantComponentLedger([]);
ledger.register([{ tag: 'sources', version: 1 }]);

export function displayAnswer(response: AskResponse, target: HTMLElement) {
  const input = { kind: 'ask', response } as const;
  const tags = ledger.match(input);
  target.textContent = tags.includes('text') ? response.answer : 'Answer unavailable.';
  if (tags.includes('sources')) {
    const count = document.createElement('small');
    count.textContent = ' Sources (' + response.sources.length + ')';
    target.append(count);
  }
  ledger.record(input);
}
```

- `register(patterns)` accepts version 1 descriptors only. Unknown tags, additional fields,
  unsupported versions and duplicates within or across registrations reject the whole batch.
- `match(input)` filters the same pure classification to registered features. Safe text and
  unavailable fallbacks always work. Missing suggestion support yields an empty array.
- `record(input)` explicitly counts each matched registered tag once. Call it after a
  committed display. Repeated calls count repeated uses, so keep it outside render loops.
  Host suggestions count toward chat.
- `snapshot()` returns frozen rows with `tag`, `version`, `askUses` and `chatUses`. Counts
  describe local calls only. No messages, questions, source details, user or session IDs are
  retained or transmitted.
- `clear()` drops this instance's registrations and counters. Other instances and earlier
  snapshots are independent. Re-register the required patterns before reusing the ledger.

Run `node packages/assistant-sdk/check.mjs` from the repository root to build and test the
standalone browser module. The local tests exercise the Ask controller, a saved SSE reply,
withdrawn evidence, unsupported inputs and independent ledgers.
