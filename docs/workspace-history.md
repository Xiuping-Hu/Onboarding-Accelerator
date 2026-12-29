# Workspace, sign-in and retired operations console

**The operations console was retired on 2026-08-02.** Its old branch still exists locally.
The current workspace uses Microsoft Entra sign-in, application sessions and owner-scoped
access. The `admin` role still has a purpose in workflow approval. It does not imply that
`/admin` or `/api/admin` should exist.

## Evidence by worksheet row

Row numbers and work dates come from the December 24 worksheet snapshot. Dates in
the evidence column are Git author dates in the original time zone. A similar change
on another date cannot by itself establish which work was recorded. Local history
ends at `master` revision `b7a400b`. Paths beginning with `src/` are relative to `apps/web/`.

The console was already retired when the August 17–21 entries were recorded.
The July implementation cannot stand in for those later entries. No evidence in this
checkout identifies a separate active management project or a second admin login.

### Product and design

| Row and work date | Local evidence                                                                                                                                                                                                                                                  | Limit                                                                                                                                                              |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 23 · 2026-07-14   | `9f60aa2` (2026-07-17) guarded log persistence failures in `src/server/logService.ts`. `eff9496` (2026-07-23) addressed a hydration warning in `src/app/layout.tsx`.                                                                                            | No initial online issue list, defect-to-fix links or live retest record was found. Keep these as examples of fixes only.                                           |
| 35 · 2026-07-20   | `cfeff16` (2026-07-22) added `src/app/icon.png`. `ebca857` (2026-07-23) updated the favicon and its URL. `925fd00` (2026-07-31) optimized the icon and added `public/loading-icon.png`. The current login mark is in `src/app/login/components/LoginBrand.tsx`. | Asset and rendering changes establish implementation. Original logo authorship and brand approval remain unverified.                                               |
| 40 · 2026-07-22   | `b9361aa` (2026-06-29) checked owner isolation in `apps/server/src/sessionRepository.test.ts`. Current Ask and Chat tests check identity handling and owner-scoped context.                                                                                     | These tests cover identity boundaries. No comparison of identification approaches or accuracy study was found.                                                     |
| 48 · 2026-07-27   | `e52a010` (2026-07-05) removed AI fee displays from `src/app/workspace/WorkspaceClient.tsx`. `d8288ae` (2026-07-06) removed the web-search toggle. `024a1a0` (2026-07-30) introduced the dashboard navigation.                                                  | Current navigation tests require Overview, Tasks, Resources, Sign out and a collapse control. No comparative interface study or measured usability gain was found. |
| 51 · 2026-07-29   | `89c331d` (2026-07-29) added the [login reference image](../specs/assets/019-login-page-reference.png), [visual specification](../specs/archive/019-login-page-visual-refactor.md) and login component checks. `6845a5a` refined viewport proportions that day. | The specification describes a supplied 1536 × 1024 image. Its creator, stakeholder sign-off and pixel-level acceptance remain unverified.                          |
| 52 · 2026-07-29   | `024a1a0` (2026-07-30) added the [workspace specification](../specs/archive/020-workspace-dashboard-navigation-refactor.md), shell tests and dashboard routes. The specification describes a desktop reference with a navigation rail, overview and assistant.  | No separate workspace reference image was located in the reviewed Git assets. The login image cannot substantiate this row.                                        |

### Operations and access control

| Row and work date | Historical evidence                                                                                                                                                                                                          | Interpretation                                                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 87 · 2026-08-17   | The [internal logging proposal](../specs/archive/006-internal-ops-logging-no-ai-fees.md) records the earlier user-facing logs. The console design at `e52a010` (2026-07-05) specified activity, audit and AI fee management. | These are candidate operational modules. The records do not establish a project-tracking study, shortlist or progress metrics.                                           |
| 90 · 2026-08-18   | `e52a010` on `codex/admin-ops-console` added `src/app/admin/AdminClient.tsx`, pages, API handlers and `src/server/adminOpsService.ts`. Merge `416f958` followed on 2026-07-05.                                               | Historical console framework. No dedicated project tracker was identified.                                                                                               |
| 93 · 2026-08-19   | At `e52a010`, `src/server/adminApi.ts` called `requireAdminUser` before dispatch. The merged `416f958` test in `src/app/apiRoutes.test.ts` checked 403 for a denied caller and 200 for authorized activity access.           | This was the console's role check over shared application identity. The historical test was inspected only.                                                              |
| 96 · 2026-08-20   | `e870ff8` added account login and `faebe82` added PostgreSQL-backed sessions on 2026-07-05. `29d6274` (2026-07-18) replaced password login with Microsoft start and callback routes.                                         | Count the shared login and session lifecycle once. There is no evidence of a second independent admin login system.                                                      |
| 99 · 2026-08-21   | The merged console covered activity export and retention, fee rates, recalculation, adjustments and audit. `adfe670` (2026-07-15) added knowledge-map administration.                                                        | Historical scope only. `2c9fa7b` on `codex/route-colocated-frontend-refactor`, merged as `0cd4d37` on 2026-08-02, removed the console, routes and supporting operations. |

The [archived operations specification](../specs/archive/009-admin-ops-activity-ai-fee.md)
records retirement explicitly. `src/app/apiRoutes.test.ts` checks that registration and admin
paths are absent. `src/server/serverArchitecture.test.ts` checks removal of the old service,
controller modules and container wiring. Role checks in
`src/server/modules/rag-workflows/ragWorkflow.workflow.ts` govern workflow approval.

## Focused reproduction

From the repository root, inspect the old branches without checking them out.

```powershell
git log --all --date=short --format='%h %ad %d %s' -- apps/web/src/app/admin specs/assets
git show --name-status e52a010 2c9fa7b -- apps/web/src/app/admin apps/web/src/app/api/admin
git grep -n 'requireAdminUser' e52a010 -- apps/web/src/server/adminApi.ts
git grep -n 'deniedResponse.status' 416f958 -- apps/web/src/app/apiRoutes.test.ts
```

With dependencies installed in an isolated local test environment, run the following two
groups from the root. The review passed 13 identity and retirement checks and 13 component
checks. These are synthetic tests. They do not exercise a live tenant or deployment.

```powershell
Push-Location -LiteralPath apps/web
try {
  node --import tsx --test --test-concurrency=1 --test-name-pattern='^(retired |protected API handlers|authenticateRequest |Microsoft login |session repository scopes sessions by owner|session save operations require the original owner|ask reads explicit owner preferences|chat passes only current-owner)' src/app/apiRoutes.test.ts src/server/serverArchitecture.test.ts src/server/auth.test.ts src/server/microsoftAuthService.test.ts src/server/sessionRepository.test.ts src/server/modules/ask/ask.service.test.ts src/server/modules/chat/chat.service.test.ts
  if ($LASTEXITCODE -ne 0) {exit $LASTEXITCODE}
  node --import tsx --test --test-concurrency=1 src/app/login/components/LoginScreen.test.tsx src/app/workspace/components/navigation/WorkspaceNavigation.test.tsx src/components/feedback/BrandLoader.test.tsx
} finally {
  Pop-Location
}
```

## Launch verification cross-check

The dated rows 23 and 35 bracket 2026-07-14 to 2026-07-20. This is the comparison
window for the intervening entries. All revision dates below are Git author dates.
No reviewed record ties a deployed build or an incident ID to these worksheet rows.

| Rows      | Traceable change                                                                                                                                                                                                                                               | Attribution limit                                                                                                                                                                                |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 23        | On July 13, `aa1305d` moved the composer out of the scrolling thread into the drawer in `src/app/workspace/assistant/{AgentThread,AgentChatDrawer}.tsx`.                                                                                                       | This predates the July 14 entry. The diff establishes a layout correction only.                                                                                                                  |
| 24        | `80e70ac` (June 19) added lint, test and build steps to `.github/workflows/ci.yml`. The July 16 tree at `d6a14a8` lists those checks in `docs/production-readiness.md`.                                                                                        | The [acceptance checklist](onboarding-acceptance.md) identifies synthetic checks. Neither a staging configuration comparison nor a dated launch dataset manifest was found.                      |
| 28 and 31 | `2f29a74` (August 7) broadened a wording assertion in `src/app/apiRoutes.test.ts` to accept “first week”. `eb18369` (August 23) later checked a safe failure and empty sources in that fixture.                                                                | The first change affected a test expectation only. Neither revision supplies July online results, a stability interval or performance measurements.                                              |
| 29 and 32 | `fef9c9d` (July 17) made `src/server/openAiFetch.ts` ignore developer loopback proxy addresses on Vercel. In `src/server/chatService.ts` it restored the authorized excerpt in the response while keeping a reference in storage. Both changes included tests. | These are reproducible differences between environments and between response and storage. The evidence cannot identify either as the reported production cause or confirm recovery across hosts. |

**Later regression coverage.** `46eb19f` (July 19) moved the proxy and Chat tests to the
paths below. `b7a400b` (August 23) added the earlier-turn link check. Separately,
`5c70c5d` and `28fdb91` (August 6) added structural drift detection in
`scripts/legacy-prisma-baseline.mjs` and put Prisma generation between migration and schedule
sync in `scripts/deploy-production-migrations.mjs`. The tests inspect a synthetic schema and
script order. They do not execute deployment steps.

From the repository root with isolated dependencies, the following checks passed on the
working tree (two preparation checks and four proxy and Chat checks). These runs used
current tests, including subsequent edits to the earlier-turn assertions. They did not
replay a historical build or start a server.

```powershell
node --test --test-concurrency=1 scripts/legacy-prisma-baseline.test.mjs scripts/deploy-production-migrations.test.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Push-Location -LiteralPath apps/web
try {
  node --import tsx --test --test-concurrency=1 --test-name-pattern='^(Vercel ignores proxy URLs|local development and remote proxies|chat persists an explicit roadmap node reference|chat keeps earlier source links authorized)' src/server/infrastructure/ai/providerFetch.test.ts src/server/modules/chat/chat.service.test.ts
} finally {
  Pop-Location
}
```
