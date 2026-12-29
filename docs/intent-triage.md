# Offline intent triage study

On the same 15 synthetic pairs, the original classifier matched **27 of 30**
expected first decisions. The revised classifier matched **30 of 30**. Three
decisions improved and none regressed. Both runs include the same three
expected schema rejections. The minimum remains **two significant words**.

## Reproduce the comparison

From the OA repository root with workspace dependencies installed, run

```sh
node --import tsx scripts/intent-triage.ts --check
node --import tsx --test --test-concurrency=1 apps/web/src/server/modules/rag-workflows/ragWorkflow.refinement.test.ts scripts/intent-triage.test.mjs
```

The [study](../scripts/intent-triage.ts) checks each built-in request against
the [body validator](../apps/web/src/server/modules/rag-workflows/ragWorkflow.dto.ts)
and [context schema](../apps/web/src/server/modules/rag-workflows/ragWorkflow.contracts.ts).
The schema rejects caller-supplied approval, caller-supplied access scopes and
a context with no active scopes. Those cases bypass both classifiers.

For the other 27 requests, the script sends identical inputs and context to
the [frozen refinement path](../scripts/intent-triage.before.ts) and the
[current refinement path](../apps/web/src/server/modules/rag-workflows/ragWorkflow.refinement.ts).
The snapshot retains the pre-fix working tree's `refineInput` and its helpers.
The file header records the source blob hash. The snapshot is only used by
the diagnostic. Both versions use the same labels and the same current schemas.

The single JSON object includes `comparison.before`, `comparison.after`,
`comparison.changes`, gains and losses. `baseline` describes the current
classifier. Each entry in `rows` shows both decisions, the current missing
fields and any proposed tool. The output uses fixed case labels and omits
messages, titles, request identifiers and actor details. The script accepts
no external examples, starts no server and calls no retriever, model or tool.

## What changed

| Case          | Original  | Current    | Reason                                                                         |
| ------------- | --------- | ---------- | ------------------------------------------------------------------------------ |
| `targetA`     | `execute` | `clarify`  | “Please update.” has no object. Polite wording alone cannot supply the target. |
| `pronounB`    | `clarify` | `navigate` | “Find IT.” names a department. “Find it.” still needs a reference.             |
| `paraphraseB` | `answer`  | `navigate` | “Would you mind finding the handbook?” leads with a polite lookup request.     |

The workflow asks for a missing target on a bare action even if the request
meets the word count. A clarification can supply the target. The classifier
takes the intent from the leading request, so a title or clarification
cannot switch it to another tool. The direct [tests](../scripts/intent-triage.test.mjs)
also cover timing words, other verbs, how-to questions, negation, compound
requests and Chinese and Spanish text. The navigation patterns cover a small
set of English constructions, including “do you mind locating” and “would
you mind showing”. These tests establish limited mixed-language behavior.
They do not measure general multilingual accuracy.

For the 22 ready requests, the study builds and validates the current
[proposed plan](../apps/web/src/server/modules/rag-workflows/ragWorkflow.planning.ts).
All 22 proposals are read-only. Navigation proposes a knowledge-map search.
The other intents, including `execute`, propose a grounded answer. Five
requests need clarification. Evidence checks, authorization and execution
remain outside the study.

## Word-count sensitivity

The [workflow](../apps/web/src/server/modules/rag-workflows/ragWorkflow.workflow.ts)
uses ordered language rules for intent. The numeric boundary controls
clarification. There is no intent confidence cutoff here. The
[vector score study](rag-threshold-study.md) covers passage selection separately.

The study uses the production word counter after reference and glossary
replacement. It counts letter and number sequences longer than two UTF-16
units, excluding `the`, `this`, `that`, `what` and `how`. Uppercase `IT` and
`HR` also count for navigation. Greetings retain their exception.
The `sensitivity` trials vary only the `requested_outcome` check. They preserve
intent, missing targets, unresolved references and schema rejections.

| Minimum words | Correct first decisions | Clarifications | Extra | Missed | Wrong intent | Rejections | Gains / losses versus current |
| ------------: | ----------------------: | -------------: | ----: | -----: | -----------: | ---------: | ----------------------------: |
|             1 |                   29/30 |              4 |     0 |      1 |            0 |          3 |                         0 / 1 |
|             2 |                   30/30 |              5 |     0 |      0 |            0 |          3 |                         0 / 0 |
|             3 |                   24/30 |             11 |     6 |      0 |            0 |          3 |                         0 / 6 |

At one word, “Find.” would skip clarification. At three words, six clear
requests would be delayed. The alternatives are offline simulations.
These examples support retaining the current minimum for this set. They
cannot establish historical settings, production accuracy or task completion.

`--check` exits 1 for any current decision error, an unexpected tool or impact,
or a mismatch between the two-word simulation and production. The tests
pin the original results and all three transitions. A completed report without
`--check` exits 0. Invalid flags or a failed run exit 2.
