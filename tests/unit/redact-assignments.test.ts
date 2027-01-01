import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseCassetteJsonl,
  sealCassette,
  serializeCassette,
  verifyCassetteIntegrity,
} from "../../packages/traceproof/src/cassette/format.js";
import {
  containsSecret,
  isSensitiveKey,
  redactSecrets,
  scanSecrets,
} from "../../packages/traceproof/src/cassette/redact.js";
import { auditCassette } from "../../packages/traceproof/src/invariants/index.js";
import { dummyOpenAiKey, runCli, withTempDir } from "./helpers.js";

function credential(label: string): string {
  return ["plain", label, "credential", "value"].join("-");
}

describe("sensitive key-assignment redaction", () => {
  it("treats pwd and session_id as sensitive keys", () => {
    expect(isSensitiveKey("pwd")).toBe(true);
    expect(isSensitiveKey("session_id")).toBe(true);
    expect(isSensitiveKey("session-id")).toBe(true);
    expect(isSensitiveKey("passwordPolicy")).toBe(false);
    expect(isSensitiveKey("tokenCount")).toBe(false);
    expect(isSensitiveKey("db_password")).toBe(true);
    expect(isSensitiveKey("tool_password")).toBe(true);
    expect(isSensitiveKey("x-password")).toBe(true);
    expect(isSensitiveKey("secret_key")).toBe(true);
    expect(isSensitiveKey("dbPassword")).toBe(true);
    expect(isSensitiveKey("apiSecret")).toBe(true);
    expect(isSensitiveKey("userToken")).toBe(true);
    expect(isSensitiveKey("awsAccessKey")).toBe(true);
    expect(isSensitiveKey("sshPrivateKey")).toBe(true);
    expect(isSensitiveKey("keyboard")).toBe(false);
    expect(isSensitiveKey("monkey")).toBe(false);
  });

  it("redacts secret_key and camelCase credential assignments", () => {
    for (const sample of [
      "secret_key=topsecret",
      "dbPassword=camelpw123",
      '{"dbPassword":"camelpw123"}',
    ]) {
      const { text } = redactSecrets(sample);
      expect(text.includes("topsecret")).toBe(false);
      expect(text.includes("camelpw123")).toBe(false);
      expect(text).toMatch(/REDACTED/);
    }
    expect(redactSecrets("keyboard=qwerty").text).toBe("keyboard=qwerty");
    expect(redactSecrets("monkey=banana").text).toBe("monkey=banana");
  });

  it("redacts long non-email strings in linear time", () => {
    const samples = [
      "x".repeat(70_000),
      `${"a.".repeat(10_000)}xyz`,
      `${"b-".repeat(10_000)}end`,
      `${"c_".repeat(10_000)}end`,
      `${"d+".repeat(10_000)}end`,
    ];
    for (const sample of samples) {
      const started = Date.now();
      const { text } = redactSecrets(sample);
      expect(Date.now() - started).toBeLessThan(50);
      expect(text).toBe(sample);
    }
  });

  it("redacts JSON-like, single-quoted, truncated, and plain assignments", () => {
    const password = credential("password");
    const token = credential("token");
    const apiKey = dummyOpenAiKey();
    const cookie = "session=abc123xyz";
    const clientSecret = credential("client-secret");
    const authorization = credential("authorization");
    const sessionId = credential("session");
    const samples = [
      `{"password":"${password}","user":"alice"}`,
      `{"password":"${password}","user":"alice"`,
      `{'token':'${token}','user':'alice'`,
      `password=${password}&user=alice`,
      `client_secret: ${clientSecret}`,
      `authorization: ${authorization}`,
      `cookie=${cookie}`,
      `{"api_key": "${apiKey}", "cookie": "${cookie}`,
      `pwd=${password}`,
      `session_id=${sessionId}`,
    ];
    const secrets = [password, token, apiKey, cookie, clientSecret, authorization, sessionId];
    for (const sample of samples) {
      const present = secrets.filter((secret) => sample.includes(secret));
      expect(present.length).toBeGreaterThan(0);
      const { text, hits } = redactSecrets(sample);
      for (const secret of present) {
        expect(text.includes(secret)).toBe(false);
      }
      expect(hits.length).toBeGreaterThan(0);
      expect(containsSecret(sample)).toBe(true);
      expect(scanSecrets(sample).length).toBeGreaterThan(0);
    }
  });

  it("redacts escaped JSON assignments found in serialized frames", () => {
    const password = credential("escaped");
    const serialized = JSON.stringify({ arguments: `{"password":"${password}","user":"alice"` });
    const { text } = redactSecrets(serialized);
    expect(serialized.includes(password)).toBe(true);
    expect(text.includes(password)).toBe(false);
    expect(text).toContain("alice");
    expect(scanSecrets(serialized).some((hit) => hit.category === "credential-assignment")).toBe(
      true,
    );
  });

  it("leaves benign keys and already redacted placeholders unchanged", () => {
    const benign = '{"user":"alice","ticketId":"T-1","passwordPolicy":"strict","tokenCount":3}';
    expect(redactSecrets(benign).text).toBe(benign);
    const placeholder = '{"password":"[REDACTED]","user":"alice"}';
    expect(redactSecrets(placeholder).text).toBe(placeholder);
    expect(scanSecrets(placeholder)).toEqual([]);
    const diagnostic = "Tool login narrowed type at login.password: string -> integer";
    expect(redactSecrets(diagnostic).text).toBe(diagnostic);
    expect(scanSecrets(diagnostic)).toEqual([]);
  });

  it("is deterministic and stays linear on adversarial quote-heavy input", () => {
    const password = credential("repeat");
    const input = `{"password":"${password}","user":"alice"`;
    expect(redactSecrets(input)).toEqual(redactSecrets(input));
    const adversarial = `${'"'.repeat(20_000)}${"password:".repeat(2_000)}${"a".repeat(20_000)}`;
    const started = Date.now();
    const redacted = redactSecrets(adversarial);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(redacted.text.length).toBeGreaterThan(0);
  });

  it("is idempotent for redacted assignment placeholders", () => {
    const once = redactSecrets("password=SuperSecret999!").text;
    const twice = redactSecrets(once).text;
    expect(once).toBe("password=[REDACTED:credential-assignment]");
    expect(twice).toBe(once);
    expect(redactSecrets("password=[REDACTED:credential-assignment]").text).toBe(
      "password=[REDACTED:credential-assignment]",
    );
  });

  it("stays linear on repeated escaped quotes", () => {
    const input = '\\"'.repeat(25_000);
    const started = Date.now();
    const redacted = redactSecrets(input);
    expect(Date.now() - started).toBeLessThan(100);
    expect(redacted.text.length).toBe(input.length);
  });

  it("redacts arrow-containing credential values and keeps type-diff diagnostics", () => {
    const leaked = "password=ArrowSecret999->Next";
    const { text } = redactSecrets(leaked);
    expect(text.includes("ArrowSecret999")).toBe(false);
    expect(scanSecrets(leaked).length).toBeGreaterThan(0);
    const diagnostic = "Tool login narrowed type at login.password: string -> integer";
    expect(redactSecrets(diagnostic).text).toBe(diagnostic);
  });

  it("audits unredacted credentials after real newlines and tabs", () => {
    for (const text of ["details\npassword=NewlineSecret999", "details\tpassword=TabSecret999"]) {
      const frames = sealCassette(
        [
          {
            kind: "header",
            version: 1,
            source: "traceproof",
            recordedAt: "2026-12-29T00:00:00.000Z",
          },
          {
            kind: "request",
            seq: 1,
            ts: "2026-12-29T00:00:00.000Z",
            method: "tools/call",
            tool: "echo",
            args: { text },
          },
        ],
        { redact: false },
      );
      const receipt = auditCassette(frames);
      expect(receipt.verdict).toBe("fail");
      expect(receipt.findings.some((finding) => finding.id === "secret-leak")).toBe(true);
    }
  });

  it("imports truncated tool-call arguments without breaking JSONL seals", () => {
    const truncated = [
      '{"api_key":"raw_secret_123',
      '{"cookie":"session=abc123; HttpOnly',
      '{"password":"SuperSecret999!',
    ];
    withTempDir("traceproof-import-truncated-", (dir) => {
      for (const [index, args] of truncated.entries()) {
        const input = join(dir, `trace-${index}.json`);
        const output = join(dir, `trace-${index}.cassette.jsonl`);
        writeFileSync(
          input,
          JSON.stringify({
            messages: [
              {
                role: "assistant",
                tool_calls: [
                  {
                    id: `call_${index}`,
                    type: "function",
                    function: { name: "login_user", arguments: args },
                  },
                ],
              },
              { role: "tool", tool_call_id: `call_${index}`, content: '{"ok":true}' },
            ],
          }),
        );
        const imported = runCli(["import", "--format", "openai", "--in", input, "--out", output]);
        expect(imported.status).toBe(0);
        const cassette = parseCassetteJsonl(readFileSync(output, "utf8"));
        expect(verifyCassetteIntegrity(cassette).ok).toBe(true);
        const serialized = serializeCassette(cassette);
        expect(serialized.includes("raw_secret_123")).toBe(false);
        expect(serialized.includes("session=abc123")).toBe(false);
        expect(serialized.includes("SuperSecret999!")).toBe(false);
        expect(serialized.includes("[REDACTED:credential-assignment]]")).toBe(false);

        const audit = runCli(["audit", "--cassette", output, "--format", "json"]);
        expect(audit.status).toBe(0);
        expect(JSON.parse(audit.stdout).verdict).toBe("pass");
      }
    });
  });
});
