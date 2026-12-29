# Roadmap priorities and stage progress

The Tasks view highlights **Next up** on the first available task in the applied
roadmap. When it appears below other rows, **Jump to next task** moves focus to
its checkbox. Checking the box or pressing Space confirms completion through the
existing task action. Reading the suggestion and moving focus leave progress unchanged.

## How the workspace chooses a task

The [dashboard model](../apps/web/src/features/workspace/workspaceDashboardModel.ts)
matches each current task instance to its definition by canonical item ID and
stable key. It uses stage position followed by task position. The first open,
unblocked row with satisfied dependencies gets the suggestion. The overview
keeps the server's upcoming shortlist and shows the same suggestion only when
that row is included. A pending save hides the suggestion on that row until
the workspace receives the result.

- A prerequisite task must be completed or waived. A prerequisite stage needs
  every required task completed or waived. When a stage has no required tasks,
  every task in that stage counts.
- Both task views disable completion for unmet dependencies. The checkbox
  description identifies the first unmet prerequisite by title. Missing state
  or a mismatched applied version produces a refresh hint without exposing
  internal keys.
- A task marked **Blocked** stays outside the suggestions. The user can still
  confirm its completion once its dependencies are satisfied, as permitted by
  the [static roadmap repository](../apps/web/src/server/modules/static-roadmap/repository.ts).
  The server checks the applied plan, revisions and dependencies on write.

## Reading the progress indicators

Each stage reports how many of its qualifying tasks are satisfied, including a
separate waiver count. A missing qualifying row leaves progress unavailable.
For example, a waived required access check can unlock a later stage while an
optional tour remains open. Overall progress still comes from the server's
weighted calculation, which excludes waived tasks and tasks outside the progress
measure. No additional model call, stored ranking or automatic completion is used.

## Local verification

### Task selection and keyboard controls

Run the focused tests from the repository root with installed dependencies.
The [interaction cases](../apps/web/src/app/workspace/components/tasks/RoadmapPriorities.test.tsx)
use synthetic roadmap data and a DOM fixture.

```powershell
$tasks = 'apps/web/src/app/workspace/components/tasks'
.\node_modules\.bin\tsx.cmd --tsconfig apps/web/tsconfig.json --test --test-concurrency=1 "$tasks/RoadmapPriorities.test.tsx" "$tasks/OnboardingTaskRow.test.tsx" apps/web/src/features/workspace/workspaceDashboardModel.test.ts
```

### Publication and persistence

From the Onboarding-Accelerator root, use the installed dependencies and
generated Prisma client (`npm run prisma:generate` if needed). Leave database
URLs and provider credentials unset.

```sh
node node_modules/tsx/dist/cli.mjs --tsconfig apps/web/tsconfig.json --test --test-concurrency=1 apps/web/src/server/modules/static-roadmap/roadmap.integration.test.ts
```

The [roadmap fixture](../apps/web/src/server/testing/roadmapFixture.ts) runs
the [checked-in migrations on temporary PGlite](../apps/web/src/server/testing/migratedDatabase.ts)
with pgvector. Prisma creates a synthetic user and publishes an English first-week
guide. The worker retrieves evidence using local hash embeddings. A fixed
`AnswerProvider` uses the retrieved evidence ID to generate **First Week Onboarding**.
The service runs `bootstrap` and `process`, syncs the plan and records the first
completion. The fixture disconnects its Prisma client before the callback and
closes the temporary database when the callback ends.

Both the database and browser checks start at **33%** with the same three tasks.

| Task                            | Initial state                            |
| ------------------------------- | ---------------------------------------- |
| Read the welcome guide          | Completed                                |
| Set up your workspace           | Next up, enabled                         |
| Complete the security checklist | Locked until workspace setup is complete |

The [integration test](../apps/web/src/server/modules/static-roadmap/roadmap.integration.test.ts)
checks that early completion leaves the revision and event count unchanged.
A second user with access to the same guide cannot update the first user's task.
Replaying a successful completion produces one event in total. A stale revision
is rejected. Reconnecting shows **67%** and an unlocked checklist. Completing
that checklist takes the database test to **100%**.

### Browser replay with Integrated

Use adjacent `Onboarding-Accelerator` and `AI-Evaluation-Platform-Integrated`
checkouts with dependencies installed, including Playwright and Chromium for
the Integrated platform. Use a clean checkout without dotenv files or another
Next process using the same web directory. The runner starts its own local
Next development server. Run from the **Integrated root**.

```sh
node scripts/verify-onboarding-browser.mjs --roadmap
```

The runner opens a fresh fixture and passes the registered user's UUID through
`x-user-id` on local development requests. The database URL stays in the process.
Do not supply an account, a database URL or an authentication header yourself.

1. The overview must show the applied version returned by `GET /api/onboarding`.
   On **Tasks**, one recommendation is enabled and the dependent row is disabled.
2. At 320 × 760, 390 × 844 and 1280 × 900, the runner checks both views for
   horizontal overflow. After fonts and animations settle, it measures the
   overview progress heading and the Tasks heading across two animation frames.
   Each edge must stay within one CSS pixel of its starting position.
3. Pressing Enter on **Jump to next task** focuses the recommended checkbox
   without writing. Space sends exactly one successful `PATCH` for that task.
4. After reload, **Complete the security checklist** is enabled and marked
   **Next up**. The API reports two completed tasks and a higher state revision.
   The browser run stops here.

Look for exit code zero and a `SMOKE_RESULT` with `mode` set to `roadmap` and
an empty `calls` array. The runner also checks for uncaught browser errors and
cross-origin HTTP requests. Generation uses the local fixture before the browser
opens. No live model participates.

This replay covers one synthetic plan in headless Chromium. The two-frame
measurement covers settled headings only. The runner's separate `--anonymous`
mode checks the guest redirect from `/workspace` to `/login`. Initial-load layout
shifts, Microsoft sign-in and callback handling, live model quality and staging
or production rollout still need [separate acceptance checks](onboarding-acceptance.md).
