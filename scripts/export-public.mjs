#!/usr/bin/env node
/**
 * Fail-closed public exporter for TraceProof.
 * Exports only git-tracked files, preserves executable bits, and rolls back on failure.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  let dest;
  let root = defaultRoot;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--root") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("Usage: node scripts/export-public.mjs <destination-dir> [--root <repo>]");
      }
      root = resolve(value);
      i += 1;
      continue;
    }
    if (!dest) {
      dest = token;
    }
  }
  if (!dest) {
    throw new Error("Usage: node scripts/export-public.mjs <destination-dir> [--root <repo>]");
  }
  return { dest: resolve(dest), root };
}

const CONTENT_RULES = [
  { id: "owner-id", re: new RegExp(["ZCHILL", "AXY"].join(""), "i") },
  { id: "unix-home", re: /\/home\/[A-Za-z0-9._-]+/ },
  { id: "macos-home", re: /\/Users\/[A-Za-z0-9._-]+/ },
  { id: "windows-home", re: /C:\\Users\\/i },
  { id: "github-pat", re: /ghp_[A-Za-z0-9]{20,}/ },
  { id: "github-fine-pat", re: /github_pat_[A-Za-z0-9_]{20,}/ },
  { id: "slack-token", re: /xox[baprs]-/ },
  { id: "openai-key", re: new RegExp(`${"sk"}-[A-Za-z0-9_\\-]{20,}`) },
  { id: "aws-key", re: /AKIA[0-9A-Z]{16}/ },
  { id: "bearer", re: /Bearer\s+[A-Za-z0-9._\-+=/]{16,}/i },
  { id: "private-key", re: /BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY/ },
];

function globalPattern(re) {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  return new RegExp(re.source, flags);
}

function redact(text) {
  let out = text;
  for (const rule of CONTENT_RULES) {
    out = out.replace(globalPattern(rule.re), `[REDACTED:${rule.id}]`);
  }
  return out;
}

function listTrackedFiles(root) {
  const result = spawnSync("git", ["-C", root, "ls-files", "-z"], { encoding: "buffer" });
  if (result.status !== 0) {
    throw new Error(`git ls-files failed: ${redact(String(result.stderr ?? ""))}`);
  }
  return result.stdout
    .toString("utf8")
    .split("\0")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function isInsideRoot(rootReal, candidate) {
  const resolved = realpathSync(candidate);
  return resolved === rootReal || resolved.startsWith(`${rootReal}${sep}`);
}

function parentHasSymlink(root, rel) {
  const parts = rel.split(/[\\/]/).filter((part) => part.length > 0);
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    if (!existsSync(current)) {
      return false;
    }
    if (lstatSync(current).isSymbolicLink()) {
      return true;
    }
  }
  return false;
}

function scanTrackedFiles(root, files) {
  const hits = [];
  const rootReal = realpathSync(root);
  const tracked = new Set(files);
  for (const rel of files) {
    if (rel.includes("\0") || isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
      hits.push(`unsafe tracked path ${redact(rel)}`);
      continue;
    }
    if (rel.split(/[\\/]/).includes("private")) {
      hits.push(`private path ${redact(rel)}`);
      continue;
    }
    const full = join(root, rel);
    if (!existsSync(full)) {
      hits.push(`missing tracked file ${redact(rel)}`);
      continue;
    }
    if (parentHasSymlink(root, rel)) {
      hits.push(`symlinked parent directory ${redact(rel)}`);
      continue;
    }
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) {
      try {
        realpathSync(full);
      } catch {
        hits.push(`broken symlink ${redact(rel)}`);
        continue;
      }
      if (!isInsideRoot(rootReal, full)) {
        hits.push(`symlink escapes repository ${redact(rel)}`);
        continue;
      }
      const targetRel = relative(rootReal, realpathSync(full));
      if (targetRel.startsWith("..") || isAbsolute(targetRel)) {
        hits.push(`symlink escapes repository ${redact(rel)}`);
        continue;
      }
      const normalizedTarget = targetRel.split(sep).join("/");
      if (!tracked.has(normalizedTarget) && !tracked.has(targetRel)) {
        hits.push(`symlink points to untracked file ${redact(rel)}`);
        continue;
      }
    }
    for (const rule of CONTENT_RULES) {
      if (rule.re.test(rel)) {
        hits.push(`filename ${redact(rel)} matches ${rule.id}`);
      }
    }
    let text;
    try {
      text = readFileSync(full, "utf8");
    } catch (error) {
      hits.push(
        `unreadable file ${redact(rel)}: ${redact(error instanceof Error ? error.message : String(error))}`,
      );
      continue;
    }
    for (const rule of CONTENT_RULES) {
      if (rule.re.test(text)) {
        hits.push(`content ${redact(rel)} matches ${rule.id}`);
      }
    }
  }
  return hits;
}

function safeSwap(staging, dest, backup) {
  const destExisted = existsSync(dest);
  if (destExisted) {
    if (existsSync(backup)) {
      rmSync(backup, { recursive: true, force: true });
    }
    renameSync(dest, backup);
  }
  try {
    renameSync(staging, dest);
  } catch (error) {
    if (destExisted && existsSync(backup) && !existsSync(dest)) {
      renameSync(backup, dest);
    }
    throw error;
  }
  if (destExisted && existsSync(backup)) {
    rmSync(backup, { recursive: true, force: true });
  }
}

function main() {
  const { dest, root } = parseArgs(process.argv.slice(2));
  const staging = `${dest}.staging-${process.pid}`;
  const backup = `${dest}.rollback-${process.pid}`;
  try {
    const files = listTrackedFiles(root);
    const hits = scanTrackedFiles(root, files);
    if (hits.length > 0) {
      throw new Error(`fail-closed export blocked:\n${hits.join("\n")}`);
    }
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    for (const rel of files) {
      const source = join(root, rel);
      const target = join(staging, rel);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
      chmodSync(target, statSync(source).mode);
    }
    safeSwap(staging, dest, backup);
    console.log(`export-public ok -> ${dest} (${files.length} tracked files)`);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (existsSync(backup) && !existsSync(dest)) {
      renameSync(backup, dest);
    }
    console.error(redact(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}

main();
