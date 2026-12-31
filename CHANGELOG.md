# Changelog

All notable changes to `@talonlabs/traceproof` are documented in this file.

## 0.3.0 — 2026-12-31

### Added

- `traceproof compare` and `compareCassettes()` seal a deterministic Proof Receipt that diffs a candidate cassette against a baseline: SHA-256 integrity, tool sequence and step-count drift, mutating write-count and duplicate side-effect regressions, final-state drift, and new Layer 3 invariant violations. Supports `--spec`, `--allow-origin`, `--max-noop`, and `json` / `text` / `junit` / `github-summary`.
- Generic tool-call adapter for non-MCP agents: `convertToolCallTrace` plus `traceproof import` and `--from-tool-calls` on replay/audit. Accepts generic JSON/JSONL, OpenAI `tool_calls`, and Anthropic `tool_use` traces, redacts secrets and PII before SHA-256 sealing, and keeps `--from-vtb-trace` unchanged.

### Fixed

- Redact credentials inside JSON-encoded OpenAI `arguments` / `content` strings, redact PII in object keys, and propagate generic top-level `target` so approval target-drift fails closed.
- Redact sensitive key-value assignments in malformed or truncated tool-call argument strings when `JSON.parse` fails, including JSON-like quoted keys and plain `key=value` / `key: value` forms.
- Keep cassette SHA-256 seals intact by redacting structured values before serialization, make `[REDACTED:...]` placeholders idempotent, scan parsed cassette strings during audit, and bound assignment scanning to linear time.

### Changed

- Unified Talon Labs flagship README layout with the terminal demo GIF (`docs/assets/demo.gif`) above the fold.

## 0.2.1 — 2026-12-30

Patch release after `0.2.0` on npm.

### Fixed

- Redact receipt findings and other details **before** computing `receiptSha256`, so JSON receipts from `traceproof audit` and `traceproof replay` still verify after secret-like strings are replaced.
- Strip XML 1.0 illegal characters from JUnit output, including C0 controls other than tab/LF/CR plus `U+FFFE` and `U+FFFF`.
- Classify `outcome-stale-state` mutating tools by exact verb tokens after splitting on `_`, `-`, `.`, and camelCase. Read-only names such as `get_settings`, `list_presets`, `read_asset`, and `getUserSettings` stay non-mutating; compound writes such as `get_or_create_ticket` still count as mutating.
- Publish `bin.traceproof` as `dist/cli.js` without the `./` prefix that npm 11 flags on install.
- Align MCP `clientInfo.version` with the package version on contract snapshot, probe, and chaos idempotency handshakes.

### Added

- Copyable offline CI gate at `examples/ci/traceproof-gate.yml` (`llmCalls: 0`, JSON receipts, JUnit XML, GitHub Step Summary, artifact upload).
- Public GitHub Actions workflow at `.github/workflows/ci.yml` for lint, build, typecheck, test, and pack checks.

### Changed

- `tests/unit/export-public.test.ts` still covers a real-root export when the tree is not a git work tree.

## 0.2.0 — 2026-12-30

Initial npm release of the 4-layer QA SOP, cassette record/replay, chaos proxy, and Vitest/Playwright adapters.
