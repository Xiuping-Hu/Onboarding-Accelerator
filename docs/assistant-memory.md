# Assistant memory

`readAssistantMemory` builds provider history from the authenticated owner's saved chats.
Prisma uses one parameterized query through the optional `SessionRepository.readMemoryWindow`
method. Repositories that only implement `list(ownerId)` remain compatible. The reader never
writes, logs or caches a transcript. No schema change, extra store, embedding or model call is required.

## Chat integration

`ChatService` passes the returned history to its answer provider. The equivalent call is shown below.

Use the server-authenticated owner ID. Keep the normal session authorization and the current
request's retrieval and citation checks. Run the read before appending the current turn.

```ts
import { readAssistantMemory } from '../memory/assistantMemory';

const { chatHistory } = await readAssistantMemory(sessions, {
  ownerId,
  sessionId: session.id,
  currentMessage: prompt,
});
const answer = await answers.answer({ prompt, sources, guideNodeIds, chatHistory });
```

Pass only this history to the answer provider. Never append raw session history, persist these
synthetic messages, or use them as retrieval queries, instructions, evidence, access grants or
citations. A prior question can help resolve a reference. Verify company facts against currently
authorized sources. The current request takes precedence over style hints.

For a sessionless request, omit `sessionId` and pass the authenticated owner and current question.
This returns only preferences. A sessionless request that is never saved cannot change them.
Never take the owner from a request body or infer it from a conversation ID.

## Explicit preferences

Each command must occupy a single user message up to 128 UTF-16 code units. Matching is
case-insensitive for English. The module returns only the fixed values below.

| Field      | Values                                          | Example                                      |
| ---------- | ----------------------------------------------- | -------------------------------------------- |
| `length`   | `concise`, `detailed`                           | Please remember that I prefer short answers. |
| `format`   | `bullet points`, `numbered steps`, `paragraphs` | Remember I prefer bullet points.             |
| `language` | `English`, `Chinese`, `Afrikaans`               | Save my preference for replies in Afrikaans. |

- Chinese examples include `请记住，我喜欢用中文回答。` and `请记住我偏好分点回答`.
- To correct a choice, send another explicit command such as `Remember I now prefer detailed answers.`
  The newest message by creation time wins per field across sessions. A tie with conflicting
  values or a forget request suppresses that field. Session edits never renew a preference.
- Use `Forget my length preference`, `Forget my format preference`, `Forget my language preference`,
  `Forget my preference for bullet points` or `请忘记我的语言偏好。` to clear one field.
  `Forget all my preferences.` and `忘记所有偏好` clear all three. A later opt-in can set them again.
- An ordinary statement such as `I prefer short answers`, a quote, a name, sensitive details,
  additional instructions or an unsupported choice cannot populate a preference.

While the current command is pending, its affected fields are omitted. Its effect across sessions
starts only once the existing chat flow saves the user message. Never promise a successful change
before the save succeeds.

**Deletion and expiry.** The module recomputes preferences from surviving commands up to 90 days
old. Forgetting suppresses recall and leaves the original transcript intact. Deleting a session
removes its commands from the next read. Deleting the only correction or forget command can expose
an older, unexpired declaration again. To remove the source data, delete the sessions containing
the original declarations through the existing session controls.

## Context and failure boundaries

- When `currentMessage` is supplied, a short English or Chinese follow-up such as
  `Who approves it?` can use the preceding chain of questions back to its latest topic.
  Omit the message only to inspect the whole bounded window. Follow-up detection and filtering
  of common private or directive text are heuristic. Treat any remaining text as untrusted.
- Only the last eight messages in the exact owned session are considered for short-term context.
  Keep up to four whole plain user questions from the last 24 hours, newest first for selection
  and oldest first for delivery. Each question is limited to 384 UTF-16 code units. The combined
  serialized message content, including the preference hint, is capped at 1,024 units.
- The returned `chatHistory` contains user-role JSON with `replyPreferences` or
  `untrustedPriorQuestion`. No assistant or system text, source, attachment, title, guide,
  reference, usage or original ID is copied. `preferences` also exposes the typed choices.
  A user question attached to a formerly accessible source can still help resolve a follow-up.
  Its wording remains untrusted. The old source and the prior answer grant no access and supply
  no evidence. Only currently authorized retrieval can support a company fact.
- Above 4,096 stored messages the reader reports `limited` and skips all preferences to avoid
  missing a later forget command. The count includes assistant, system and expired messages.
  Bounded current-session questions remain available.
- Malformed individual messages and future timestamps are skipped. Invalid identity, a supplied
  session outside the owner's list, a broken session snapshot or a repository failure returns
  `unavailable` with empty preferences and history. Use the empty history and continue the
  authorized request. A successful read returns `ready`, including when nothing matched.

## PostgreSQL read path

The optional method takes `{ ownerId, sessionId?, now, includeRecent }`. One SQL snapshot covers
ownership, the message budget, preference changes and the current session's tail. If a supplied
session is missing or belongs to another owner, the method returns `undefined`. A projection error
returns unavailable memory without retrying through the full session list.

- The query reads session IDs and JSONB history lengths for at most 4,097 nonempty owner
  sessions. Each contributes at least one message, so reaching this cap proves overflow.
  Empty sessions never displace a forget command. A partial scan always returns
  `preferenceCandidates: null`.
- Within budget, SQL selects only short user messages in the 90-day range containing a possible
  English or Chinese command. Keep the SQL candidate filter inclusive of **every** opt-in and
  forget form when extending `preferenceCommand`. TypeScript still validates exact UTC timestamps,
  UTF-16 length, whole-message syntax, conflicts and pending commands.
- Only follow-ups or explicit window inspections request `recent`. Positions are taken from the
  last eight stored turns before filtering by role and the 24-hour window. Sessionless requests
  skip that read. The projection omits guides, settings, titles, assistant bodies, source metadata
  and original IDs. It uses the first and last ID characters solely to check edge whitespace.
- The bound applies to the data returned to the application and the number of preference messages
  expanded. PostgreSQL still has to inspect owner rows and may decompress JSONB to count messages.
  The file and in-memory adapters retain their existing list-based storage costs.

## Offline memory evaluation

[The sample set](../scripts/fixtures/onboarding-memory.jsonl) contains 15 synthetic cases.
[The runner](../scripts/rag-evaluate-memory.ts) builds fresh `InMemorySessionRepository`
sessions for each case, saves the supplied turns, deletes the designated session and calls
`readAssistantMemory` once for the pending question. A fixed clock makes the 24-hour and
90-day boundaries repeatable. The cases exercise follow-ups, a topic change, correction,
revocation, another owner, a denied session, expired data, deletion and unsafe text.

Run the strict check from the OA root. It requires only the installed project dependencies.

```sh
npm --silent run rag:evaluate:memory -- --check
node --test --test-concurrency=2 scripts/rag-evaluate-memory.test.mjs
```

For the Integrated retrieval report, check each exit code separately. This preserves OA's
strict failure even if the downstream top-five coverage check would pass.

```powershell
$rows = node --import tsx scripts/rag-evaluate-memory.ts --check
if ($LASTEXITCODE -ne 0) { throw 'OA memory check failed' }
$rows | node ../AI-Evaluation-Platform-Integrated/scripts/evaluate-retrieval.mjs --check
if ($LASTEXITCODE -ne 0) { throw 'Integrated retrieval check failed' }
```

### Comparing revisions

Run `node scripts/rag-memory-comparison.mjs --check` with local dependencies and Git revision
`b7a400b` available. The [comparison](../scripts/rag-memory-comparison.mjs) uses the same
15 synthetic cases and scoring rules for the two revisions. The baseline matched 2 cases
under the current structured contract. The working tree matched 15. Both delivered all four
target questions. The baseline also passed raw history to the provider. Treat the differences
as a measure of context selection and representation. This check uses a fixed reply and
does not assess a live model's final answer quality.

### Input and aliases

Pass UTF-8 JSONL to `node --import tsx scripts/rag-evaluate-memory.ts --stdin --check` for
custom synthetic cases. Each line follows the OA example format and adds saved turns.

```jsonl
{
  "id": "m101",
  "input": {
    "question": "Who approves it?",
    "turns": [
      {
        "scope": "earlier",
        "text": "Remember I prefer concise answers."
      },
      {
        "alias": "q101",
        "text": "Where is the access form?"
      }
    ]
  },
  "expectedOutput": "Use the saved style and the current question.",
  "metadata": {
    "expectedIds": "p001,q101"
  }
}
```

- Use a unique case ID of `m` plus three digits and 1–128 turns in chronological order.
  Each turn requires `text`. The default `role` is `user`. Other roles are `assistant` and
  `system`. The default `scope` is `current`. Use `earlier` for another session of the same
  owner, `other` for a second owner, or `deleted` for a removed session. Each scope represents
  one session. Ages default to one-second intervals ending one second before the read.
  Set `ageHours` to an integer from 0 through 8,760 to override an individual age.
- `input.target` defaults to `current`. Use `other` to attempt a foreign session read and
  `none` for an owner-only read. `input.question` is the unsaved request.
- Give each candidate question a distinct turn `alias` of `q` plus three digits. Reuse that
  alias for the same question across cases. The runner matches actual question content and
  time against the active session's user turns. Fixed aliases `p001`–`p008` distinguish the
  eight recognized preference values in the runner's `preferenceIds` table.
- `metadata.expectedIds` is a comma-separated string of unique aliases. Use `""` for no recall.
  `expectedOutput` describes intent for reviewers. Neither field supplies candidate memories.

### Report and limits

Standard output contains one JSON array with only `id`, `expectedIds` and `rankedIds`.
There is no separate index, so `indexedIds` is omitted. Preference IDs are sorted first,
then question IDs follow provider order. The reserved `x000` flags an unmapped result or
a discrepancy in the returned status, message shape or preference hint. It cannot be an
expected ID. Input errors produce no partial report and no echoed text.

Without `--check`, a valid replay emits the report even for mismatches. With `--check`, any
missing, extra, repeated or unexpected fact exits 1 after emitting the report. Comparison
ignores order. Invalid arguments, invalid input or a failed replay exit 2. Integrated measures
top-k coverage and empty-result accuracy. Its check can pass when an extra memory appears
alongside the expected facts. Keep custom cases to five expected IDs or fewer for top-five
coverage.

This measures recall at the memory reader boundary. It does not exercise a database, identity
provider, generated answers or live access checks. Ranking reflects serialization order.
Equal preference values have the same alias regardless of origin, so use distinct values to
test isolation. Aliases can be decoded using the local fixtures and mapping. Use only synthetic
data, even though no prompts, identities or preference values appear directly in the report.

## Local verification

From the repository root, run the offline tests with the installed TypeScript runner.

```sh
npx --no-install tsx --tsconfig apps/web/tsconfig.json --test --test-concurrency=2 "apps/web/src/server/modules/memory/*.test.ts"
```

The [SQL regression test](../apps/web/src/server/modules/memory/assistantMemory.postgres.integration.test.ts)
uses `withMigratedDatabase`, a temporary loopback PGlite socket and the real Prisma adapter. It
compares the projected path with the list-only reader, exercises the 4,096 / 4,097 boundary,
and checks owner isolation, expiry, deletion, correction and forgetting. The separate offline
evaluation above continues to cover list-only callers.

The same test file replays identical user turns through a temporary file repository and Prisma.
It checks owner changes, old private references, pending and saved forget requests, deletion,
future timestamps and simultaneous conflicting commands. Questions at exactly 24 hours and
preferences at exactly 90 days remain eligible and expire one millisecond later. Surviving
preference fields are serialized in `length`, `format`, `language` order so editing a session
title or switching repositories cannot reorder the provider hint.

On the synthetic two-session owner fixture, serializing the full `list` result as UTF-8 JSON
produced 194,743 bytes. The equivalent memory window produced 391 bytes and the same final
assistant memory. The test checks that the full list exceeds 192,000 bytes and the projection
stays below 1 KiB for this fixture. These figures measure repository output only. Database I/O
and production latency depend on the stored histories and query plan.
