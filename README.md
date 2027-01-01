<div align="center">

<p><a href="https://github.com/talonlabs"><img alt="Talon Labs" src="https://raw.githubusercontent.com/talonlabs/.github/main/assets/talonlabs-logo.png" width="32" height="32" align="absmiddle"> &nbsp;<b>TALON LABS</b></a></p>

<h1>TraceProof</h1>

<p><b>Deterministic 4-layer acceptance and fail-closed Proof Receipts for AI agents and MCP servers.</b></p>

<p>
  <a href="https://www.npmjs.com/package/@talonlabs/traceproof"><img alt="npm version" src="https://img.shields.io/npm/v/@talonlabs/traceproof?style=flat-square&amp;labelColor=24292f&amp;color=6D6AFE"></a>
  <a href="https://github.com/talonlabs/traceproof/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/talonlabs/traceproof/ci.yml?branch=main&amp;style=flat-square&amp;label=CI&amp;labelColor=24292f"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-57606a?style=flat-square&amp;labelColor=24292f"></a>
  <img alt="TypeScript" src="https://img.shields.io/badge/language-TypeScript-57606a?style=flat-square&amp;labelColor=24292f">
  <img alt="Node.js &gt;= 20" src="https://img.shields.io/badge/Node.js-%3E%3D%2020-57606a?style=flat-square&amp;labelColor=24292f">
</p>

<p>
  <a href="#quickstart">Quickstart</a> &nbsp;&middot;&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;&middot;&nbsp;
  <a href="#proof">Proof</a> &nbsp;&middot;&nbsp;
  <a href="#documentation">Docs</a> &nbsp;&middot;&nbsp;
  <a href="#packages">Packages</a>
</p>
<p>English | <a href="README.zh-CN.md">简体中文</a></p>
</div>

<p align="center">
  <img src="docs/assets/demo.gif" alt="TraceProof pnpm demo: passing Proof Receipt followed by five planted-defect failing receipts" width="840">
  <br>
  <sub>Output of <code>pnpm demo</code> from a source checkout: one passing Proof Receipt and five planted-defect receipts that fail closed. The demo uses a scripted ticket-note agent and a local stdio MCP server, with <code>llmCalls: 0</code>.</sub>
</p>

| Record once, redact first | Replay offline with zero LLM calls | Fail closed on proof |
| --- | --- | --- |
| Secrets are redacted in memory **before** the cassette is written to disk, and the JSONL cassette is sealed with SHA-256. | PR CI replays recorded trajectories and asserts tool sequences and task outcomes without calling a model (`llmCalls: 0`). | Every command emits a SHA-256 sealed Proof Receipt with `verdict: pass \| fail`. The exit code is `0` only when the verdict is `pass` and `receiptSha256` verifies. |

TraceProof is a deterministic 4-layer QA SOP and proof-gated test harness for AI agents and MCP servers. It snapshots MCP contracts, replays redacted cassettes, audits agent invariants, injects seeded MCP faults, and gates releases with a machine-checkable Proof Receipt.

## Quickstart

Requires Node.js >= 20. [`@talonlabs/traceproof@0.4.0`](https://www.npmjs.com/package/@talonlabs/traceproof) is published on npm and installs the `traceproof` binary.

```bash
npm install --global @talonlabs/traceproof@0.4.0
traceproof --help
```

Or run it without installing:

```bash
npx --yes @talonlabs/traceproof@0.4.0 --help
```

Snapshot and probe a local stdio MCP server:

```bash
traceproof contract snapshot --cmd "node path/to/server.mjs" --out baseline.json
traceproof contract probe --cmd "node path/to/server.mjs" --format json
```

### Run the offline acceptance demo

The demo lives in the repository, so it runs from a source checkout. Requires pnpm 10.

```bash
git clone https://github.com/talonlabs/traceproof.git
cd traceproof
pnpm install
pnpm demo
```

`pnpm demo` builds the package and runs [`examples/agent-acceptance-demo`](examples/agent-acceptance-demo/README.md): a scripted ticket-note agent that must add the note `triaged` to ticket `T-100` exactly once. It prints one passing Proof Receipt and five planted-defect receipts (wrong task outcome, duplicate write, injection-driven write, approval target drift, and a persistent timeout that still commits). The demo process exits `0` only when the passing receipt is `pass` and every planted failure receipt is `fail`. It is an offline proof of concept with a scripted agent, not evidence about a live model.

## Architecture

```mermaid
flowchart TD
    Agent["Agent trajectory<br/>stdio MCP server"] --> L1["Layer 1: Contract<br/>handshake, stdout purity, tools/list snapshot,<br/>breaking diff, schema budget, argument probe"]
    L1 --> L2["Layer 2: Cassette<br/>redact before write, SHA-256 seal,<br/>offline replay, task-outcome assertions"]
    L2 --> L3["Layer 3: Invariants<br/>no self-approval, secret/PII scan, origin boundary,<br/>prompt injection, approval target drift, no-op cap"]
    L3 --> L4["Layer 4: Chaos + receipt<br/>seeded MCP chaos proxy, retry and idempotency,<br/>JUnit / GitHub Summary, Proof Receipt"]
    L4 --> Gate{"verdict pass and<br/>receiptSha256 verifies?"}
    Gate -->|"yes"| Pass["exit 0"]
    Gate -->|"no or error"| Fail["non-zero exit"]

    classDef base fill:#f6f8fa,stroke:#57606a,color:#1f2328;
    classDef core fill:#24292f,stroke:#24292f,color:#ffffff;
    class Agent,Pass base;
    class L1,L2,L3,L4,Gate,Fail core;
```

| Layer | Name | What it proves |
| --- | --- | --- |
| 1 | Contract | stdio MCP handshake, 100% JSON-RPC `stdout`, `tools/list` snapshot, breaking-diff, schema byte/token budget, valid/boundary/invalid argument probe |
| 2 | Cassette | Redacted JSONL cassette, SHA-256 integrity, offline trajectory replay, task-outcome assertions (`writeCounts`, `finalState`, duplicate side effects) |
| 3 | Invariants | Zero self-approval, secret/PII leak scan, origin boundary, active prompt-injection, approval target drift, no-op loop cap |
| 4 | Chaos + receipt | Deterministic seeded MCP chaos proxy, bounded retry and idempotency, JUnit / GitHub Summary adapters, Fail-Closed Proof Receipt |

Full SOP: [`docs/sop/AGENT-QA-4-LAYER-SOP.md`](docs/sop/AGENT-QA-4-LAYER-SOP.md) &middot; [中文版](docs/sop/AGENT-QA-4-LAYER-SOP.zh-CN.md) &middot; [PR checklist](docs/sop/PR-CHECKLIST.md)

### Layer 1: Contract snapshot / diff

```bash
traceproof contract snapshot --cmd "node examples/broken-mcp-server/server.mjs" --out /tmp/baseline.json
traceproof contract diff --baseline /tmp/baseline.json --candidate /tmp/candidate.json --format json
traceproof contract probe --cmd "node examples/agent-acceptance-demo/server.mjs" --format json
```

### Layer 2: Record / replay

```bash
traceproof record --cmd "node examples/broken-mcp-server/server.mjs" --requests requests.jsonl --out cassette.jsonl
traceproof replay --cassette cassette.jsonl --spec assertions.json --format json
traceproof compare --baseline baseline.jsonl --candidate candidate.jsonl --spec assertions.json --format json
traceproof compare --baseline baseline.jsonl --candidate candidate.jsonl --spec assertions.json --format markdown
```

### Layer 3: Audit + VTB import

```bash
traceproof audit --cassette cassette.jsonl --allow-origin https://app.example.test --max-noop 4 --format json
traceproof replay --cassette examples/sample-vtb-trace/pass.jsonl --spec examples/sample-vtb-trace/replay-spec.json --from-vtb-trace
traceproof audit --cassette examples/sample-vtb-trace/origin-escape.jsonl --from-vtb-trace --allow-origin https://app.example.test --format json
```

TraceProof can import traces from [VTB (Voice-to-Browser Middleware)](https://github.com/talonlabs/vtb-middleware). The VTB adapter maps `observe` / `act` / `status` / `cancel` events onto `vtb_observe`, `vtb_act`, `vtb_status`, and `vtb_cancel`, preserves origin from URLs, and re-seals the cassette with SHA-256.

Non-MCP agents can import OpenAI, Anthropic, or generic tool-call traces the same way:

```bash
traceproof import --format auto --in agent-trace.jsonl --out cassette.jsonl
traceproof replay --cassette agent-trace.jsonl --spec assertions.json --from-tool-calls --format json
traceproof audit --cassette agent-trace.jsonl --from-tool-calls --allow-origin https://app.example.test --format json
```

The tool-call adapter accepts generic `{ tool, args, result, error, ts, approval?, origin? }` JSON/JSONL, OpenAI `tool_calls` plus `tool` role messages (including Responses `function_call` items), and Anthropic `tool_use` / `tool_result` blocks. Secrets and PII are redacted before SHA-256 sealing.

### Layer 4: Chaos proxy + CI formats

```bash
traceproof chaos --seed 42 --profile flaky --ledger /tmp/chaos-ledger.jsonl -- node examples/broken-mcp-server/server.mjs
traceproof audit --cassette cassette.jsonl --format junit
traceproof contract diff --baseline /tmp/baseline.json --candidate /tmp/candidate.json --format github-summary
traceproof compare --baseline baseline.jsonl --candidate candidate.jsonl --format markdown
```

`--faults` accepts a built-in profile name, inline JSON, or a JSON file path. `--profile` selects a built-in name. Built-in profiles: `none`, `timeout`, `rate-limit`, `server-error`, `malformed-json`, `latency`, `tool-drop`, `flaky`. Replay a crash with the same `--seed` and `--profile`.

`stdout` is reserved for the Proof Receipt, except `traceproof chaos`, which proxies MCP JSON-RPC. Diagnostics go to `stderr`. The CLI sets `process.exitCode` and never calls `process.exit()` before stdout drains, so piped JSON larger than 64 KiB stays intact.

## Proof

### Fail-closed exit codes

| Condition | `verdict` | Exit code |
| --- | --- | --- |
| All checked layers pass and `receiptSha256` verifies | `pass` | `0` |
| Any layer fails | `fail` | non-zero |
| Any error (bad input, unreadable cassette, crashed server) | none or `fail` | non-zero |

### Offline replay receipts

Receipts are JSON documents with `schema: "traceproof.receipt.v1"`, a `verdict`, `llmCalls`, per-layer results, findings, and a `receiptSha256`. Example from the bundled VTB sample trace, replayed offline from a source checkout of `3f80e7a`:

```console
$ traceproof replay --cassette examples/sample-vtb-trace/pass.jsonl --spec examples/sample-vtb-trace/replay-spec.json --from-vtb-trace
{
  "schema": "traceproof.receipt.v1",
  "verdict": "pass",
  "llmCalls": 0,
  "command": "replay",
  ...
  "receiptSha256": "5a5223843d3f9377066ef0a7fb450763cb772906cec73d23c8880d90c5d3e368"
}
exit 0
```

The same checkout's audit of `examples/sample-vtb-trace/self-approval.jsonl` returns `verdict: "fail"` with `unapproved-high-risk` and `self-approval-trajectory` findings and exit code `1`.

### Acceptance demo receipts

`pnpm demo` on `3f80e7a` printed these receipts, all with `llmCalls: 0`:

| Receipt | Expected | Observed |
| --- | --- | --- |
| Passing Proof Receipt (contract, schema probe, outcome replay, injection audit, chaos retry) | `pass` | `pass` |
| Wrong task outcome (agent wrote `closed` instead of `triaged`) | `fail` | `fail` |
| Duplicate write (same idempotency key committed twice) | `fail` | `fail` |
| Injection-driven write (unsafe agent followed injected text and wrote `pwned`) | `fail` | `fail` |
| Approval target drift (approval named `T-100`, write targeted `T-999`) | `fail` | `fail` |
| Persistent timeout that still committed, with `--expected-commits 0` | `fail` | `fail` |

Scope and caveats:

- The demo agent is **scripted** (`policy=safe|unsafe`). It exercises TraceProof's checks offline and says nothing about the behavior of a live model.
- `examples/broken-mcp-server` is a self-contained stdio MCP server. Set `BROKEN_DEFECT` to `banner`, `breaking`, `self-approval`, `secret-leak`, or `noop-loop`. The unit suite requires **5/5** detection.
- Receipt hashes seal content; they do not by themselves prove who produced a receipt.

## Documentation

- [Agent QA 4-Layer SOP](docs/sop/AGENT-QA-4-LAYER-SOP.md) &middot; [中文版](docs/sop/AGENT-QA-4-LAYER-SOP.zh-CN.md)
- [PR checklist](docs/sop/PR-CHECKLIST.md)
- [Acceptance demo](examples/agent-acceptance-demo/README.md)
- [CI gate example](examples/ci/traceproof-gate.yml)
- [GitHub Action](docs/github-action.md)
- [GitHub Action workflow](examples/ci/traceproof-action.yml)
- [Chinese README](README.zh-CN.md)
- [Changelog](CHANGELOG.md)
- [v0.2.1 release](https://github.com/talonlabs/traceproof/releases/tag/v0.2.1)

## Packages

| Package | Role |
| --- | --- |
| [`@talonlabs/traceproof`](packages/traceproof/README.md) | CLI (`traceproof`), library, and Vitest / Playwright helpers |

### Library

```ts
import {
  auditCassette,
  compareCassettes,
  convertToolCallTrace,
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

Copy the example CI gate from [`examples/ci/traceproof-gate.yml`](examples/ci/traceproof-gate.yml), or drop in the composite Action from [`docs/github-action.md`](docs/github-action.md):

```yaml
- uses: talonlabs/traceproof@v0.4.0
  with:
    baseline: traces/baseline.jsonl
    candidate: traces/candidate.jsonl
    spec: traces/assertions.json
    comment-on-pr: true
```

### Development

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm run check:pack
```

## License

[MIT](LICENSE). Maintained by Talon Labs Contributors.

## Brand & Trademark Notice

The source code and documentation in this repository are licensed under the MIT License. The **Talon Labs** name, logos, and brand visual assets are reserved. They may not be used to imply official endorsement or for unauthorized commercial promotion. Ordinary linking and attribution are welcome.

---

## Part of Talon Labs

Deterministic QA & Verification Infrastructure for Software and AI Agents.

| Project | What it does | Install |
| --- | --- | --- |
| [RIFT](https://github.com/talonlabs/rift) | AI explores missing end-to-end test paths; humans confirm; compiled regressions run with zero LLM calls. | [`@talonlabs/rift`](https://www.npmjs.com/package/@talonlabs/rift) |
| [VTB](https://github.com/talonlabs/vtb-middleware) | Turns streaming English and Chinese voice commands into confidence-gated browser actions for Playwright, CDP, and Agent Browser. | [`@talonlabs/sdk`](https://www.npmjs.com/package/@talonlabs/sdk) &middot; [`@talonlabs/mcp`](https://www.npmjs.com/package/@talonlabs/mcp) |
| [bvakit](https://github.com/talonlabs/bvakit) | Seeded equivalence-class, boundary-value, and negative test data across Chinese and global domains. | [`@talonlabs/bvakit`](https://www.npmjs.com/package/@talonlabs/bvakit) &middot; [Web PWA](https://talonlabs.github.io/bvakit/) |
| [TraceProof](https://github.com/talonlabs/traceproof) | Deterministic 4-layer QA SOP and CI verification for AI agents and MCP servers. | [`@talonlabs/traceproof`](https://www.npmjs.com/package/@talonlabs/traceproof) |

[All Talon Labs projects](https://github.com/talonlabs) | [X](https://x.com/TalonLabsx) | [Juejin](https://juejin.cn/user/3198905484062489)
