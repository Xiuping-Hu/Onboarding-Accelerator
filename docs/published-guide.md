# Published guide reads and feedback

With governed knowledge maps enabled, `POST /api/sessions/{sessionId}/guide/root` returns a
read-only view of the current published map. The projection includes
`session.guide.knowledgeMapVersionId`. Loading it leaves the stored session and its revision
unchanged. With maps disabled the root continues to use the existing hydrated session guide.

The following requests use the same session and guide path. Each checks ownership, resolves
the current account grants and selects the authorized publication again. An old session may
contain a saved projection, including a version still marked published after a newer release.
Its presence never authorizes access.

| Request                    | Result                                                                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /nodes/{nodeId}`      | Returns the current visible node detail, or 404 for a missing or hidden target.                                                         |
| `GET /search?query=access` | Uses the current version and grants with the existing search implementation. An unavailable map returns an empty node list.             |
| `POST /feedback`           | Saves feedback against the server-selected version only when the target matches. A missing or stale target returns 404 without a write. |

## Feedback across releases

For a node report, send `nodeId` and `category`. Node IDs belong to one version. A stable key
or title may survive publication and cannot identify the original node. The optional
`mapVersionId` must equal the version returned by the current authorized publication.

For a whole-map report, pass the version displayed by the root response. A legacy client can
omit it if the stored session version still matches. The following example assumes `root` is the
parsed response and `base` is the authenticated session's guide path.

```ts
const mapVersionId = root.session.guide.knowledgeMapVersionId;
if (mapVersionId) {
  const response = await fetch(base + '/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ category: 'missing', mapVersionId }),
  });
  if (response.status === 404) throw new Error('Refresh the guide and check the target again.');
  if (!response.ok) throw new Error('Feedback could not be saved.');
}
```

When a report includes `messageId`, the message must belong to this session and reference
visible nodes of the current publication. Any supplied `nodeId` must be among those references.
If the original target is unavailable, refresh the guide and let the user select the target
again. Never retry the report by replacing the version automatically.

## Atomic feedback write

[GuideService](../apps/web/src/server/modules/guide/guide.service.ts) checks the target first.
It passes the owned session ID, its revision and the node IDs referenced by the message to
the [Prisma repository](../apps/web/src/server/knowledgeMapService.ts). The repository
rechecks access and writes the feedback in one conditional `INSERT … SELECT` statement.

- The account must still be active. An assignment counts from `valid_from` inclusive until
  `valid_until` exclusive, evaluated at the start of the SQL statement. A null end time has
  no expiry. Only an account with no active assignments can fall back to `all_users`.
  Tenant and deployment restrictions still apply. Filtering out an active assignment
  cannot create a fallback grant.
- The most recently updated accessible map must still point to the checked version, which
  must belong to that map and have status `published`. Every target node, including each
  message reference, must still belong to that version and be visible.
- The session must still belong to the account and have the revision checked by the service.
  This revision check protects message references even though the SQL does not reread the
  transcript. An unrelated session edit that advances the revision also invalidates the request.

The statement takes `FOR SHARE` locks on the matching rows through the write. These locks
start during the SQL check and do not span the earlier service lookup. A successful request
inserts one row. If the conditions no longer hold, the statement inserts zero rows and the
guide endpoint returns HTTP 404. Refresh the session and guide before resubmitting.

## Local verification

From the repository root with the generated Prisma client available, run the focused SQL check.

```powershell
.\node_modules\.bin\tsx.cmd --tsconfig apps/web/tsconfig.json --test --test-concurrency=1 "apps/web/src/server/modules/guide/guide.published.integration.test.ts"
```

To include the other guide tests, run the module suite.

```powershell
.\node_modules\.bin\tsx.cmd --tsconfig apps/web/tsconfig.json --test --test-concurrency=2 "apps/web/src/server/modules/guide/*.test.ts"
```

The [integration case](../apps/web/src/server/modules/guide/guide.published.integration.test.ts)
uses the real services and Prisma repositories on a temporary PGlite database created by
[`withMigratedDatabase`](../apps/web/src/server/testing/migratedDatabase.ts). No external
database URL is needed. The test verifies successful writes and their saved version IDs.

For each of ten stale requests, the fixture commits a change after the service check and
before the real SQL insert. It replaces, withdraws or archives the publication, deactivates
the account, expires a grant, changes an assignment's tenant, hides a direct or message-linked
node, reassigns the session or edits the message. The test checks that every request is
rejected and the feedback row count stays unchanged. This deterministic sequence covers
changes committed before the statement starts. It does not measure concurrent lock contention.
