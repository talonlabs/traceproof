# TraceProof GitHub Action

Use the composite action at the repository root to replay and compare deterministic agent traces in CI. The gate is offline (`llmCalls: 0`), writes a sanitized Markdown report, and fails closed on regressions or redaction findings.

## Drop-in workflow

```yaml
name: traceproof-gate

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  traceproof:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - uses: talonlabs/traceproof@v0.4.0
        with:
          baseline: traces/baseline.jsonl
          candidate: traces/candidate.jsonl
          spec: traces/assertions.json
          comment-on-pr: true
```

Copy [`examples/ci/traceproof-action.yml`](../examples/ci/traceproof-action.yml) for a complete workflow, including artifact upload.

A local checkout can use the same action with `uses: ./`. The Action needs Node.js >= 20. If `packages/traceproof/dist/cli.js` is missing, it builds from source with `pnpm`, `corepack pnpm`, or `npx pnpm@10.33.4`, so callers do not need a separate `pnpm/action-setup` step.

Fork pull requests often cannot write comments. When `comment-on-pr` receives HTTP 403, the Action warns and keeps the gate result.

## What the action runs

1. Optionally converts VTB or tool-call traces when `from-vtb-trace` or `from-tool-calls` is `true`.
2. Replays the candidate cassette when `spec` is set.
3. Compares `baseline` and `candidate` with `traceproof compare --format markdown`.
4. Audits the candidate for secret and PII leaks.
5. Writes `report-path` (default `traceproof-report.md`) and appends the same Markdown to `$GITHUB_STEP_SUMMARY`.
6. When `comment-on-pr: true` on a `pull_request` event, creates or updates one sticky comment marked with `<!-- traceproof-pr-report -->`.

The job exits non-zero when replay or compare fails, when the candidate still contains secrets or PII, or when the Markdown report cannot be proven free of secrets.

## Inputs

| Input | Default | Purpose |
| --- | --- | --- |
| `baseline` | empty | Baseline cassette for compare |
| `candidate` | empty | Candidate cassette. `cassette` is accepted as an alias |
| `cassette` | empty | Candidate cassette for replay-only runs |
| `spec` | empty | Replay/compare assertion spec |
| `allow-origin` | empty | Comma-separated Layer 3 origin allow-list |
| `max-noop` | `4` | Consecutive no-op cap |
| `from-vtb-trace` | `false` | Convert VTB traces before gating |
| `from-tool-calls` | `false` | Convert OpenAI, Anthropic, or generic tool-call traces |
| `comment-on-pr` | `false` | Upsert the sticky PR comment |
| `github-token` | `${{ github.token }}` | Token for the sticky comment |
| `report-path` | `traceproof-report.md` | Markdown report path |
| `working-directory` | `.` | Base directory for input paths |
| `fail-on-regression` | `true` | Fail the job on a failed gate |
| `cli-path` | empty | Optional TraceProof CLI path |

Provide `baseline` plus `candidate` for regression compare. Provide `candidate` (or `cassette`) plus `spec` for replay-only. Providing all three runs replay and compare.

## Outputs

| Output | Meaning |
| --- | --- |
| `passed` | `true` when the gate passed |
| `regressions` | Finding count across replay, compare, and redaction receipts |
| `report_path` | Path to the Markdown report |

## Markdown report

`traceproof compare --format markdown` prints a GitHub-flavored report with:

- Overall `PASS` / `FAIL` gate status
- Baseline versus candidate steps, status errors, latency, and token/cost totals
- A tool-call table with status, latency deltas, and cost deltas
- Regression findings
- Secret and redaction findings

Receipts are redacted before formatting. Markdown cells are sanitized again, HTML comment markers are escaped, and the formatter withholds the report if a secret-like string remains.

`--format markdown` is also available on `replay`, `audit`, and `contract diff`.

## Sticky comments

Repeated pushes update the existing comment instead of posting a new one. The action looks for `<!-- traceproof-pr-report -->` in pull request comments and patches that comment in place. Grant `pull-requests: write` when `comment-on-pr` is enabled.

## CLI

```bash
traceproof compare --baseline traces/baseline.jsonl --candidate traces/candidate.jsonl --spec traces/assertions.json --format markdown
traceproof replay --cassette traces/candidate.jsonl --spec traces/assertions.json --format markdown
```

Exit code `0` means the Proof Receipt verdict is `pass` and `receiptSha256` verifies.
