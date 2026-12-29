# Offline answer coverage

The [coverage runner](../scripts/rag-evaluate-answers.ts) checks whether a candidate includes
the required substance of each request and cites the corresponding document at the point of
use. This is a deterministic English phrase and citation test. It makes no model, database
or network calls.

## Run a check

From the OA root with project dependencies installed, check the local references and the CLI tests.

```sh
node --import tsx scripts/rag-evaluate-answers.ts --check
node --test --test-concurrency=2 scripts/rag-evaluate-answers.test.mjs
```

**Reference mode** checks fixture consistency. It uses 16 original single-source reference
answers, five explicit synthetic examples and four typed unsupported outcomes. Four examples
separate different sources into citation segments. The fifth expands the original shared
first-week timing into two explicit obligations. A passing reference run says nothing about
a model's performance.

**Candidate mode** reads one UTF-8 JSON array from standard input. Use the following PowerShell
command with a local batch. No reference text or example fills a missing candidate.

```powershell
Get-Content -LiteralPath ./candidates.json -Raw -Encoding UTF8 |
  node --import tsx scripts/rag-evaluate-answers.ts --stdin --check
```

A full batch must contain exactly one candidate for each of the 25 original questions in any
order. For a single-case check add `--case dataset/id` to `--stdin` and supply exactly one
matching item. The following PowerShell 7 example reads the original question and submits two
synthetic answer segments in reverse request order.

```powershell
$row = Get-Content -LiteralPath scripts/fixtures/onboarding-vector.jsonl -Encoding UTF8 |
  ForEach-Object { $_ | ConvertFrom-Json } |
  Where-Object { $_.id -eq 'laptop-and-mileage' }
$batch = @{
  dataset = 'vector'
  id = $row.id
  question = $row.input.question
  answer = @{
    kind = 'answered'
    citationSegments = @(
      @{ markdown = 'Include the travel receipt with your mileage reimbursement.'; sourceIds = @('mileage-claims') }
      @{ markdown = 'Pick up the notebook from the equipment counter.'; sourceIds = @('laptop-collection') }
    )
  }
} | ConvertTo-Json -AsArray -Depth 8
$batch | node --import tsx scripts/rag-evaluate-answers.ts --stdin --case vector/laptop-and-mileage --check
```

Remove either segment to exercise a missing part. Swap the two source IDs to exercise
incorrect citations. Both runs return 1 with `--check`.

## Candidate contract

Each array item has exactly `dataset`, `id`, `question` and `answer`. The dataset is
`retrieval` or `vector`. Copy the original `id` and exact `input.question`. Identical text
can have different evidence for different audiences and editions. The two passport examples
also share an ID, so the dataset is part of the key. Candidates cannot override the question,
audience, edition, expected answer or source list.

- For `kind: "answered"`, supply 1–32 `citationSegments` with nonempty `markdown` and an array
  of distinct `sourceIds`. Use the original document IDs, including for vector cases. An empty
  array records a missing citation. Optional `content` must equal the joined segments after
  whitespace normalization. Exclude usage, links and other metadata.
- For a question without supporting evidence, supply
  `{"kind":"unsupported","subject":"information"}` as the answer. Free-form prose cannot
  establish abstention.

## Review the rules

[The rule file](../scripts/fixtures/onboarding-answer-coverage.jsonl) joins the unchanged
[11 retrieval examples](../scripts/fixtures/onboarding-retrieval.jsonl) and
[14 vector examples](../scripts/fixtures/onboarding-vector.jsonl) by dataset and ID. The
runner checks the complete key set and verifies that every rule's source set matches
`metadata.expectedIds`. The 21 answerable questions have 37 checks. Four cases have no
authorized answer in their gold set.

| Multi-request case                | First check                           | Second check                               |
| --------------------------------- | ------------------------------------- | ------------------------------------------ |
| `retrieval/new-hire`              | Manager meeting and first-week timing | Training completion and first-week timing  |
| `retrieval/setup-and-benefits`    | Engineering environment and access    | HR knowledge base for benefits             |
| `retrieval/manager-and-roadmap`   | Manager meeting in week one           | Roadmap themes in product onboarding       |
| `vector/laptop-and-mileage`       | Laptop pickup at the equipment desk   | Travel receipt attached to a mileage claim |
| `vector/orientation-and-benefits` | Orientation in the training room      | Forms sent to the people office            |

Each check names one `sourceId`. Each inner list in `terms` contains alternative phrases.
One phrase from **every** list must occur in the same affirmative clause. The first list
also helps identify an attempted topic. Matching ignores case and punctuation and uses
whole words. A clause ends at a line break, semicolon or sentence punctuation followed by
whitespace. Questions and clauses with common negation markers do not earn credit.

Each qualifying clause inherits its own segment's source IDs. The segment must cite exactly
the required document. Several facts may share one source. Use separate segments for
different sources. A pooled citation list, an extra ID or a correct citation elsewhere
cannot repair the wrong one.

## Results and limits

The report contains the mode, case counts, number of cases without evidence, covered and
total positive checks, and failures. `r003` means line 3 of the retrieval file and `v007`
means line 7 of the vector file. `part` counts from 1 in the rule's check order. The report
and error messages omit question and answer text.

| Reason                                | Interpretation                                                                                        |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `missing_part`                        | A requested part was omitted or the whole answer was withheld.                                        |
| `off_topic`                           | The candidate attempted a part without matching its required phrases, or no clause matched any check. |
| `missing_citation` / `wrong_citation` | The substance matched but a matching segment lacked the required exclusive citation.                  |
| `unmatched_claim`                     | All required parts matched, but an extra clause had no matching rule.                                 |
| `unsupported_claim` / `wrong_refusal` | The gold case has no evidence, but the candidate supplied an answer or the wrong unsupported subject. |

Without `--check`, valid inputs produce a report and exit 0. With `--check`, any failed
case exits 1. Missing, repeated, unrelated or malformed candidates and invalid arguments
exit 2 without a partial report.

A match does not prove that a claim is true or that a source entails it. Different wording,
abbreviations, pronouns and extra explanations can cause false failures. Contradictions
inside one clause can escape the checks. The distinction between an omission and an
off-topic attempt is heuristic. Review disputed results against the local examples. This
tool does not test live retrieval, access controls or answer generation.
