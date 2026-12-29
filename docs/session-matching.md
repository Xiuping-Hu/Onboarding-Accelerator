# Session matching and interrupted replies

## What changed

At `b7a400b` the workspace already encoded the session ID in its chat URL. The server
read the route parameter and returned JSON. The available code does not identify the original
damaged session ID or establish what caused the historical incident. The cases below use
synthetic data and describe current behavior.

## Session identity

- Pass the raw session ID returned by the server. The [path helper](../packages/shared/src/sessionPath.ts)
  encodes a single URL segment for chat, guide, deletion and recovery. For example, `a/b`
  becomes `a%2Fb` and literal `a%2Fb` becomes `a%252Fb`. Next's route matcher decodes once.
  The server takes the ID from that parameter and the owner from the authenticated context.
- The client and session, chat and guide parameter schemas reject nonstrings, empty or
  whitespace-only IDs, whole dot segments (`.` and `..`) and unpaired UTF-16 surrogates.
  The client fails before fetching. The schemas validate decoded values without changing
  them. Spaces around nonblank text, Chinese characters and URL delimiters retain their
  identity. A guide response with a different session ID is discarded.
- The [in-memory and file repositories](../apps/web/src/server/sessionRepository.ts) require
  the owner, lookup key and stored ID to match. Invalid entries stay out of lists and cannot
  be used to read or change another entry. An update to a valid record preserves the distinct
  invalid records in the file fixture. There is no automatic repair or data migration.
- Normal session creation generates UUIDs. The [PostgreSQL schema](../prisma/schema.prisma)
  uses a UUID column. The opaque text cases exercise URL transport and local repositories.
  They make no claim that PostgreSQL accepts arbitrary strings as UUIDs.

## Matching a recovered turn

The [SDK](../packages/assistant-sdk/index.ts) uses the same path for the chat POST and the
uncached session GET after an interrupted stream. Supply the last saved session snapshot.
The server reserves an assistant message ID for the reply. The SDK checks this ID alongside
the original session ID, creation time, history, requested turn and available revision.
A matching reply ID alone cannot confirm a different session. A missing or foreign session
ends the stream without recovery. The SDK never automatically repeats the POST.

The [stream contract](chat-stream.md) describes polling and the fallback when no handshake ID
was received. Recovery verifies a committed turn. It cannot replay partial answer text.

## Local verification

From `apps/web`, run the following with the repository's installed dependencies.

```powershell
node --import tsx --test --test-concurrency=2 src/server/sessionMatching.integration.test.ts src/features/workspace/api.test.ts src/server/sessionRepository.test.ts src/server/postgresSessionRepository.test.ts src/server/modules/chat/chat.controller.test.ts
```

The [integration test](../apps/web/src/server/sessionMatching.integration.test.ts) uses the
installed Next route matcher, real controllers and services, a synthetic owner, local answer
fixtures and a temporary file. It drops the terminal frame after the save and checks for
one POST, one GET of the original session and the reserved reply ID in storage. Negative
cases cover mismatched responses, deleted and foreign sessions and inconsistent storage
keys. No live Next server, external provider, user account or database is involved.
