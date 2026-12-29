# Offline AskService answer replay

The [runner](../scripts/rag-answer-replay.ts) asks all 11 [seed questions](../scripts/fixtures/onboarding-retrieval.jsonl)
and 14 [vector questions](../scripts/fixtures/onboarding-vector.jsonl) through the real
`AskService`. It gives the returned candidates to the existing [answer coverage evaluator](answer-coverage.md)
over a local stdin pipe. The console receives counts only.

## Run from the OA root

Use the installed dependencies and the existing generated Prisma client.

```sh
npx --no-install tsx --tsconfig scripts/tsconfig.json scripts/rag-answer-replay.ts
npx --no-install tsx --tsconfig scripts/tsconfig.json scripts/rag-answer-replay.ts --check
node --test --test-concurrency=2 scripts/rag-answer-replay.test.mjs
npx --no-install tsx --tsconfig apps/web/tsconfig.json --test --test-concurrency=2 apps/web/src/server/knowledgeBase.firstWeek.test.ts
node --import tsx scripts/rag-evaluate.ts
```

The normal command exits 0 after a successful measurement. With `--check`, any missed case
returns 1. Invalid arguments, a pipeline failure, an invalid evidence binding or an evaluator
failure return 2 without a partial report. The current fixtures exit **0** in strict mode.
The last command prints the seed rankings separately.

## Measured result

| Measure                         | Timing only in title | Timing also in body |
| ------------------------------- | -------------------: | ------------------: |
| Seed cases passed               |                 9/11 |               11/11 |
| Vector cases passed             |                14/14 |               14/14 |
| Overall cases passed            |                23/25 |               25/25 |
| Required content checks covered |                34/37 |               37/37 |
| No-evidence referrals passed    |                  4/4 |                 4/4 |

Both full runs delivered 21 cited answers and four information referrals. The original
[seed checklist](../apps/web/src/server/knowledgeBase.ts) gave the time frame only in its
title. The body now identifies the first week in the same sentence as the four existing
tasks. All 11 seed rankings were identical across the two runs.

The [regression test](../scripts/rag-answer-replay.test.mjs) keeps the original body as a
counterexample. For the two affected questions, it substitutes that body in a copy of the
retrieved passages and checks that the evaluator still rejects all three gaps as `off_topic`.

- `r003` (`new-hire`) misses the timing for both the manager meeting and training completion.
- `r009` (`manager-and-roadmap`) misses the meeting timing. The roadmap check passes.

These counts describe the current fixtures and extraction method. A green reference-only
coverage run checks the consistency of the examples and cannot establish the same result
for retrieved answers.

## Evidence and evaluation boundaries

1. `RagService` runs with web search disabled. Seed retrieval uses built-in knowledge.
   Vector retrieval uses the existing `withVectorFixture` harness, local hash embeddings,
   pgvector and an ephemeral in-memory PGlite instance on a temporary loopback port.
   The harness applies local migrations and closes the instance after the run. It never
   connects to an installed database or uses an external model.
2. The vector harness publishes the supplied initial and updated editions. Access scopes
   come from the scenario's synthetic audience. The manager-only document is subject to
   the same retrieval and source-link checks as other indexed documents.
3. Before constructing the provider, the runner uses `splitRequests` to select a limit of
   one ranked passage or two for an explicit compound request. The provider copies only
   the final body paragraph of each selected excerpt. It uses each returned ID solely to
   attach a citation. It never reads the question, title or metadata. No case key, expected
   source, reference prose or scoring rule is supplied as an answer hint.
4. If no body is available, the provider returns the typed unsupported information outcome.
   The runner verifies the application's referral copy and absence of evidence. A failed
   request cannot count as a correct referral. The four negative cases are specific
   information requests. This set does not test ambiguous requests needing clarification.
5. Every cited segment must match its resolved body. After delivery, vector chunk IDs are
   translated to document keys from those resolved sources. The runner sends all 25
   candidates to `rag-evaluate-answers.ts --stdin --check`. It reports aggregate counts
   and the number of occurrences of each failure reason. Multiple checks may fail in one case.

The extractor assumes the fixture's one-paragraph bodies and relies on the retriever for
relevance. It cannot infer missing facts, synthesize an answer across arbitrary passages or
verify semantic correctness. No source text, candidate answer or per-question report is saved.
