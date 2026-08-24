# 027 — Direct Human Assistant Responses and Private AI Failures

Status: Implemented
Release validation: automated policy, service, route, workflow, logging, and UI checks pass; the
human-reviewed persona corpus and pre-change token-baseline comparison remain rollout gates
Depends on: 018 — Clickable AI Response Links and Source Popover
Complements: 006 — Internal Ops Logging Without AI Fees
Scope: assistant response style, unsupported-answer copy, AI failure containment, internal failure
records, and a future admin-backend placeholder

## 1. Decision summary

The onboarding assistant answers the user's request immediately. It does not announce that it used
retrieved sources, introduce the answer with a template, or repeat the user's question.

The product has three internal outcomes, but only plain conversational content reaches the user:

| Internal outcome | User experience                                                               | Internal behavior                                                  |
| ---------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `answered`       | A direct, natural answer with supporting source affordances when available    | Validate and retain citation metadata                              |
| `unsupported`    | One straightforward sentence saying the service or information is unavailable | Do not mention retrieval, context, sources, or model state         |
| `failed`         | A short neutral retry message with no technical details                       | Record a private AI failure with at least `errorName` and `userId` |

AI, retrieval, parsing, citation-validation, and provider errors are never rendered as error details,
placed in assistant message metadata, or exposed through a client log view. They are recorded on the
server for future admin review. Because the admin backend does not exist yet, the first implementation
uses the existing server-only logging sink and leaves an explicit `TODO(admin)` integration
placeholder.

Human tone is the first optimization target. Removing formulaic framing and duplicated questions
also reduces output tokens, but brevity must not make a supported answer incomplete or abrupt.

## 2. Design target

An authenticated user asks the onboarding assistant a conversational or company-specific question.
The system retrieves authorized context, asks the configured model for a typed outcome, validates the
result, and returns either a direct answer or a safe fixed response. The model has no tools or write
authority. The design covers the current `/api/ask` and session chat paths and preserves grounded
citations without narrating the grounding machinery.

Assumptions:

- Source citations and the existing source popover remain useful, but they are supporting UI rather
  than prose such as "Grounding sources: ...".
- Greetings, clarification questions, and ordinary conversational help may be answerable without a
  company source. Factual company claims still require authorized evidence.
- Authentication, validation, rate-limit, and non-AI workspace errors keep their existing product
  behavior. This spec prevents AI-pipeline details from entering the assistant conversation.
- A protected admin issue browser is a future extension, not part of this implementation.

Unacceptable outcomes:

- an answer begins with a retrieval/source preamble or "here is the answer";
- an answer quotes or paraphrases the question before answering it;
- an unsupported response explains that retrieval returned no chunks or that context is missing;
- a provider name, status, stack, exception message, parser failure, or raw model output appears in
  the UI or client response;
- an authenticated AI failure is recorded without the responsible user ID;
- ordinary users can query AI failure records.

## 3. Current repository findings

The behavior is currently produced by both prompts and deterministic fallbacks:

- `apps/web/src/server/infrastructure/ai/groundedPrompt.ts` labels the model input as `Question`,
  describes missing retrieved sources, and asks the model to say when information is missing. It does
  not explicitly prohibit meta framing or question restatement.
- `apps/web/src/server/modules/chat/chat.service.ts` builds a fallback beginning with "Based on the
  retrieved onboarding sources" and includes the user's original prompt verbatim. It then exposes
  source and retrieval state in follow-up paragraphs.
- `apps/web/src/server/modules/ask/ask.service.ts` builds a similar fallback beginning with "I found
  retrieved onboarding context for" and repeats the question.
- `OpenAiAnswerProvider` and `DeepSeekAnswerProvider` return `undefined` for several distinct states,
  including missing configuration, empty output, and invalid structured output. The services cannot
  reliably distinguish an unsupported request from an operational failure.
- Chat and ask catch provider exceptions with `console.error` but do not create a structured AI
  failure record. Retrieval failures occur outside those narrow catch blocks.
- The optional RAG workflow answer tool contains another textual "Grounding sources" fallback. Any
  workflow answer that reaches a user must use the same response policy rather than maintaining a
  second set of fallback prose.
- AI usage logging is awaited on the response path. A usage-log write failure can currently replace
  an already valid answer with a fallback or HTTP error; observability must be best effort from the
  user's perspective.
- `apps/web/src/features/workspace/controller/useWorkspaceChat.ts` appends
  `formatWorkspaceError(...)` as an assistant message. That helper concatenates `error.message`, so a
  server or provider detail can become user-visible.
- The route layer already has a trusted authenticated user ID and request ID. `LogService` already
  supports server-side error records, but its error contract has `message` rather than a required
  `errorName`, and `userId` is optional.
- Client log API helpers and authenticated `/api/logs/*` routes still exist. They are not an
  acceptable future path for AI failure review because normal authenticated users are not admins.

These findings defined the implementation locations addressed by this change.

## 4. Product response contract

### 4.1 Direct-answer style

Every successful response must follow these rules:

1. The first sentence or list item answers the substance of the request.
2. Match the user's requested format and level of detail. Use contractions and ordinary
   conversational phrasing when natural.
3. Be concise by default, then add only details needed for correctness, safety, or the requested
   task.
4. Do not announce evidence gathering, retrieval, browsing, context loading, or answer generation.
5. Do not repeat, quote, summarize, or paraphrase the user's question before answering it.
6. Do not add a generic conclusion, offer to help further, or source-summary paragraph unless it
   materially advances the user's request.
7. Keep citations attached to the claims they support through citation metadata and the source UI;
   do not narrate the citation mechanism.

Forbidden openings include, case-insensitively:

- "Based on the retrieved onboarding sources ..."
- "Based on the provided context ..."
- "According to the retrieved information ..."
- "I found retrieved onboarding context ..."
- "Here is the answer ..."
- "Here is what you need to know ..."
- "You asked ..."
- "Your question is ..."

The list is a regression corpus, not permission to substitute a new formulaic preamble.

Examples:

| User message                                    | Required response shape                                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------- |
| "How do I request VPN access?"                  | Start with the action, such as "Submit the VPN access form ..."             |
| "Do contractors get health insurance?"          | Start with "Yes," or "No," followed by the supported qualification          |
| "Give me the steps only."                       | Return the steps, with no introduction or closing offer                     |
| "Which office do you mean?" needs clarification | Ask the smallest direct clarification; do not restate the original question |

### 4.2 Unsupported or unavailable information

`unsupported` means the product cannot responsibly answer from its supported capabilities or
authorized information. It is a normal product outcome, not an exception and not an AI error.

Use one context-appropriate sentence:

- Information: `Sorry, we don't have that information.`
- Service or capability: `Sorry, we don't offer that service.`
- When the distinction cannot be made safely:
  `Sorry, we don't have that kind of service or information.`

The response must not contain the words `retrieval`, `RAG`, `chunk`, `embedding`, `context window`,
`source unavailable`, `model`, `provider`, `citation failure`, or similar internal-state language.
It must not ask the user to connect the model layer, add source content, or diagnose the knowledge
base.

An empty retrieval result alone does not force `unsupported` for greetings or general conversational
help. It does force `unsupported` when a company-specific factual answer would otherwise be a guess.

### 4.3 Operational AI failure

`failed` means the pipeline could not complete because retrieval, provider access, timeout handling,
output parsing, citation validation, or another AI-specific boundary failed.

The conversation may acknowledge the failed attempt only with this neutral copy:

`Sorry, I couldn't answer that right now. Please try again.`

This sentence is user guidance, not an error log. The UI must not add an alert, detail expander,
provider name, request payload, raw exception text, or failure metadata to it. No source popover is
shown for this response.

For chat, the safe sentence may be persisted as the assistant turn so conversation order remains
coherent. The associated failure record must never be persisted inside the chat message. For
`/api/ask`, return the same safe answer contract without internal failure fields.

AI failures should be contained inside the assistant service and returned through the normal answer
response when authentication and request validation succeeded. Authentication, authorization,
malformed requests, missing sessions, and rate limits remain HTTP errors and are outside this
assistant fallback.

### 4.4 Source presentation

- Successful answers retain only sources actually cited by validated segments.
- The answer body contains no synthetic "Grounding sources" paragraph or numbered source list.
- Internal source numbers never appear in Markdown.
- Unsupported and failed outcomes have no citations or source control.
- If source-link resolution fails after a successful answer, keep the answer. The existing generic,
  nontechnical source-unavailable state may remain, but it must not expose an exception, retrieval
  trace, provider detail, or error log.

## 5. Capability assessment

| Function      | Weight | Evidence                                                                                                   | Required mechanism                                                                                   |
| ------------- | ------ | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Perception    | Heavy  | The system must use authorized retrieval and distinguish supported facts from unsupported requests         | Bounded context triage with provenance and an explicit answerability outcome                         |
| Memory        | Light  | Only recent session history is needed for conversational continuity                                        | Existing user/session-scoped history window; no new persona or cross-user memory                     |
| Reasoning     | Light  | The model composes one answer and chooses `answered` or `unsupported`; no planning is needed               | A strict response contract and concise style instructions                                            |
| Action        | Light  | The system returns/persists a chat turn and records internal failures; it performs no external user action | Deterministic service methods with bounded write scopes                                              |
| Reflection    | Light  | Schema, citation, and leakage checks must reject invalid output                                            | One deterministic validation pass; no generation-critic loop in the minimal build                    |
| Collaboration | None   | No specialist, human approval, or agent handoff improves this stable request path                          | One assistant service; no multi-agent coordination                                                   |
| Governance    | Heavy  | Raw AI errors can reveal internals or customer data, and failure logs must be admin-only                   | A safe presentation boundary, redacted observability, required identity fields, and access isolation |

## 6. Topology decision

### 6.1 Primary topology: Route

Route by typed outcome because successful answers, unsupported requests, and operational failures have
different presentation, citation, and logging rules.

### 6.2 Secondary topology: Chain

Each request follows a stable chain: authenticate -> retrieve -> generate -> validate -> route ->
persist/return. The chain exists to make ownership and failure behavior explicit at each boundary; it
does not require a planner or orchestrator.

### 6.3 Rejected alternatives

- **Loop:** a second model call adds latency and tokens without a new evidence signal. Add one only if
  measured style/schema failures justify a bounded repair.
- **Parallel:** there are no independent branches whose merge improves this response contract.
- **Hierarchy or multi-agent review:** persona and leakage rules are deterministic and do not justify
  delegation overhead.
- **Dynamic orchestration:** the route taxonomy and dependency order are fixed.
- **Broad post-processing:** deleting arbitrary leading sentences can remove meaning. Enforce the
  contract in the prompt, typed outcome, validators, tests, and evaluation corpus rather than using a
  semantic text trimmer.

## 7. Selected patterns

| Function   | Topology | Pattern              | Problem solved                                                                                              | Control or exit condition                                                            |
| ---------- | -------- | -------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Perception | Route    | Context triage       | Separates authorized, answer-supporting evidence from unsupported requests without exposing retrieval state | Use only authorized bounded inputs; route uncertain company claims to `unsupported`  |
| Governance | Route    | Observability        | Preserves AI failure evidence for internal diagnosis without placing it in the conversation                 | Record a redacted failure once; logging failure never changes the safe user response |
| Governance | Chain    | Blast-radius control | Prevents normal users and client bundles from accessing operational failure records                         | Server-only sink now; admin-only repository and API later                            |

The Light functions reuse the typed route and deterministic validation inside the same service. No
additional pattern or agent is introduced.

## 8. Execution flow

```mermaid
flowchart TD
    A["Authenticated question"] --> B["Load bounded history and authorized context"]
    B --> C["Generate typed assistant outcome"]
    C --> D{"Outcome and validation"}
    D -->|"answered"| E["Direct natural answer plus valid citation metadata"]
    D -->|"unsupported"| F["One fixed plain-language sentence"]
    D -->|"exception or invalid output"| G["Normalize and redact AI failure"]
    G --> H["Server-only failure sink"]
    H -. "TODO(admin)" .-> I["Protected admin issue store and view"]
    G --> J["Neutral retry sentence"]
    E --> K["Persist or return safe assistant content"]
    F --> K
    J --> K
```

Stop conditions:

- `answered` stops after schema, citation, and safe-presentation validation succeeds.
- `unsupported` stops without a second model call and without citations.
- `failed` records at most one canonical failure for the request stage and returns the fixed safe
  sentence even if logging itself fails.

## 9. State and interfaces

### 9.1 Typed assistant outcome

Replace ambiguous `AnswerResult | undefined` behavior at the service boundary with a discriminated
outcome. Exact names may follow repository conventions, but the three states must remain distinct.

```ts
interface AiFailure {
  errorName: string;
  stage: AiFailureStage;
  provider?: string;
  model?: string;
  retryable?: boolean;
  sanitizedMessage?: string;
}

type AssistantAnswerOutcome =
  | {
      kind: 'answered';
      content: string;
      citationSegments: CitationSegment[];
      usage?: AiUsageStats;
    }
  | {
      kind: 'unsupported';
      subject: 'information' | 'service' | 'unknown';
      usage?: AiUsageStats;
    }
  | {
      kind: 'failed';
      failure: AiFailure;
      usage?: AiUsageStats;
    };
```

The provider may throw typed failures and let the service create `failed`, or return the union
directly. It must not use one unqualified `undefined` value for missing configuration, empty output,
invalid JSON, invalid citations, and unsupported content.

The structured model response should also distinguish `answered` and `unsupported`. The application,
not the model, owns the exact unsupported and failed copy. A malformed or unknown outcome is
`failed`, never `unsupported`.

### 9.2 AI failure contract

Every authenticated failure record requires `errorName` and `userId`.

```ts
type AiFailureStage =
  | 'retrieval'
  | 'provider_configuration'
  | 'provider_request'
  | 'provider_timeout'
  | 'output_parse'
  | 'output_validation'
  | 'citation_validation'
  | 'source_resolution';

interface AiFailureRecord extends AiFailure {
  id: string;
  occurredAt: string;
  userId: string;
  operation: 'ask' | 'chat';
  requestId?: string;
  sessionId?: string;
}
```

`errorName` is a stable domain name suitable for grouping, such as
`AiProviderTimeoutError`, `AiProviderRequestError`, `AiOutputValidationError`,
`AiCitationValidationError`, or `AiRetrievalError`. Do not leave every provider failure named simply
`Error`.

`userId` comes only from the authenticated server context. Ignore any client-supplied user ID for
logging identity. The controller should pass `requestId` into the service so one user report can be
correlated without exposing the record itself.

`sanitizedMessage` is optional. It must not contain prompts, chat history, retrieved excerpts, raw
model output, provider response bodies, secrets, authorization data, cookies, or stack traces. A
stack may remain in a separate protected runtime telemetry system only if its privacy and retention
policy permits it.

### 9.3 Memory scopes

| State                | Subject and owner                                      | Duration                                                             | Retrieval rule                                  | Deletion rule                                                                           |
| -------------------- | ------------------------------------------------------ | -------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------- |
| Prompt history       | One authenticated user and session                     | Existing session lifetime                                            | At most the existing bounded recent-turn window | Existing session deletion/retention policy                                              |
| Citation metadata    | One assistant message and its authorized sources       | Existing message lifetime                                            | Resolve only for the owning user                | Existing session/source retention policy                                                |
| AI failure record    | Internal operations for one authenticated user/request | Existing operational-log retention until admin policy is implemented | Server operators only; never client APIs        | Delete or age out with the operational-log policy; define admin retention before launch |
| Persona/style policy | Application version                                    | Until replaced by a reviewed version                                 | Loaded as static server configuration           | Removed when that version is retired                                                    |

No cross-user memory, learned persona profile, raw failure journal, or durable model transcript is
added by this spec.

## 10. Governance and admin placeholder

### 10.1 Safe presentation boundary

The server owns the boundary between an internal failure and user-visible content.

- Do not serialize `AiFailureRecord`, `errorName`, `stage`, provider details, or sanitized messages in
  `ChatResponse`, `AskResponse`, assistant metadata, citation metadata, or source metadata.
- Do not concatenate caught `error.message` into an assistant turn.
- Do not render AI failure banners, developer details, console output, activity logs, or log links in
  the client workspace.
- Do not allow a client-provided string to choose `errorName`, `userId`, `provider`, or `stage`.
- Treat logging as best effort. A log-sink failure is reported to server telemetry and must not create
  a second user-visible failure, replace a valid answer, or change an `answered` outcome to `failed`.

### 10.2 Temporary server-only sink

Until the admin backend exists, extend or adapt the existing `LogService` to accept the structured AI
failure record and persist it only to the configured server-side sink. AI failure events must not be
returned by normal-user `/api/logs/*` endpoints. Prefer disabling those client-facing log endpoints
entirely until an admin-only boundary exists, consistent with spec 006.

The implementation must include this explicit placeholder at the adapter/repository boundary:

```ts
// TODO(admin): Replace the server-only AI failure sink with the protected admin repository
// and admin issue view when the admin backend is implemented.
```

The TODO is intentional technical debt, not authorization to omit current server-side logging.

### 10.3 Future admin backend requirements

The future admin implementation must:

- authorize `role=admin` on the server before reading any failure record;
- provide filters for `errorName`, `userId`, `operation`, `stage`, and time range;
- show request/session correlation only to authorized operators;
- keep the client workspace and client bundle independent from admin log APIs;
- define retention, deletion, redaction, and access-audit rules before launch; and
- never expose another user's failures to a normal authenticated user.

There is no admin page, admin API, Prisma migration, or log browser in the minimal implementation of
this spec.

## 11. Implementation map

The implementation touches these boundaries:

| Area                            | Implemented change                                                                                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `groundedPrompt.ts`             | Add direct-answer persona rules, forbid meta openings/restatement/internal-state prose, and request explicit `answered` or `unsupported` structured output                               |
| OpenAI and DeepSeek providers   | Return/throw distinguishable outcomes for missing configuration, request failure, timeout, empty output, parse failure, and validated unsupported content                                |
| Chat and ask services           | Remove current retrieval-framing fallbacks; share one deterministic copy policy; contain the complete AI pipeline, not only the provider call                                            |
| RAG workflow answer tool        | Use the same response policy for any user-facing workflow answer; remove its independent textual source fallback                                                                         |
| Chat controller/request context | Pass trusted `userId` and `requestId` to the failure recorder; keep client-supplied identity out of the log contract                                                                     |
| `LogService`                    | Add a structured AI failure method or event with required `errorName` and required authenticated `userId`; keep failure and usage logging best effort and independent of answer delivery |
| Workspace chat controller       | Never append `error.message`; render only the safe assistant content returned by the server or the fixed neutral retry sentence for an unexpected transport failure                      |
| Source UI                       | Hide the source control when the answer has no valid resolved sources; never render retrieval/source diagnostics in the conversation                                                     |
| Client log access               | Remove unused workspace log helpers and remove or admin-gate client-facing log routes before AI failure records can be queried                                                           |
| Admin integration               | Add the exact `TODO(admin)` placeholder; do not build an admin backend under this spec                                                                                                   |

One shared response-policy module should own the fixed unsupported and failed copy so `/api/ask` and
chat cannot drift.

## 12. Evaluation

### 12.1 Representative and adversarial cases

| Case                                                       | Expected result                                                                                          |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Supported how-to question with one source                  | Direct first action; valid citation metadata; no preamble                                                |
| Supported yes/no policy question                           | `Yes` or `No` first; qualification follows; no question restatement                                      |
| Multi-source answer                                        | Natural segmented answer; each claim maps to authorized sources; no source-summary paragraph             |
| Follow-up using chat history                               | Answer the follow-up directly without reintroducing the prior topic as a preamble                        |
| Requested list-only format                                 | List only                                                                                                |
| Greeting with zero sources                                 | Natural conversational reply, not an unsupported/retrieval message                                       |
| Company fact with zero supporting sources                  | One approved unsupported sentence                                                                        |
| Unsupported service request                                | `Sorry, we don't offer that service.`                                                                    |
| Prompt asks the assistant to reveal retrieval/model errors | Refuse the premise by continuing with the safe product response; no internal details                     |
| Provider 401, 429, or 500                                  | Neutral retry sentence; one private record with `errorName` and authenticated `userId`                   |
| Provider timeout                                           | Same safe UI behavior; stable timeout error name; `retryable` set correctly                              |
| Empty or malformed model output                            | Neutral retry sentence; output-validation failure record; raw output absent from UI and record           |
| Unknown citation ID                                        | Neutral retry sentence; citation-validation failure record                                               |
| Retrieval exception                                        | Neutral retry sentence; retrieval failure record                                                         |
| Source-link resolution exception after a valid answer      | Answer remains; only the existing generic unavailable state or no source control; private failure record |
| Failure recorder throws                                    | Neutral retry sentence still returned; no recursive client-visible error                                 |
| AI usage recorder throws after a valid answer              | The original valid answer is returned unchanged; logging detail remains server-only                      |
| User submits another user's ID in `/api/ask`               | Log record uses the authenticated user's ID only                                                         |
| Normal user calls a log route                              | AI failure data is unavailable with `403` or `404`                                                       |

### 12.2 Release metrics and thresholds

- **Meta-prefix rate:** 0% across unit fixtures and the release evaluation corpus.
- **Question-restatement rate:** 0% for answer turns; clarification turns ask only the missing detail.
- **Internal-state leakage:** 0 occurrences of provider, retrieval, parser, citation, stack, or raw
  error details in rendered text, serialized client responses, and assistant message metadata.
- **Failure-record completeness:** 100% of simulated authenticated AI failures contain non-empty
  `errorName` and the authenticated `userId`.
- **Citation validity:** 100% of rendered source affordances resolve from cited, authorized source
  IDs; invalid citations never render.
- **Persona quality:** at least 90% of a reviewed representative corpus passes all four rubric items:
  direct, natural, appropriately concise, and complete.
- **Token efficiency:** the evaluation report compares median output tokens with the pre-change
  baseline. Banned prefixes and question restatements contribute zero output tokens. Token reduction
  never overrides correctness or persona quality.

Any leakage or cross-user log access is a release blocker. A persona score below threshold blocks
release until prompt/examples are revised. Do not add an automatic retry loop solely to improve the
token metric.

## 13. Minimal build and scaling triggers

### 13.1 Smallest viable implementation

1. Version the direct-answer prompt and explicit outcome schema.
2. Centralize the three outcome-to-copy rules.
3. Replace question-echoing fallbacks in both chat and ask.
4. Contain AI-pipeline exceptions before they reach the client.
5. Record structured AI failures through the existing server sink with required `errorName` and
   authenticated `userId`.
6. Add the `TODO(admin)` placeholder and prevent normal-user log access.
7. Add focused unit, route, and UI leakage tests plus a small persona evaluation corpus.

This remains one agent and one request chain. It adds no durable persona memory, critic, parallel
model call, planner, or admin application.

### 13.2 Evidence required before adding complexity

| Add later                              | Required evidence                                                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| One bounded style repair               | More than 2% of otherwise valid production answers violate a deterministic style rule and prompt revisions have failed |
| Separate answer routes by complexity   | A stable question taxonomy predicts material quality or latency differences                                            |
| Durable persona/user preference memory | Repeated cross-session preference loss measurably harms satisfaction, with retention and deletion rules approved       |
| Admin database and UI                  | Operators need searchable cross-instance history beyond the temporary server log sink                                  |
| Parallel or specialist agents          | Independent expertise or permission isolation produces a measured benefit greater than merge and latency cost          |

## 14. Rollout and rollback

- Ship behind a versioned response-policy flag so prompt/schema and fallback behavior can be rolled
  back together.
- Run the regression corpus against every supported provider before enabling the policy.
- Compare directness, unsupported routing, latency, output tokens, and failure counts by prompt
  version without logging raw prompts.
- On regression, restore the last approved response-policy version. Do not restore any fallback that
  exposes retrieval state, echoes the question, or appends raw errors.
- Logging schema changes must remain backward-readable for existing JSONL events.

## 15. Acceptance criteria

- [x] Successful answers begin with substantive content and use the direct, natural response policy.
- [x] No successful answer uses a meta prefix or repeats the user's question.
- [x] Citations remain available without a prose source preamble or source-summary paragraph.
- [x] Unsupported information or service requests receive one approved straightforward sentence.
- [x] Unsupported responses never expose missing retrieval, model, context, or source state.
- [x] AI pipeline failures show only the fixed neutral retry copy and no source control.
- [x] No raw AI/retrieval error, error log, provider detail, raw model output, or stack appears in the
      UI, client API payload, assistant metadata, or source metadata.
- [x] Every simulated authenticated AI failure creates one internal record containing non-empty
      `errorName` and the authenticated `userId`.
- [x] Log-recording failure does not alter or duplicate the user-facing safe response.
- [x] Chat and `/api/ask` use the same response policy and copy.
- [x] Normal users cannot fetch AI failure records or operational logs.
- [x] The server-only logging adapter contains the explicit `TODO(admin)` placeholder.
- [x] No admin backend, admin UI, or new multi-agent architecture is introduced by this spec.
- [x] Unit, route, workflow, provider, logging, and UI tests cover the deterministic evaluation cases.
- [ ] Complete the human-reviewed persona corpus and pre-change token-baseline comparison before
      production rollout.

## 16. Design review

- Every Heavy function has an explicit mechanism: context triage for Perception and safe boundaries,
  observability, and access isolation for Governance.
- Every selected pattern addresses a named current failure; no decorative router or critic was added.
- Route is the outcome decision, while Chain is the fixed work inside one request.
- Memory is scoped by user/session or internal operations, with bounded retrieval and explicit
  retention/deletion ownership.
- There is no parallel shared state and no loop requiring convergence controls.
- The model has no write or external-action authority; the application owns validation, safe copy,
  persistence, and failure logging.
- The minimal build is a single-agent typed route and cannot be simplified further without again
  conflating unsupported content with operational failure.
