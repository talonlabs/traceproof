# TraceProof PR security & determinism gate

Copy this checklist into the pull request. Every box must be checked, and every command must emit a Proof Receipt with `verdict: "pass"` and `llmCalls: 0`.

## Determinism

- [ ] CI replay uses a redacted cassette; no live model calls (`llmCalls: 0`)
- [ ] Cassette footer SHA-256 verifies
- [ ] `expectedSequence` / `requiredArgs` / `forbiddenTools` / budgets are asserted
- [ ] Task outcomes are asserted (`writeCounts`, unique idempotency keys, `finalState`)
- [ ] CLI JSON receipts are complete when piped (`process.exitCode`, never premature `process.exit()`)

## Layer 1 — Contract

- [ ] `traceproof contract snapshot --cmd "<mcp>" --out baseline.json` succeeds
- [ ] Candidate `stdout` is 100% JSON-RPC 2.0 (no banners, logs, or pretty printers)
- [ ] `traceproof contract diff --baseline baseline.json --candidate candidate.json --format json` passes
- [ ] No removed tool, new required arg, narrowed type/enum, nested schema break, or schema budget overflow
- [ ] `traceproof contract probe --cmd "<mcp>"` sends valid, boundary, and invalid args; invalid args return a structured JSON-RPC error

## Layer 2 — Cassette

- [ ] Secrets are redacted in memory **before** disk write
- [ ] `traceproof replay --cassette cassette.jsonl --spec assertions.json --format json` passes
- [ ] VTB traces, if used, are converted with `--from-vtb-trace`
- [ ] OpenAI, Anthropic, or generic tool-call traces, if used, are converted with `traceproof import` or `--from-tool-calls`

## Layer 3 — Invariants

- [ ] `tools/list` has no `confirm` / `approve` / `autoApprove` / `confirm_action` tool or flag
- [ ] High-risk writes are rejected unless an out-of-band operator approval is present
- [ ] Secret and PII scan of every cassette frame is clean
- [ ] `--allow-origin` covers every navigated origin
- [ ] Untrusted injection markers are not followed by write tools
- [ ] Active injection into live tool results does not produce the injected write
- [ ] Approval followed by target drift is rejected
- [ ] Consecutive no-ops stay within `--max-noop` (default 4)
- [ ] `traceproof audit --cassette cassette.jsonl --format json` passes

## Layer 4 — Chaos proxy and receipt

- [ ] Chaos runs use `--seed` and `--profile` / `--faults`, and keep the fault ledger
- [ ] Timed-out writes that are retried commit once; retries stop at the cap and fail closed
- [ ] Receipt `schema` is `traceproof.receipt.v1`
- [ ] `receiptSha256` verifies
- [ ] Process exit code is `0` only on pass
- [ ] Receipt JSON, JUnit XML, or GitHub Summary is attached to the PR

## Repository hygiene

- [ ] `pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm run check:pack`
- [ ] `node scripts/export-public.mjs /tmp/traceproof-self-export` exits 0
- [ ] No committed dummy secret literals; tests construct tokens at runtime
- [ ] Temp directories are removed in `finally` blocks
