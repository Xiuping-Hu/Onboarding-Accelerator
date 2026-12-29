# Compare onboarding evaluation runs

Use this check when changing retrieval, memory or the response policy. It compares
the same cases across runs. Run the individual acceptance checks too. An unchanged
failure can pass a regression comparison.

| Report           | Generate both snapshots with                             |
| ---------------- | -------------------------------------------------------- |
| Seed retrieval   | `npm --silent run rag:evaluate`                          |
| Vector retrieval | `npm --silent run rag:evaluate:vector`                   |
| Remembered items | `npm --silent run rag:evaluate:memory`                   |
| Answer coverage  | `npm --silent run rag:evaluate:answers -- --with-cases`  |
| Response safety  | `npm --silent run rag:evaluate:safety -- --with-cases`   |
| Cached citations | `npm --silent run rag:evaluate:cache -- --with-exchange` |

## Run a comparison

These commands use the local safety fixtures in PowerShell 7. Keep the baseline
from the version under review in the same shell, then run the second command
after applying the candidate change. Running both on the same revision checks
repeatability.

```powershell
$baseline = npm.cmd --silent run rag:evaluate:safety -- --with-cases | ConvertFrom-Json -NoEnumerate
if ($LASTEXITCODE -ne 0) { throw 'Baseline evaluation failed' }

$current = npm.cmd --silent run rag:evaluate:safety -- --with-cases | ConvertFrom-Json -NoEnumerate
if ($LASTEXITCODE -ne 0) { throw 'Candidate evaluation failed' }
@{ baseline = $baseline; current = $current } |
  ConvertTo-Json -Depth 30 -Compress |
  npm.cmd --silent run rag:compare -- --check
if ($LASTEXITCODE -ne 0) { throw 'Check the comparison result' }
```

Exit code 0 means no regression was found. With `--check`, code 1 means at
least one regression. Code 2 means the inputs were invalid or could not be
compared. Omit `--check` to inspect a valid report with regressions. Counts
can include several changes to one case, such as a cold and a warm citation
order change.

## Read the result

- Case order can vary. Missing, repeated or substituted identifiers invalidate
  a comparison. Ranking checks use the expected identifiers and the supplied
  index inventory. A missing target, a later rank or a loss of precision can
  fail a case even when the overall hit count stays the same.
- A cache comparison checks cold and warm evidence separately, including
  citation order. It also checks whether a previously passing scenario,
  evidence check, consistency check or usage check now fails.
- Answer and safety reports with `--with-cases` include a case manifest.
  Each entry has an evaluation identifier and a fingerprint of the fixture.
  Changing an expectation or replacing a successful example makes the
  comparison invalid. Review the changed fixture and establish a new baseline
  separately. A manifest on just one side is rejected.
- Two legacy summaries without manifests can still be compared on their
  counts and reported failures. They cannot establish whether successful
  cases were swapped. Keep reports private. Identifiers and fingerprints
  can reveal that two evaluations used the same inputs.

The [comparison tests](../scripts/rag-degradation-ratchet.test.mjs) include
cases where aggregate pass rates would hide lost evidence.
