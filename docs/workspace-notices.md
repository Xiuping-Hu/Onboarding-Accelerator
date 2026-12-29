# Workspace notices and loading states

The workspace shell already shared one notification area in `b7a400b`.
[WorkspaceStatusAlert](../apps/web/src/app/workspace/components/WorkspaceStatusAlert.tsx)
still chooses what to show. [WorkspaceNotice](../apps/web/src/app/workspace/components/WorkspaceNotice.tsx)
now applies spacing, wrapping and live region behavior to both workspace and roadmap messages.
It uses the existing alert and workspace color tokens.

| Situation                                 | What the user gets                                                                            |
| ----------------------------------------- | --------------------------------------------------------------------------------------------- |
| Signing out                               | One status message. Other workspace banners wait.                                             |
| Sign-out or workspace failure             | One alert. Sign-out errors take priority. **Try again** calls the corresponding handler.      |
| A newer roadmap is syncing or sync failed | A polite status explains that the applied version remains usable.                             |
| Unread update to the applied roadmap      | A separate status reports retained and added tasks. Both actions stay disabled while pending. |
| Failed dismissal                          | The update remains visible. Its error has a separate alert, outside the original status.      |

Only message text belongs inside each live region. Buttons stay in the same visible banner.
An applied update can coexist with a later sync. Refreshing the same update keeps its message
mounted when the sync state changes.

Overview and Tasks share the same initial loading decision. Before the first effect starts,
both pages already render their loading placeholders. Overview announces the single request
once for all three cards. Background refreshes retain existing content, including a roadmap
without a calculated percentage. A failed read with no data shows an unavailable state.
An explicit preparing response displays the roadmap preparation message once per page.

## Local verification

From the repository root with local dependencies installed, run the synthetic component
tests and the five relevant shell tests.

```sh
node node_modules/tsx/dist/cli.mjs --tsconfig apps/web/tsconfig.json --test --test-concurrency=1 apps/web/src/app/workspace/components/WorkspaceStatusAlert.test.tsx
node node_modules/tsx/dist/cli.mjs --tsconfig apps/web/tsconfig.json --test --test-concurrency=1 --test-name-pattern="logout fails|discovers durable roadmap notices|View refetches|Dismiss acknowledges|failed notice acknowledgment" apps/web/src/app/workspace/components/WorkspaceShell.test.tsx
```

The ten component checks passed on the updated working tree. One passed when the same
checks ran against the relevant `b7a400b` sources. That control confirmed that an applied
update and a separate sync could already coexist. The comparison used local dependencies,
the same synthetic fixtures and twelve files read with `git show` for the historical view.
It measures these specific regressions. JSDOM checks accessible roles, control state,
message counts and placeholder identity. Browser layout shift scores and spoken output
from assistive technology still need separate verification.
