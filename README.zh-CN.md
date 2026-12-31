# TraceProof

**面向 AI Agent 与 MCP Server 的确定性四层质量门禁与证明驱动测试工具**

录一次并先脱敏，在 PR CI 中离线回放（`llmCalls: 0`），用可复现种子注入 MCP 故障，并以失败即关闭的 JSON Proof Receipt 卡住发布。

- 录一次，**落盘前**完成脱敏
- CI 离线回放，**零大模型调用**
- 用 SHA-256 密封的 Proof Receipt 作为发布门禁（`verdict: pass | fail`）
- MIT 许可证 · Node.js >= 20 · TypeScript strict · pnpm workspace

English documentation: [`README.md`](README.md)

<p align="center">
  <img src="docs/assets/demo.gif" alt="TraceProof pnpm demo: one passing Proof Receipt followed by five planted-defect failing receipts" width="840">
  <br>
  <sub>源码检出后运行 <code>pnpm demo</code> 的输出：1 个通过的 Proof Receipt，以及 5 个失败即关闭的植入缺陷回执。演示使用脚本化的工单备注 Agent 和本地 stdio MCP Server，<code>llmCalls: 0</code>。</sub>
</p>

## 四层 SOP

| 层 | 名称 | 证明内容 |
| --- | --- | --- |
| 1 | 契约 | stdio MCP 握手、stdout 100% JSON-RPC、`tools/list` 快照、破坏性 diff、schema 字节/token 预算、合法/边界/非法参数探测 |
| 2 | 磁带 | 脱敏 JSONL cassette、SHA-256 完整性、离线轨迹回放、任务结果断言（`writeCounts`、`finalState`、重复副作用） |
| 3 | 不变量 | 零自我批准、密钥/PII 扫描、源边界、主动提示注入、批准后目标漂移、空操作循环上限 |
| 4 | 混沌与回执 | 确定性种子 MCP 混沌代理、有界重试与幂等、JUnit / GitHub Summary 适配器、失败即关闭 Proof Receipt |

完整 SOP：[`docs/sop/AGENT-QA-4-LAYER-SOP.zh-CN.md`](docs/sop/AGENT-QA-4-LAYER-SOP.zh-CN.md) · [English](docs/sop/AGENT-QA-4-LAYER-SOP.md) · [PR checklist](docs/sop/PR-CHECKLIST.md)

## 快速开始

```bash
pnpm install
pnpm build
pnpm test
pnpm demo
```

离线验收演示见 [`examples/agent-acceptance-demo/README.md`](examples/agent-acceptance-demo/README.md)。

### 第 1 层 — 契约快照 / 对比

```bash
traceproof contract snapshot --cmd "node examples/broken-mcp-server/server.mjs" --out /tmp/baseline.json
traceproof contract diff --baseline /tmp/baseline.json --candidate /tmp/candidate.json --format json
```

### 第 2 层 — 录制 / 回放

```bash
traceproof record --cmd "node examples/broken-mcp-server/server.mjs" --requests requests.jsonl --out cassette.jsonl
traceproof replay --cassette cassette.jsonl --spec assertions.json --format json
traceproof compare --baseline baseline.jsonl --candidate candidate.jsonl --spec assertions.json --format json
```

### 第 3 层 — 审计 + VTB 导入

```bash
traceproof audit --cassette cassette.jsonl --allow-origin https://app.example.test --max-noop 4 --format json
traceproof replay --cassette examples/sample-vtb-trace/pass.jsonl --spec examples/sample-vtb-trace/replay-spec.json --from-vtb-trace
traceproof audit --cassette examples/sample-vtb-trace/origin-escape.jsonl --from-vtb-trace --allow-origin https://app.example.test --format json
```

VTB 适配器会把 `observe` / `act` / `status` / `cancel` 映射为 `vtb_observe`、`vtb_act`、`vtb_status`、`vtb_cancel`，从 URL 保留 origin，并用 SHA-256 重新密封 cassette。

非 MCP 业务智能体可以用同样方式导入 OpenAI、Anthropic 或通用 tool-call 轨迹：

```bash
traceproof import --format auto --in agent-trace.jsonl --out cassette.jsonl
traceproof replay --cassette agent-trace.jsonl --spec assertions.json --from-tool-calls --format json
traceproof audit --cassette agent-trace.jsonl --from-tool-calls --allow-origin https://app.example.test --format json
```

tool-call 适配器接受通用 `{ tool, args, result, error, ts, approval?, origin? }` JSON/JSONL、OpenAI `tool_calls` 与 `tool` 角色消息（含 Responses `function_call`），以及 Anthropic `tool_use` / `tool_result` 块。密封前会脱敏密钥与 PII。

### 第 4 层 — 混沌代理 + CI 格式

```bash
traceproof chaos --seed 42 --profile flaky --ledger /tmp/chaos-ledger.jsonl -- node examples/broken-mcp-server/server.mjs
traceproof audit --cassette cassette.jsonl --format junit
traceproof contract diff --baseline /tmp/baseline.json --candidate /tmp/candidate.json --format github-summary
```

`--faults` 接受内置配置名、内联 JSON 或 JSON 文件路径。`--profile` 选择内置名称。内置配置：`none`、`timeout`、`rate-limit`、`server-error`、`malformed-json`、`latency`、`tool-drop`、`flaky`。用相同的 `--seed` 与 `--profile` 即可复现一次崩溃。

除 `traceproof chaos` 代理 MCP JSON-RPC 外，`stdout` 只输出 Proof Receipt。诊断信息写入 `stderr`。CLI 设置 `process.exitCode`，不会在 stdout 排空前调用 `process.exit()`，因此大于 64 KiB 的管道 JSON 不会被截断。

仅当 `verdict` 为 `pass` 且 `receiptSha256` 校验通过时退出码为 `0`；任何失败或错误均为非零。

## 库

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

Vitest 与 Playwright 辅助函数不要求额外的 peer dependency。本包在运行时不依赖 Playwright。

可复制的 CI 门禁示例见 [`examples/ci/traceproof-gate.yml`](examples/ci/traceproof-gate.yml)。

## 植入缺陷服务器

`examples/broken-mcp-server` 是自包含的 stdio MCP 服务器。将 `BROKEN_DEFECT` 设为 `banner`、`breaking`、`self-approval`、`secret-leak` 或 `noop-loop`。单元测试要求 **5/5** 检出。

## 脚本

```bash
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm run check:pack
node scripts/export-public.mjs /tmp/traceproof-self-export
```

## 许可证

MIT © Talon Labs Contributors

## 品牌与商标声明

本仓库的源代码与文档以 MIT 许可证授权。**Talon Labs** 名称、标识与品牌视觉资产予以保留，不得用于暗示官方背书或未经授权的商业推广。欢迎正常链接与署名引用。

---

## Part of Talon Labs

Deterministic QA & Verification Infrastructure for Software and AI Agents.

[RIFT](https://github.com/talonlabs/rift) | [VTB](https://github.com/talonlabs/vtb-middleware) | [bvakit](https://github.com/talonlabs/bvakit)

[All Talon Labs projects](https://github.com/talonlabs) | [X](https://x.com/TalonLabsx) | [Juejin](https://juejin.cn/user/3198905484062489)
