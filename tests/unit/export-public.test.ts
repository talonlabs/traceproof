import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dummyGithubPat, repoRoot, withTempDir } from "./helpers.js";

const exporter = join(repoRoot, "scripts", "export-public.mjs");

function initRepo(root: string): void {
  spawnSync("git", ["init"], { cwd: root, encoding: "utf8" });
  spawnSync("git", ["config", "user.email", "export-test@example.com"], { cwd: root });
  spawnSync("git", ["config", "user.name", "Export Test"], { cwd: root });
}

function commitAll(root: string): void {
  spawnSync("git", ["add", "-A"], { cwd: root });
  const commit = spawnSync("git", ["commit", "-m", "fixture"], { cwd: root, encoding: "utf8" });
  expect(commit.status).toBe(0);
}

describe("export-public", () => {
  it("copies tracked files and skips untracked files", () => {
    withTempDir("traceproof-export-src-", (root) => {
      initRepo(root);
      writeFileSync(join(root, "README.md"), "public fixture\n");
      commitAll(root);
      writeFileSync(join(root, "secret-untracked.txt"), "should not export\n");
      withTempDir("traceproof-export-dest-", (dest) => {
        const result = spawnSync(process.execPath, [exporter, dest, "--root", root], {
          encoding: "utf8",
        });
        expect(result.status).toBe(0);
        expect(readFileSync(join(dest, "README.md"), "utf8")).toBe("public fixture\n");
        expect(() => readFileSync(join(dest, "secret-untracked.txt"), "utf8")).toThrow();
      });
    });
  });

  it("fails closed on the private owner id and keeps the previous destination", () => {
    const owner = ["ZCHILL", "AXY"].join("");
    withTempDir("traceproof-export-src-", (root) => {
      initRepo(root);
      writeFileSync(join(root, "README.md"), `owner ${owner} private\n`);
      commitAll(root);
      withTempDir("traceproof-export-dest-", (parent) => {
        const dest = join(parent, "out");
        mkdirSync(dest, { recursive: true });
        writeFileSync(join(dest, "keep.txt"), "original\n");
        const result = spawnSync(process.execPath, [exporter, dest, "--root", root], {
          encoding: "utf8",
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/fail-closed/);
        expect(result.stderr).not.toMatch(new RegExp(owner, "i"));
        expect(readFileSync(join(dest, "keep.txt"), "utf8")).toBe("original\n");
      });
    });
  });

  it("rejects a secret in a filename and redacts it from stderr", () => {
    withTempDir("traceproof-export-src-", (root) => {
      initRepo(root);
      const leaked = dummyGithubPat();
      writeFileSync(join(root, `${leaked}.txt`), "ok\n");
      commitAll(root);
      withTempDir("traceproof-export-dest-", (dest) => {
        const result = spawnSync(process.execPath, [exporter, dest, "--root", root], {
          encoding: "utf8",
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/fail-closed/);
        expect(result.stderr).toMatch(/REDACTED/);
        expect(result.stderr.includes(leaked)).toBe(false);
      });
    });
  });

  it("succeeds on the real repository root", () => {
    withTempDir("traceproof-self-export-", (dest) => {
      const result = spawnSync(process.execPath, [exporter, dest], { encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/export-public ok/);
    });
  });
});
