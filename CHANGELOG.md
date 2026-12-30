# Changelog

All notable changes to `@talonlabs/traceproof` are documented in this file.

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
