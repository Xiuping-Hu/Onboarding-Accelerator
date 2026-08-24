# Specs Archive

Specification markdown is kept in `specs/archive` with stable numeric prefixes so completed,
superseded, and future-planning documents can be referenced without competing with current docs.

| Number | Spec                                                        | Status      | Notes                                                                                      |
| ------ | ----------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------ |
| 001    | `archive/001-next-stack-migration.md`                       | Complete    | Historical migration plan for the current Next.js App Router stack.                        |
| 002    | `archive/002-postgres-pgvector-original.md`                 | Superseded  | Broader database-first plan; kept for context only.                                        |
| 003    | `archive/003-postgres-pgvector.md`                          | Complete    | Implemented optional Postgres sessions and pgvector retrieval path.                        |
| 004    | `archive/004-account-login-system.md`                       | Superseded  | Original password/cookie proposal; implemented by spec 005.                                |
| 005    | `archive/005-postgres-account-system.md`                    | Complete    | Implemented Postgres users, auth sessions, login audit, and cookies.                       |
| 006    | `archive/006-internal-ops-logging-no-ai-fees.md`            | Proposed    | Internal ops logging site with no client-visible AI fees or logs.                          |
| 007    | `archive/007-limited-zoomable-client-canvas.md`             | Proposed    | Bounded client canvas with auto-fit, pan, zoom, and collapsible panels.                    |
| 008    | `archive/008-assistant-ui-agent-drawer.md`                  | Proposed    | assistant-ui migration for the right agent assistant drawer.                               |
| 009    | `archive/009-admin-ops-activity-ai-fee.md`                  | Retired     | Removed admin website, API, activity, audit, and AI fee operations.                        |
| 010    | `archive/010-full-screen-canvas-assistant-chat.md`          | Complete    | Full-screen canvas with chat-only assistant-ui right drawer.                               |
| 011    | `archive/011-dynamic-agent-created-guide-map.md`            | Complete    | Empty-first guide maps created from agent domain knowledge.                                |
| 012    | `archive/012-rag-ingestion-sop.md`                          | Proposed    | Production RAG ingestion SOP for files, media, websites, and SharePoint.                   |
| 013    | `archive/013-workspace-ui-follow-up-fixes.md`               | Proposed    | Follow-up fixes for chat layout, session states, confirmation, and hover.                  |
| 014    | `archive/014-rag-grounded-knowledge-map.md`                 | Proposed    | Versioned, reviewed knowledge maps with RAG navigation and source truth.                   |
| 015    | `archive/015-server-controller-service-dto-prisma.md`       | Complete    | Layered server refactor with DTOs, controllers, services, and Prisma.                      |
| 016    | `archive/016-frontend-two-layer-component-extraction.md`    | Implemented | Two-layer business and common frontend component extraction architecture.                  |
| 017    | `archive/017-mastra-snapshot-rag-workflow.md`               | Proposed    | Three-part Mastra RAG workflow with snapshots and targeted recovery.                       |
| 018    | `archive/018-clickable-ai-response-links-source-popover.md` | Implemented | Clickable AI links and an icon/count source popover.                                       |
| 019    | `archive/019-login-page-visual-refactor.md`                 | Implemented | Pixel-matched `/login` refactor based on the supplied reference image.                     |
| 020    | `archive/020-workspace-dashboard-navigation-refactor.md`    | Proposed    | Reference-led dashboard, reduced navigation, and icon-only collapse.                       |
| 021    | `archive/021-workspace-shell-shadcn-tailwind-extraction.md` | Implemented | Extract the workspace shell and replace selector CSS with utility UI.                      |
| 022    | `archive/022-route-colocated-tailwind-frontend-refactor.md` | Implemented | Route-colocate business UI and remove remaining authored component CSS.                    |
| 024    | `archive/024-scheduled-extensible-rag-ingestion.md`         | Implemented | Deterministic scheduled ingestion with versioned publication and optional semantic memory. |

## Current specifications

| Number | Spec                                                          | Status      | Notes                                                                                       |
| ------ | ------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------- |
| 023    | `023-governed-onboarding-task-progress-roadmap.md`            | Implemented | Governed active-plan task transitions, progress, and roadmap projection.                    |
| 025    | `025-client-owned-ai-onboarding-roadmap-workflow.md`          | Superseded  | Historical client-owned workflow; ownership and mutation decisions are superseded by 026.   |
| 026    | `026-ingestion-driven-static-onboarding-roadmap.md`           | Implemented | System-owned static roadmap refreshed after knowledge publication with per-user state sync. |
| 027    | `027-direct-human-assistant-responses-private-ai-failures.md` | Implemented | Direct natural answers, plain unsupported copy, and private structured AI failure logging.  |

Current runtime documentation lives in `README.md`, `docs/production-readiness.md`, and the generated
harness docs under `docs/harness/generated`.
