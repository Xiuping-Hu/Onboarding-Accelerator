# How headings change near-tie rankings

Run the offline study from the repository root with the workspace dependencies installed.

```sh
node --import tsx scripts/rag-heading-study.ts --check
node --test --test-concurrency=1 scripts/rag-heading-study.test.mjs
```

The [study](../scripts/rag-heading-study.ts) calls the production
[source merger](../apps/web/src/server/sourceMerger.ts) for every ranking. Eight synthetic
candidate sets each have two question wordings and four views of the same passages.
This gives 16 question and candidate combinations and 64 rankings. Only the wording and
the visible heading fields vary within each set. Scores, IDs, candidate order, excerpts,
document keys, versions and section keys stay fixed.

| View          | Fields available to the merger     | Target ranked first |
| ------------- | ---------------------------------- | ------------------: |
| `full`        | Title, source title and section    |               14/16 |
| `titleOnly`   | `title` and `metadata.sourceTitle` |               10/16 |
| `sectionOnly` | `metadata.section`                 |                8/16 |
| `neither`     | All three heading fields blank     |                6/16 |

## Observed ranks

Rank 1 means the passage with the correct instruction came first. Both wordings gave the
same full candidate order in all 32 paired comparisons. The questions exercise VPN or
SSO abbreviations and their full names. The rows below show one rank per view because
the two wordings agreed.

| Candidate set                                                  | Raw score gap | Neither | Title only | Section only | Full |
| -------------------------------------------------------------- | ------------: | ------: | ---------: | -----------: | ---: |
| Relevant title                                                 |          0.01 |       2 |          1 |            2 |    1 |
| Relevant source title                                          |          0.01 |       2 |          1 |            2 |    1 |
| Relevant section                                               |          0.01 |       2 |          2 |            1 |    1 |
| Matching terms split across fields                             |          0.03 |       2 |          2 |            2 |    1 |
| Misleading title                                               |          0.01 |       1 |          1 |            1 |    1 |
| Misleading title with a wider gap                              |          0.05 |       1 |          1 |            1 |    1 |
| Relevant title with a wider gap                                |          0.05 |       2 |          2 |            2 |    2 |
| Repeated passage and distinct instruction under the same title |          0.01 |       1 |          1 |            1 |    1 |

Compared with the masked view, restoring all headings gained eight first places.
Eight outcomes stayed the same and none became worse. Before the correction, a parking
instruction at 0.80 with a misleading title displaced the remote access instruction at
0.81 for both phrasings. The full view then scored 12/16.

The merger now checks for the requested subject in the passage body before it lets
a heading overtake an equally strong or stronger direct match. It ignores a repeated
breadcrumb at the start of the excerpt. When all candidate bodies use indirect wording,
headings can still break ties. The raw similarity scores remain unchanged.
The relevant title at a 0.05 deficit still cannot overcome the gap. These examples
cannot establish the best production threshold.

## Reading the check

The CLI prints one JSON object. `rows` gives one-based target ranks for the original
and paraphrased questions. A missing target has rank `null`. The duplicate case checks
that three candidates leave two distinct instructions, retaining the stronger copy.
Its gap compares the two distinct instructions. Every view checks the retained IDs
and original scores.

`--check` exits 1 for a violated rank control, a change in order between paraphrases,
an altered score or an unexpected retained set. The check requires the correct passage
to remain first in every view for both misleading gaps. Without `--check` the command
only reports results.
Unsupported arguments and execution errors exit 2.

This is a controlled comparison of heading signals on supplied knowledge-base candidates.
It excludes local lexical filtering, indexing, embeddings, access checks and answer
generation. The counts describe these synthetic combinations only. They cannot estimate
production accuracy or the effect of a historical algorithm change.
