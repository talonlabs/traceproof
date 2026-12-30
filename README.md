# TraceProof

**Deterministic 4-Layer QA SOP & Proof-Gated Test Harness for AI Agents and MCP Servers**

Record once with secrets redacted, replay offline in PR CI with `llmCalls: 0`, inject seeded MCP faults, and gate releases with a Fail-Closed JSON Proof Receipt.

- Record once, redact **before** disk write
- Replay offline in CI with **zero LLM calls**
- Gate releases with a SHA-256 sealed Proof Receipt (`verdict: pass | fail`)
- MIT License · Node.js >= 20 · TypeScript strict · pnpm workspace

Chinese documentation: [`README.zh-CN.md`](README.zh-CN.md)

## 4-Layer SOP

| Layer | Name | What it proves |
| --- | --- | --- |
| 1 | Contract | stdio MCP handshake, 100% JSON-RPC `stdout`, `tools/list` snapshot, breaking-diff, schema byte/token budget, valid/boundary/invalid argument probe |
| 2 | Cassette | Redacted JSONL cassette, SHA-256 integrity, offline trajectory replay, task-outcome assertions (`writeCounts`, `finalState`, duplicate side effects) |
| 3 | Invariants | Zero self-approval, secret/PII leak scan, origin boundary, active prompt-injection, approval target drift, no-op loop cap |
| 4 | Chaos + receipt | Deterministic seeded MCP chaos proxy, bounded retry and idempotency, JUnit / GitHub Summary adapters, Fail-Closed Proof Receipt |

Full SOP: [`docs/sop/AGENT-QA-4-LAYER-SOP.md`](docs/sop/AGENT-QA-4-LAYER-SOP.md) · [中文版](docs/sop/AGENT-QA-4-LAYER-SOP.zh-CN.md) · [PR checklist](docs/sop/PR-CHECKLIST.md)

## Quick start

```bash
pnpm install
pnpm build
pnpm test
pnpm demo
```

The offline acceptance demo is documented in [`examples/agent-acceptance-demo/README.md`](examples/agent-acceptance-demo/README.md).

### Layer 1 — Contract snapshot / diff

```bash
traceproof contract snapshot --cmd "node examples/broken-mcp-server/server.mjs" --out /tmp/baseline.json
traceproof contract diff --baseline /tmp/baseline.json --candidate /tmp/candidate.json --format json
traceproof contract probe --cmd "node examples/agent-acceptance-demo/server.mjs" --format json
```

### Layer 2 — Record / replay

```bash
traceproof record --cmd "node examples/broken-mcp-server/server.mjs" --requests requests.jsonl --out cassette.jsonl
traceproof replay --cassette cassette.jsonl --spec assertions.json --format json
```

### Layer 3 — Audit + VTB import

```bash
traceproof audit --cassette cassette.jsonl --allow-origin https://app.example.test --max-noop 4 --format json
traceproof replay --cassette examples/sample-vtb-trace/pass.jsonl --spec examples/sample-vtb-trace/replay-spec.json --from-vtb-trace
traceproof audit --cassette examples/sample-vtb-trace/origin-escape.jsonl --from-vtb-trace --allow-origin https://app.example.test --format json
```

The VTB adapter maps `observe` / `act` / `status` / `cancel` events onto `vtb_observe`, `vtb_act`, `vtb_status`, and `vtb_cancel`, preserves origin from URLs, and re-seals the cassette with SHA-256.

### Layer 4 — Chaos proxy + CI formats

```bash
traceproof chaos --seed 42 --profile flaky --ledger /tmp/chaos-ledger.jsonl -- node examples/broken-mcp-server/server.mjs
traceproof audit --cassette cassette.jsonl --format junit
traceproof contract diff --baseline /tmp/baseline.json --candidate /tmp/candidate.json --format github-summary
```

`--faults` accepts a built-in profile name, inline JSON, or a JSON file path. `--profile` selects a built-in name. Built-in profiles: `none`, `timeout`, `rate-limit`, `server-error`, `malformed-json`, `latency`, `tool-drop`, `flaky`. Replay a crash with the same `--seed` and `--profile`.

`stdout` is reserved for the Proof Receipt, except `traceproof chaos`, which proxies MCP JSON-RPC. Diagnostics go to `stderr`. The CLI sets `process.exitCode` and never calls `process.exit()` before stdout drains, so piped JSON larger than 64 KiB stays intact.

Exit codes: `0` only when `verdict` is `pass` and `receiptSha256` verifies; any failure or error is non-zero.

## Library

```ts
import {
  auditCassette,
  convertVtbTrace,
  diffContracts,
  replayCassette,
  runChaosProxy,
  sealReceipt,
} from "@talonlabs/traceproof";
import { assertTraceProof, runTraceProofAudit } from "@talonlabs/traceproof/vitest";
import { attachTraceProofToTestInfo, createTraceProofReporter } from "@talonlabs/traceproof/playwright";
```

Vitest and Playwright helpers have zero required peer dependencies. Playwright is not a runtime dependency of this package.

Copy the example CI gate from [`examples/ci/traceproof-gate.yml`](examples/ci/traceproof-gate.yml).

## Planted-defect server

`examples/broken-mcp-server` is a self-contained stdio MCP server. Set `BROKEN_DEFECT` to `banner`, `breaking`, `self-approval`, `secret-leak`, or `noop-loop`. The unit suite requires **5/5** detection.

## Scripts

```bash
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm run check:pack
node scripts/export-public.mjs /tmp/traceproof-self-export
```

## License

MIT © Talon Labs Contributors

## Brand & Trademark Notice

The source code and documentation in this repository are licensed under the MIT License. The **Talon Labs** name, logos, and brand visual assets are reserved. They may not be used to imply official endorsement or for unauthorized commercial promotion. Ordinary linking and attribution are welcome.

---

## Part of Talon Labs

Deterministic QA & Verification Infrastructure for Software and AI Agents.

[RIFT](https://github.com/talonlabs/rift) | [VTB](https://github.com/talonlabs/vtb-middleware) | [bvakit](https://github.com/talonlabs/bvakit)

[All Talon Labs projects](https://github.com/talonlabs) | [X](https://x.com/TalonLabsx) | [Juejin](https://juejin.cn/user/3198905484062489)
