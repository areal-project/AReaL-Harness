#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const DEFAULT_MAX_MUTANTS = 12;
const DEFAULT_TIMEOUT_MS = 5000;
const root = process.cwd();

function usage() {
  console.error(
    "usage: node scripts/mutation-gate.mjs (--base <git-ref> | --files <path...>) [--test-cmd <cmd>] [--max-mutants N] [--timeout-ms MS]",
  );
}

function parseArgs(argv) {
  const options = {
    files: [],
    base: undefined,
    testCmd: undefined,
    maxMutants: DEFAULT_MAX_MUTANTS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--base") options.base = argv[++index];
    else if (arg === "--files") {
      while (index + 1 < argv.length && !argv[index + 1].startsWith("--"))
        options.files.push(argv[++index]);
    } else if (arg === "--test-cmd") options.testCmd = argv[++index];
    else if (arg === "--max-mutants") options.maxMutants = Number(argv[++index]);
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++index]);
    else throw new Error(`unknown option ${arg}`);
  }
  if (!options.base && !options.files.length)
    throw new Error("one of --base or --files is required");
  if (options.base && options.files.length)
    throw new Error("--base and --files are mutually exclusive");
  if (!Number.isInteger(options.maxMutants) || options.maxMutants <= 0)
    throw new Error("--max-mutants must be a positive integer");
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs <= 0)
    throw new Error("--timeout-ms must be a positive integer");
  return options;
}

function git(args, cwd = root) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function changedLines(file, base) {
  if (!base) return undefined;
  let diff;
  try {
    diff = git(["diff", "--unified=0", base, "--", file]);
  } catch (cause) {
    throw new Error(`cannot read git diff against ${base}: ${cause.message}`);
  }
  const lines = new Set();
  for (const match of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1]);
    const count = Number(match[2] ?? 1);
    for (let line = start; line < start + count; line++) lines.add(line);
  }
  return lines;
}

function lineNumber(source, offset) {
  return source.slice(0, offset).split("\n").length;
}

function lineIsSelected(source, offset, lines) {
  return !lines || lines.has(lineNumber(source, offset));
}

function findMatching(source, open, opening = "{", closing = "}") {
  let depth = 0;
  let quote = null;
  let comment = null;
  for (let index = open; index < source.length; index++) {
    const char = source[index];
    const next = source[index + 1];
    if (comment === "line") {
      if (char === "\n") comment = null;
      continue;
    }
    if (comment === "block") {
      if (char === "*" && next === "/") {
        comment = null;
        index++;
      }
      continue;
    }
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote) quote = null;
      continue;
    }
    if ((char === "'" || char === '"' || char === "`") && !quote) {
      quote = char;
      continue;
    }
    if (char === "/" && next === "/") {
      comment = "line";
      index++;
      continue;
    }
    if (char === "/" && next === "*") {
      comment = "block";
      index++;
      continue;
    }
    if (char === opening) depth++;
    else if (char === closing && --depth === 0) return index;
  }
  return -1;
}

function addCandidate(candidates, source, file, lines, start, end, replacement, operator) {
  if (start < 0 || end <= start || !lineIsSelected(source, start, lines)) return;
  const original = source.slice(start, end);
  if (original === replacement) return;
  candidates.push({
    file,
    start,
    end,
    replacement,
    operator,
    line: lineNumber(source, start),
    snippet: `${original} -> ${replacement}`,
  });
}

function scanMutants(file, source, lines) {
  const candidates = [];
  const operators = [
    [/===/g, "!==", "predicate === to !=="],
    [/!==/g, "===", "predicate !== to ==="],
    [/&&/g, "||", "guard && to ||"],
    [/\|\|/g, "&&", "guard || to &&"],
    [/<(?![=])/g, "<=", "boundary < to <="],
    [/(?<![<])<=/g, "<", "boundary <= to <"],
  ];
  for (const [pattern, replacement, operator] of operators) {
    for (const match of source.matchAll(pattern))
      addCandidate(
        candidates,
        source,
        file,
        lines,
        match.index,
        match.index + match[0].length,
        replacement,
        operator,
      );
  }
  for (const match of source.matchAll(/\+\s*1/g))
    addCandidate(
      candidates,
      source,
      file,
      lines,
      match.index,
      match.index + match[0].length,
      "+ 0",
      "boundary +1 to +0",
    );
  for (const match of source.matchAll(/\+\s*0/g))
    addCandidate(
      candidates,
      source,
      file,
      lines,
      match.index,
      match.index + match[0].length,
      "+ 1",
      "boundary +0 to +1",
    );
  for (const match of source.matchAll(/\breturn\s+(true|false)\b/g)) {
    addCandidate(
      candidates,
      source,
      file,
      lines,
      match.index + match[0].lastIndexOf(match[1]),
      match.index + match[0].length,
      match[1] === "true" ? "false" : "true",
      "boolean return flip",
    );
  }

  for (const match of source.matchAll(/\bcatch\s*\([^)]*\)\s*\{/g)) {
    const open = source.indexOf("{", match.index);
    const close = findMatching(source, open);
    if (close < 0) continue;
    const body = source.slice(open + 1, close);
    const returned = /\breturn\s+([^;]+);/.exec(body);
    if (returned) {
      const start = open + 1 + returned.index + returned[0].indexOf(returned[1]);
      addCandidate(
        candidates,
        source,
        file,
        lines,
        start,
        start + returned[1].length,
        "undefined",
        "catch error branch to silent undefined",
      );
    }
    const thrown = /\bthrow\s+([^;]+);/.exec(body);
    if (thrown) {
      const start = open + 1 + thrown.index;
      addCandidate(
        candidates,
        source,
        file,
        lines,
        start,
        start + thrown[0].length,
        "return undefined;",
        "catch throw to silent return",
      );
    }
  }
  for (const match of source.matchAll(/\.catch\s*\(\s*\([^)]*\)\s*=>\s*\{/g)) {
    const open = source.indexOf("{", match.index);
    const close = findMatching(source, open);
    if (close < 0) continue;
    const body = source.slice(open + 1, close);
    const returned = /\breturn\s+([^;]+);/.exec(body);
    if (returned) {
      const start = open + 1 + returned.index + returned[0].indexOf(returned[1]);
      addCandidate(
        candidates,
        source,
        file,
        lines,
        start,
        start + returned[1].length,
        "undefined",
        "promise catch to silent undefined",
      );
    }
  }
  return candidates;
}

const SKIP_COPY_ENTRIES = new Set([".git", ".venv", ".ruff_cache", "target"]);

function copyIsolated(source, target) {
  // Prefer copy-on-write clones, then fall back to ordinary copies. Both are
  // isolated inodes. Hard links are intentionally avoided because a test that
  // writes an unrelated file could otherwise dirty the live checkout.
  for (const args of [
    ["-ac", source, target],
    ["-a", "--reflink=auto", source, target],
    ["-a", source, target],
  ]) {
    try {
      execFileSync("cp", args, { stdio: "ignore" });
      return;
    } catch {
      rmSync(target, { recursive: true, force: true });
    }
  }
  throw new Error(`failed to copy ${source} into isolated mutation sandbox`);
}

function selfContainedPackageRoot(file) {
  let current = dirname(resolve(root, file));
  while (current !== root && current.startsWith(`${root}/`)) {
    const manifestPath = join(current, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        const hasDeps = [
          "dependencies",
          "devDependencies",
          "peerDependencies",
          "optionalDependencies",
        ].some((field) => manifest[field] && Object.keys(manifest[field]).length > 0);
        return hasDeps ? null : relative(root, current);
      } catch {
        return null;
      }
    }
    current = dirname(current);
  }
  return null;
}

function copyRepository(destination, extraFiles) {
  const packageRoots = extraFiles.map((file) => selfContainedPackageRoot(file));
  if (packageRoots.length > 0 && packageRoots.every(Boolean)) {
    for (const pkgRel of new Set(packageRoots)) {
      const target = join(destination, pkgRel);
      mkdirSync(dirname(target), { recursive: true });
      copyIsolated(join(root, pkgRel), target);
    }
    for (const entry of readdirSync(root)) {
      if (SKIP_COPY_ENTRIES.has(entry)) continue;
      const source = join(root, entry);
      if (statSync(source).isFile()) copyIsolated(source, join(destination, entry));
    }
    return;
  }
  for (const entry of readdirSync(root)) {
    if (SKIP_COPY_ENTRIES.has(entry)) continue;
    copyIsolated(join(root, entry), join(destination, entry));
  }
}

function runCommand(cwd, command, timeoutMs) {
  const result = spawnSync("/bin/sh", ["-c", command], {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    passed: result.status === 0 && !result.error,
    timedOut: result.error?.code === "ETIMEDOUT",
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-3000),
  };
}

function applyMutation(shadow, mutation) {
  const path = join(shadow, mutation.file);
  const source = readFileSync(path, "utf8");
  // The shadow starts with hard links for speed. Unlink before writing so a
  // killed/interrupted run can never modify the live checkout inode.
  rmSync(path);
  writeFileSync(
    path,
    source.slice(0, mutation.start) + mutation.replacement + source.slice(mutation.end),
  );
  return source;
}

function defaultTestCommand(files) {
  return files.length > 0 && files.every((file) => file.startsWith("clients/client-ts/"))
    ? "npm --prefix clients/client-ts test"
    : "npm test";
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const files = options.files.length
    ? options.files.map((file) => relative(root, resolve(root, file)))
    : git(["diff", "--name-only", options.base, "--"]).split("\n").filter(Boolean);
  const testCommand = options.testCmd ?? defaultTestCommand(files);
  const candidates = [];
  for (const file of files) {
    if (/\.test\.[^.]+$/.test(file)) continue;
    if (!/\.(?:[cm]?js|ts|tsx|jsx)$/.test(file)) continue;
    const path = join(root, file);
    let source;
    try {
      source = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    for (const mutation of scanMutants(file, source, changedLines(file, options.base)))
      candidates.push(mutation);
  }
  const mutants = candidates.slice(0, options.maxMutants);
  const baseDir = mkdtempSync(join(tmpdir(), "areal-mutation-baseline-"));
  let killed = 0;
  const survivors = [];
  try {
    copyRepository(baseDir, files);
    const baseline = runCommand(baseDir, testCommand, options.timeoutMs);
    if (!baseline.passed) {
      console.error(
        `mutation gate baseline failed before mutants (status=${baseline.status ?? "signal"})`,
      );
      console.error(baseline.output);
      process.exitCode = 1;
      return;
    }
    const shadow = baseDir;
    for (let index = 0; index < mutants.length; index++) {
      const mutant = mutants[index];
      const original = applyMutation(shadow, mutant);
      const result = runCommand(shadow, testCommand, options.timeoutMs);
      if (result.passed) survivors.push({ ...mutant, id: index + 1, result });
      else killed++;
      writeFileSync(join(shadow, mutant.file), original);
    }
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
  for (const mutant of survivors) {
    console.error(`SURVIVED ${mutant.file}:${mutant.line} operator=${mutant.operator}`);
    console.error(`  diff: ${mutant.snippet}`);
  }
  const summary = {
    total: mutants.length,
    killed,
    survived: survivors.length,
    killRate: mutants.length ? killed / mutants.length : 1,
    maxMutants: options.maxMutants,
    testCommand,
  };
  console.log(JSON.stringify(summary));
  if (survivors.length || !mutants.length)
    process.exitCode = survivors.length || !mutants.length ? 1 : 0;
}

try {
  main();
} catch (cause) {
  usage();
  console.error(cause instanceof Error ? cause.message : cause);
  process.exitCode = 1;
}
