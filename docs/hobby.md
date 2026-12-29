# Personal demo on Vercel Hobby

Use synthetic or approved demonstration material. Review [Vercel's Hobby terms](https://vercel.com/legal/terms) before connecting a business workspace. This profile is opt-in. It limits work in the application and disables billable model requests. It cannot determine your hosting plan, see other projects or guarantee an external provider's bill.

## Configure the deployment

Deploy the repository root. Its production prebuild applies Prisma migrations and synchronizes the source registry. The separate `apps/web` build omits this preparation and one scheduled route. Confirm that your target database is a dedicated demo database with pgvector and a backup. Migration `0013_hobby_usage` adds one aggregate row per UTC month and stores no prompts or identities. Do not point a demo at a production knowledge index.

Set the same profile for the build, functions and any manual ingestion worker. A minimal hosted setup includes the following non-secret settings.

```dotenv
DEPLOYMENT_PROFILE=hobby
AUTH_DISABLED=false
SESSION_STORE=postgres
EMBEDDING_PROVIDER=local
RAG_VECTOR_ENABLED=true
RAG_INPUT_ADAPTERS_ENABLED=false
RAG_SEED_KNOWLEDGE_ENABLED=false
HOBBY_DAILY_ACTIONS=100
HOBBY_MONTHLY_ACTIONS=1000
HOBBY_USAGE_PERCENT=0
```

Configure `DATABASE_URL`, the matching Microsoft Entra tenant, client, callback and secret, and the existing Cron authorization secret in the hosting environment. Set secure cookies and the required PostgreSQL TLS settings. Keep secrets out of Git. Use the smallest authorized source list. Verify that the existing project root and production environment match these settings before enabling the profile. Omitting the profile or selecting `standard` preserves standard behavior. Unknown names fail closed.

## Keep an existing approved index

For a personal demo with existing approved material, set `DEPLOYMENT_PROFILE=hobby` and `HOBBY_EXISTING_INDEX_ONLY=true` together in Production. Redeploy after saving the settings. Use the same settings for any separate jobs pointed at this database. This option requires PostgreSQL and uses it for sessions and retrieval. It disables sample answers and input adapters. Microsoft sign-in and existing access rules remain in force.

The build still runs schema migrations and validates the application settings. Registry synchronization skips all sources, including the sample handbook. The ingestion heartbeat checks its authorization and then skips dispatch without spending an action. CLI jobs using this option cannot change the index. Existing schedules and queued jobs stay in the database. Review them before turning the option off.

If a local search misses, Hobby can match words in the text of current, published versions from older indexes. The lookup checks source and passage permissions, uses up to 12 search terms and scores up to 128 candidate passages. It never compares vectors from different embedding models. Revoked, unpublished and ambiguous material stays unavailable. Check a known source after deployment.

Users without an assigned roadmap can browse up to eight published documents on the Resources page. The list excludes the demo handbook and unversioned snapshots. Opening a document checks access and the current version again. When resources are available, an explicit search calls the authenticated Ask endpoint once and shows matching citations without creating a chat. Typing and clearing the search use no actions. If the list is empty, check publication status and the user's access before changing any settings.

Use `GET /health` to check that the response header `x-deployment-profile` is `hobby`, and `GET /ready` to verify database connectivity. These checks do not validate the contents of the index. To change back to `standard`, clear `HOBBY_EXISTING_INDEX_ONLY` in the same release.

## Isolate the demo sources

With `HOBBY_EXISTING_INDEX_ONLY` off, Hobby uses [config/rag-sources.hobby.json](../config/rag-sources.hobby.json) for the production build, schedule sync and manual ingestion. The supplied `hobby-handbook` contains only sample text. It requires manual ingestion and review. Standard deployments retain their existing source registry. An explicit `--config` selects a different registry for that command. Check its contents before using it.

Registry synchronization updates listed records. It leaves other sources and queued jobs in the database. Start with an isolated database and check for any previous jobs before enabling the daily heartbeat. A profile switch alone cannot remove previously registered sources.

With the Hobby settings in place, run the following commands from the repository root. Inspect the preview before starting the second command. Review the resulting candidate before deciding whether to publish it.

```sh
npm run rag:ingest -- --source hobby-handbook --dry-run
npm run rag:ingest -- --source hobby-handbook
npm run rag:review -- --run <run-id> --actor <reviewer> --approve
```

Replace the placeholders with the returned run ID and the reviewer identity. Use `--reject` instead of `--approve` to discard a candidate.

## Answers and existing data

Hobby blocks cloud generation, cloud embeddings and audio transcription even when credentials exist. It forces `local:hash-v1:1536` and skips the legacy per-question input adapters. Questions are limited to 4,000 characters. Ask and Chat can quote up to three authorized passages of up to 300 characters each, with source references. A missing match produces an explicit fallback. The local hash index has different retrieval properties from hosted semantic embeddings. Check representative queries after switching.

For registered sources use `npm run rag:ingest -- --source <source-id> --dry-run` and then run the same command without `--dry-run` for a reviewed source. Follow the existing approval and publication workflow. For unregistered snapshots only, use `npm run rag:reindex-snapshots -- --source <root-source-id> --dry-run`, then rerun without `--dry-run` when ready. The snapshot command skips registered sources. Keep prior access rules and verify both permitted and denied results. A previous OpenAI-only index cannot serve local vectors.

Existing published roadmaps remain subject to their access checks. New automatic roadmap generation and user synchronization are paused. The authorized roadmap Cron returns a skipped result. The RAG Cron still runs at most once per UTC day on the configured schedule and processes at most one queued ingestion per heartbeat. A daily heartbeat can leave a backlog.

## Work limits

All replicas use the same monthly PostgreSQL row. A conditional insert or update reserves one action before a metered operation begins. Failed attempts still count. Daily usage rolls over at UTC midnight, monthly usage at the first day of each UTC month. Operators can lower either ceiling with a positive integer. Values above 100 daily or 1,000 monthly, invalid values and unavailable storage fail closed. Ordinary history reads do not consume action credits.

The metered web operations are Ask, session Chat, guide search, guide root creation, and workflow start, correction and resume. Authorized ingestion heartbeats also consume a credit, even if the queue is empty. Manual ingestion, worker and legacy reindex commands share the background allowance. Limit each run to one source or one queued job. Dry runs do not reserve credits.

| Highest used share  | Behavior                                                                |
| ------------------- | ----------------------------------------------------------------------- |
| 70%                 | Emit a warning when crossing the threshold.                             |
| 85%                 | Defer new background work.                                              |
| 95%                 | Decline new metered requests with HTTP 429 and preserve existing reads. |
| Counter unavailable | Return HTTP 503 for metered web requests without starting an answer.    |

With the defaults, 95 actions per day and 950 per month are available before the interactive cutoff. Monitor `x-hobby-budget` and the `hobby_budget` log events. Set `HOBBY_USAGE_PERCENT` to a manually reviewed whole-team percentage from 0 to 100, rounding up. This value can tighten the local controls. No automatic billing connection updates it. Check function time, transfers, storage and database consumption separately.

Each ingestion has a 60-second soft deadline, 20 files or pages, 40 remote requests, 5 MiB of cumulative response data, 256 KiB of extracted text, 128 chunks and 64 new embeddings with one embedding at a time. Already running database and parser calls can finish later. PDF OCR and audio transcription are disabled. A failed limit check records `hobby_ingestion_limit`, stops the batch and preserves the previous published content, subject to permission changes. Reduce the source and retry deliberately. Monitor storage separately because previous snapshots remain stored.

## Verify and restore

Check a known passage, a query with no evidence, a restricted source and a historical session. On an isolated demo, setting `HOBBY_USAGE_PERCENT=95` should reject fresh questions while history remains readable. Restore the actual percentage after testing. To return to full functionality, select `standard`, restore the intended provider and embedding profile, verify the matching index and rebuild. Recheck suspended jobs and the roadmap feature flags before resuming work.
