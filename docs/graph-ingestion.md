# OA 18, 58 and 63 · Knowledge maps from reviewed RAG sources

An operator selects registered source IDs and an objective. The
[map service](../apps/web/src/server/modules/knowledge-maps/knowledgeMap.application.service.ts)
generates a proposal from indexed text. Saving a draft and publishing it remain separate,
explicit decisions. Ingestion alone never publishes a graph. The feature flag, permissions,
schema and HTTP surface are unchanged.

## Source selection and review

1. The [repository](../apps/web/src/server/knowledgeMapService.ts) selects enabled sources
   whose current version is published. Repeated IDs select one source. It reads one chunk
   per source and version, preferring the most recently updated chunk and breaking ties by ID.
   Sources without a matching chunk are skipped. An empty selection fails validation.
2. Keyword rules group the title, excerpt and owner into onboarding domains. Each group
   gets a domain node, one child per selected source and a containment edge per child.
   Authoritative bindings record the source and its exact published version. A proposal
   has no database side effects.
3. A reviewer can edit the proposal or supply a manual draft through `createDraft`.
   Each call expects a distinct map slug and creates version 1 of that map. A source
   revision and a map version have separate identities. The current service does not
   append revisions to an existing map slug.
4. Explicit `publish` rechecks node and edge evidence in the transaction while holding
   shared locks on the referenced sources. An obsolete or disabled binding stops publication.
   The draft stays unpublished and no publication audit event is added.
5. Map reads, node detail and search check current publication and visibility. An invalid
   binding hides its target, including any copied excerpt. Edges also require both endpoints
   to remain visible. Unaffected nodes stay available. This check runs on read and leaves
   historical drafts, audit records and stored health snapshots intact.

Source refresh requires another proposal and review. Legacy manual references without a
version can be checked for source availability and scope, but cannot prove historical
version identity. New generated proposals always pin their source versions.

## Offline acceptance

Run from the repository root with dependencies and the generated Prisma client available.

```powershell
$server = 'apps/web/src/server'
.\node_modules\.bin\tsx.cmd --tsconfig apps/web/tsconfig.json --test --test-concurrency=1 "$server/graphIngestion.integration.test.ts" "$server/knowledgeMapService.test.ts" "$server/knowledgeMapProjection.test.ts" "$server/modules/guide/guide.published.integration.test.ts"
```

The [integration test](../apps/web/src/server/graphIngestion.integration.test.ts) uses
the [handbook fixture](../apps/web/src/server/modules/rag-ingestion/fixtures/ingestion.ts),
local embeddings and a temporary migrated PGlite database. All source and map approvals
are explicit calls against synthetic local records.

| Check                         | Expected result                                                                                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Edition A awaits review       | No extractable source and no visible map draft                                                                                                                       |
| A approved, B awaiting review | A still supplies the proposal. Two occurrences of the same source ID yield two nodes and one edge.                                                                   |
| B approved                    | A's old draft fails confirmation. A's published excerpts disappear from the map, detail and search.                                                                  |
| B fetched again unchanged     | The source retains two versions. The same proposal is returned without creating a map.                                                                               |
| Reviewer edits and confirms B | The edited node keeps B's binding. The graph has three bindings and a repeated confirmation produces no second publication event.                                    |
| Source disabled               | No new proposal from that source. Queued drafts fail confirmation. A manually constructed edge disappears while its two independently grounded nodes remain visible. |

This covers the service path using a simulated website connector. Other connectors,
live enterprise data, production database contention and browser authoring are outside this test.
