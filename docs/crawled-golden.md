# OA 13 and 267 · Offline onboarding retrieval cases

The [runner](../scripts/crawled-golden.ts) creates a separate dataset from
[five synthetic guide pages and one revision](../scripts/fixtures/crawled-golden/).
All names, procedures and answers are invented. This exercise covers collection,
structured indexing, retrieval and citation access. It cannot establish historical
business results, live site coverage, model answer quality or an improvement rate.

## Reproduce the dataset

Run from the repository root with dependencies installed and the Prisma client available.
The commands use the local TypeScript runner and require no credentials.

```powershell
./node_modules/.bin/tsx.cmd --tsconfig scripts/tsconfig.json scripts/crawled-golden.ts --jsonl
./node_modules/.bin/tsx.cmd --tsconfig scripts/tsconfig.json scripts/crawled-golden.ts --check
node --test --test-concurrency=1 scripts/crawled-golden.test.mjs
```

`--jsonl` emits one case per line. It joins the [reviewable labels](../scripts/fixtures/crawled-golden/truth.jsonl)
to the indexed passages before any ranking. Every passage needs a positive control.
Each hit includes the reader, question, expected answer fragment, source ID, edition,
manifest hash, structural section key and logical chunk ID. A negative case can refer
to a control by `ref` to repeat its exact question without copying the answer.
Only synthetic data belongs in this directory. The full export includes the fictional
lead-only answers and is intended for the evaluator.

`--check` performs a fresh crawl and replays the cases in order. It exits nonzero on
failure and prints only counts and the dataset digest on success. For these 26 cases,
the SHA-256 of the UTF-8 JSONL bytes with LF endings and a final newline is
`7e62ee523674e29ebb9528a12d6c6cae415ed10a4d0b2718ce0520b6df43d112`.
The test compares the two runs before any shell redirection can change the encoding.

## What runs locally

1. A fixed page list drives the application website connector. Each request must match
   the expected HTTPS URL and use GET with manual redirect handling. A memory resolver
   and response supply the fixture. No DNS or remote HTTP requests occur. Redirects
   are disabled, the per-page limit is 8 KiB, and the CLI accepts no URL or input path.
2. The ingestion service extracts HTML, chunks headings, validates and indexes 16
   passages across six editions. The temporary PGlite database runs local migrations
   and serves Prisma only on loopback. Each run discards the database on exit.
3. Local hash embeddings, pgvector and the application retrieval service process
   questions with seed knowledge and web search disabled. The same service instances
   span the initial crawl, an equipment update at the same URL and a travel withdrawal.
   Staff can read the ordinary pages. A lead can also read the restricted page.
4. The runner checks pinned canonical hashes and matches the actual publication UUID
   to each physical chunk and returned result. Only stable identifiers enter JSONL.
   A changed document requires review of its pin, expected sections and answers.
   Changing retrieval order alone cannot rewrite the labels.

## Pass criteria

| Expected outcome | Cases | Required observation                                                                                                                                                                                                                                        |
| ---------------- | ----: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hit`            |    18 | The first result and both exact and section links identify the expected passage containing the answer. Cases cover repeated Collection headings, MFA and VPN terminology, deadlines, procedures, revised locations and an unaffected page after withdrawal. |
| `empty`          |     2 | An absent benefit and a phrase inside a hidden HTML template yield no evidence.                                                                                                                                                                             |
| `restricted`     |     2 | A lead retrieves the passage first. Staff repeating the question get no evidence and cannot open either link.                                                                                                                                               |
| `withdrawn`      |     2 | Disabling travel removes previously available shuttle and mileage evidence from retrieval and both link forms.                                                                                                                                              |
| `superseded`     |     1 | Both old laptop links fail after a new publication with the same section key. A separate hit checks the new room.                                                                                                                                           |
| `wrong-version`  |     1 | Both current laptop links fail when bound to a different publication selected by `versionFrom`.                                                                                                                                                             |

The last two cases test link resolution only. The other 24 require completed vector
lookups, including when no evidence is expected. Every returned candidate must match
an authorized current passage, including lower-ranked results.
