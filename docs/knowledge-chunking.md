# Knowledge chunking

`chunkDocument` turns a canonical document into passages for embedding. It uses
the same local token estimate as candidate validation. The estimate is the
larger of the length and lexical-unit estimates. Provider tokenizers may differ.

| Default    | Use                                                                             |
| ---------- | ------------------------------------------------------------------------------- |
| 400 tokens | Target when grouping neighboring paragraphs                                     |
| 650 tokens | Maximum for the entire passage, including its heading and overlap               |
| 80 tokens  | A shorter introduction can stay with the next list above the target if both fit |
| 50 tokens  | Maximum overlap from the preceding passage in the same section                  |

## Boundaries

Markdown headings from level 1 through 6 start new sections even without blank
lines. A repeated heading starts another section. Heading-like lines inside
backtick or tilde fences remain body text. A short section can stand alone.

The prefix normally contains the title and heading path. When space is tight,
the nearest heading takes priority. The complete path remains in metadata.
Oversized blocks split at line breaks, then sentence boundaries (including
`。！？`), whitespace and finally grapheme boundaries. Splitting uses slices of
the original normalized text so punctuation in email addresses, URLs and
decimals stays intact. A grapheme too large for the available budget falls back
to whole Unicode code points. The smallest supported hard limit is two estimated
tokens, enough for one code point.

Overlap uses spare capacity only. It favors complete sentences and list lines,
never crosses a heading and excludes any overlap copied into the preceding
passage. A full passage may have no overlap.

## Reading a citation

For a heading called `Access` with two paragraphs grouped together, the first
section locator can be `access-0--access-1`. Parts split from a single oversized
paragraph share that paragraph's locator. The chunk ID distinguishes the parts.

- `metadata.section` holds the display path. The versioned writer also stores
  this label in the SQL `section_key` column.
- `metadata.sectionKey` holds the machine locator. Keep it with the exact chunk
  ID and source version when reopening a cited passage.
- The logical `rag:<digest>` ID retains the `structure-v1` inputs. The writer
  prefixes it with `<sourceVersionId>:` for a versioned row. `metadata.version`
  comes from the document version key and can be a manifest hash.

Canonical normalization and manifest hashing are unchanged. Corrected boundaries
can change IDs and paragraph ordinals on a later ingestion or an explicit rebuild.
Check citations against their original version.

## When unchanged content needs indexing

An HTTP 304 or a matching manifest hash can skip indexing only when the current
published version has the expected chunks for the requested embedding profile.
New validation summaries record the chunk count and a SHA-256 digest of the sorted
logical IDs. Ingestion verifies the candidate rows against both before review or
publication. Later checks read IDs without loading vectors. Older summaries with
only a positive count support a count check within the same source, version and
profile. They cannot detect a different set of IDs with the same count.

If the index is missing, incomplete or unverifiable, ingestion uses the freshly
acquired documents. After a 304 it retries once without conditional headers.
It runs candidate validation, reuses matching embeddings within the requested
profile and follows the usual publication policy. The previous version's rows
remain intact. Publication switches the active version to the new candidate,
which contains the requested profile. A pending review leaves the prior version
active. A dry run can show the proposed chunk count without writing a candidate.

If the run fails with `reindex_required`, check the recorded message, current
source settings, access to the complete document and candidate writes. Correct
the cause and rerun versioned ingestion with the intended profile. A failed
repair or pending review does not confirm restored retrieval. Verify the active
version and profile with an authorized lookup after publication.

## Publication checks

Run these checks from `apps/web`. Both use an in-memory PGlite database, local
hash embeddings, synthetic HTTP responses and a small test document.

```sh
../../node_modules/.bin/tsx --test --test-concurrency=1 src/server/modules/rag-ingestion/ragIngestionCron.integration.test.ts
../../node_modules/.bin/tsx --test --test-concurrency=1 src/server/modules/rag-ingestion/reviewRetry.integration.test.ts
```

The first check runs queued jobs through the cron heartbeat. It checks version
isolation, snapshot cleanup protection, conditional refresh, recovery under
manual review and repeated local input.

The second check covers concurrent reviews and rollback. Both checks run in
the normal test suite. A review locks the enabled source and conditionally
updates the matching `requires_review` run and `candidate` version in one
transaction. Only the winning decision records a `version_published` or
`candidate_rejected` event. A late retry cannot reactivate a superseded version.
If a review times out, check the run, decision event and source's
`currentVersionId` before retrying.

Use the explicit rollback operation to restore a previously published version.
It checks the source, version status and availability of chunks for the requested
profile. The rollback run, request event, pointer change and publication event
commit together. A failed transaction leaves the prior publication intact.
