# Assistant experience review

**Keep the employee workspace focused on onboarding.** Resolve access on the
server, show employees what they can do next, and reserve operational evidence
for a separately authorized reviewer. The two priorities for follow-up are
first sign-in for an unbound account and recovery when a saved chat reply is
uncertain. This review changes no application behavior.

## 40 · Which account owns the conversation?

**Current behavior.** In account-authenticated mode, the
[Microsoft callback and account resolver](../apps/web/src/server/microsoftAuthService.ts)
check the configured tenant and look up the Entra tenant and object IDs
(`tid`, `oid`) together. The callback also requires a username or email.
If the ID pair has no match, OA looks up the normalized `preferred_username`
or fallback `email`. It can bind an existing account unless its stored IDs
conflict. Disabling automatic provisioning prevents creation of unknown
accounts but still allows this first binding. The
[login tests](../apps/web/src/server/microsoftAuthService.test.ts) demonstrate
both outcomes with synthetic identities.

[Session authentication](../apps/web/src/server/auth.ts) checks the local
account is active. Its local ID scopes [conversation access](../apps/web/src/server/sessionRepository.test.ts)
and [prior context](../apps/web/src/server/modules/chat/chat.service.test.ts).
In the authenticated knowledge-backed configuration, the
[application container](../apps/web/src/server/bootstrap/appContainer.ts)
resolves current audiences for this ID. A name typed in chat cannot choose
the owner. [Ask tests](../apps/web/src/server/modules/ask/ask.service.test.ts)
check that request data cannot supply identity and failed scope resolution
stops retrieval and model calls.

**Decision.** Keep the ID pair for returning users. For first binding, prefer
pre-provisioned IDs or an independently verified association before granting
access to an existing account's history. Email matching simplifies migration
but a reassigned address could match an unbound account. Microsoft describes
[mutable username and email claims](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference)
and recommends [tenant and object IDs alongside authorization checks](https://learn.microsoft.com/en-us/entra/identity-platform/claims-validation).
A proposed acceptance test would keep a renamed user's history with the same
ID pair and withhold it from a different object presenting the old address.
Offer a neutral sign-in support path without revealing who owns that address.

## 48 · What belongs in employee navigation?

Keep **Overview → Tasks → Resources** in that order. The
[desktop navigation](../apps/web/src/app/workspace/components/navigation/WorkspaceNavigation.tsx)
places Sign out outside the destinations and offers collapse. The
[mobile sheet](../apps/web/src/app/workspace/components/navigation/WorkspaceMobileNavigation.tsx)
reuses those destinations without the desktop collapse control.
[Navigation tests](../apps/web/src/app/workspace/components/navigation/WorkspaceNavigation.test.tsx)
check accessible names when collapsed and one current page.
[Shell tests](../apps/web/src/app/workspace/components/WorkspaceShell.test.tsx)
cover assistant continuity, Escape, rotation and destination heading focus.
The common order follows [W3C guidance on consistent navigation](https://www.w3.org/WAI/WCAG22/Understanding/consistent-navigation.html).

Keep [source links](../apps/web/src/app/workspace/components/assistant/AssistantSourceList.tsx)
with the answer so employees can check a claim. Leave raw
traces, model diagnostics and fee controls out of the employee shell, even
behind a collapsed menu. A hidden link would still leave a callable route.
[Route tests](../apps/web/src/app/apiRoutes.test.ts) check the absence of
`/admin` and `/api/admin`. [Architecture tests](../apps/web/src/server/serverArchitecture.test.ts)
also check removal of the old server wiring. The
[workflow approval role](../apps/web/src/server/modules/rag-workflows/ragWorkflow.workflow.ts)
is separate from the [owner check on a workflow run](../apps/web/src/server/modules/rag-workflows/ragWorkflow.service.ts).

## 87 · What could an operator track?

Start with read-only summaries for an authorized operations reviewer. Keep
the reporting window and sample count visible. Do not restore the retired
console or turn the employee's Overview into a project dashboard.

| Candidate and decision                    | Available evidence                                                                                                                                                                                            | What the reviewer can conclude                                                                                                                                                                            |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Roadmap rollout** · prioritize          | The [scheduled worker](../apps/web/src/server/modules/static-roadmap/staticRoadmapCron.controller.ts) returns bootstrap, refresh and [sync outcomes](../apps/web/src/server/modules/static-roadmap/types.ts). | Show refresh state separately from applied, retryable, failed and superseded sync counts. A successful scheduler response can coexist with failed syncs. Inspect those before declaring rollout complete. |
| **Assistant reliability** · reuse offline | The [log report](rag-log-report.md) separates retrieval attempts, answer-cache events, paired timings and pipeline failures.                                                                                  | Show attempted-step count, failure rate, p95 and malformed input count. Missing samples stay unavailable. A single question can generate several steps, so this rate cannot measure employee success.     |
| **Project milestones** · defer            | Neither worker outcomes nor assistant events establish a project baseline, intended population or acceptance sign-off.                                                                                        | Require a project owner to define milestones, scope, due dates and completion evidence before reporting progress. Repeated sync attempts cannot establish a percentage of unique employees reached.       |

A future view should expose only approved counts and states. Follow the
[report tests](../scripts/rag-log-report.test.mjs) for absent denominators
and malformed rows. Exclude raw worker responses, identifiers, messages and source text. The
[worker authorization tests](../apps/web/src/server/modules/static-roadmap/staticRoadmapCron.controller.test.ts)
cover scheduled calls. A human reporting surface would need its own permission
check and a denial test before release.

## 244 · What should the employee see when the assistant fails?

| Situation                              | Current behavior                                                                                                                                                                                                                                                                                   | Recommended handling                                                                                                                                                                                                                         |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A company rule lacks evidence          | The [answer validator](../apps/web/src/server/modules/assistant/assistantResponse.ts) allows a genuine clarification and withholds unsupported assertions. [Application copy](../apps/web/src/lib/assistantResponsePolicy.ts) directs the employee to a manager or onboarding contact.             | Keep this next step. The [output policy tests](../apps/web/src/server/core/policies/assistantOutputPolicy.test.ts) also reject model diagnostics and false claims that a privileged action succeeded. A citation cannot authorize an action. |
| Access changes during generation       | [Delivery tests](../apps/web/src/server/modules/assistant/answerDelivery.test.ts) cover empty audiences, revoked access, replaced evidence and lookup failures. The reply uses generic failure text without private sources.                                                                       | Keep details private. If the problem persists, offer a neutral support option. Repeated retries cannot restore a missing grant.                                                                                                              |
| A connection drops before confirmation | The [chat controller](../apps/web/src/features/workspace/controller/useWorkspaceChat.ts) shows a temporary checking message. With a previous session the [SDK](../packages/assistant-sdk/index.ts) can read history up to four times on interruption. It never automatically resends the question. | Keep a confirmed turn once. For an unconfirmed turn, suggest checking the conversation before sending again. A late save can outlast recovery. The current generic retry text does not explain that risk.                                    |
| A prior reply becomes inaccessible     | [Controller tests](../apps/web/src/features/workspace/controller/useWorkspaceChat.test.ts) and [rendering tests](../apps/web/src/app/workspace/components/assistant/WorkspaceChat.test.tsx) check that revoked text, previews and links disappear from the affected chat.                          | Avoid quoting the withdrawn answer in a notice. This protects the display and makes no claim about deletion from storage.                                                                                                                    |

[Workspace notices](../apps/web/src/app/workspace/components/WorkspaceNotice.tsx)
give routine changes a status role and errors an alert role, with actions
outside the announcement. [Notice tests](../apps/web/src/app/workspace/components/WorkspaceStatusAlert.test.tsx)
check that retry targets the active operation. For chat recovery, verify that checking and the
final outcome are each announced once without moving focus from the composer.
[W3C guidance on status messages](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html)
supports this check. DOM tests alone cannot establish what a screen reader speaks.

For recurring failures, the proposed support process starts with the affected
operation and time window. Operations can check aggregate failures, the access
owner can verify assignments, and the content owner can check a published
policy. Avoid asking employees to paste a private conversation into a ticket.

## Evidence and limits

The [workspace history](workspace-history.md) records earlier UI changes
and retirement of the console. It cannot establish the original identity
comparison, usability findings, project-tracking shortlist or security review
behind these four worksheet entries. The alternatives above are current
recommendations. No live tenant, employee data, production logs, deployment
or assistive technology session was used.

The following focused checks passed with synthetic inputs in an isolated
local runtime. Run the first four commands from `apps/web` and the last one
from the repository root. The groups passed 14, 24, 6, 21 and 11 tests
respectively, for 76 total.

```powershell
node --import tsx --test --test-concurrency=1 --test-name-pattern='^(retired |authenticateRequest |Microsoft login |session repository scopes sessions by owner|session save operations require the original owner|ask reads explicit owner preferences|ask resolves current scopes|ask never sends|chat passes only current-owner)' src/app/apiRoutes.test.ts src/server/serverArchitecture.test.ts src/server/auth.test.ts src/server/microsoftAuthService.test.ts src/server/sessionRepository.test.ts src/server/modules/ask/ask.service.test.ts src/server/modules/chat/chat.service.test.ts
node --import tsx --test --test-concurrency=1 src/app/workspace/components/navigation/WorkspaceNavigation.test.tsx src/app/workspace/components/WorkspaceStatusAlert.test.tsx src/features/workspace/controller/useWorkspaceChat.test.ts
node --import tsx --test --test-concurrency=1 --test-name-pattern='keeps assistant state|isolates the dashboard|closing the mobile|restores mobile menu|a background denial|replacing a rendered message' src/app/workspace/components/WorkspaceShell.test.tsx src/app/workspace/components/assistant/WorkspaceChat.test.tsx
node --import tsx --test --test-concurrency=1 src/server/modules/assistant/answerDelivery.test.ts src/server/core/policies/assistantOutputPolicy.test.ts src/server/modules/assistant/assistantResponse.noEvidence.test.ts src/server/modules/static-roadmap/staticRoadmapCron.controller.test.ts
```

```powershell
node --test --test-concurrency=1 scripts/rag-log-report.test.mjs
```
