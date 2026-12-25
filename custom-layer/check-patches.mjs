#!/usr/bin/env node
// Read-only checker for the custom patch ledger (custom-layer/PATCHES.md).
//
// For every live patch it reports:
//   - the source repository's HEAD, remote, ahead/behind against its upstream, and dirtiness;
//   - whether the tracked source blob and the captured copy still match what is installed;
//   - the installed file hashes;
//   - for the senpi anchor patches (senpi-freeze-fix, senpi-stream-hash-leak), `patch.mjs --check`
//     and `probe.mjs` on the installed senpi root AND on every runtime snapshot under
//     <agent>/runtime. Sessions run the snapshot, not the install, so a snapshot that is not
//     patched means the fix is not live.
//
// It never writes to a repository or to an installed file. `probe.mjs` copies senpi's
// dist to a temp directory and deletes it, as documented in its own README.
// Without --strict it always exits 0 when the check ran; drift is reported, not thrown.
//
// --strict adds the update gate. PATCHES.md and the checker rows are compared in both
// directions, every active extension/package entry of the agent is matched to a ledger row,
// and the run ends with one verdict:
//   exit 0  pass        every automated check is ok and nothing is left unverified
//   exit 1  fail        missing/drifted/unreadable item, ledger mismatch, unledgered entry
//   exit 3  incomplete  no failure, but something is unverified (source not pushed or not
//                       committed, manual check, --only run). Unclear or untested never passes.
// --json prints one JSON document instead of the text lines (exit 0 unless --strict).
// Neither flag shows that an extension loads or behaves correctly in a new process.
//
// Usage:
//   node custom-layer/check-patches.mjs [--only <name>] [--senpi-root <dir>] [--verbose] [--strict] [--json] [--behavior] [--behavior-evidence <dir>]

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { maintenanceFromReports } from "./plan-review-convergence/maintenance.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  classifyText as classifyPlanReviewText,
  transformText as transformPlanReviewText,
} from "./plan-review-unlock/patch.mjs";
import {
  classifyText as classifyOwnedWorkText,
  transformText as transformOwnedWorkText,
} from "./task-owned-work-reclaim-guard/patch.mjs";

import { classifyText as classifyF3PolicyText, transformText as transformF3PolicyText } from "./f3-process-policy-direct-wake/patch.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);

const AGENT =
  process.env.OMO_CHECK_AGENT_DIR ||
  "C:/Users/USER/.omo-stable-500/home/.omo/agent";
const OVERLAY =
  process.env.OMO_CHECK_OVERLAY_ROOT ||
  "C:/Users/USER/.omo-stable-500/staging/memory-rollback-5.1.81-r1/package";
const GLOBAL_OMO =
  process.env.OMO_CHECK_GLOBAL_OMO ||
  "C:/Users/USER/.bun/install/global/node_modules/omo-ai";
const SENPI =
  process.env.OMO_CHECK_SENPI_ROOT ||
  "C:/Users/USER/.bun/install/global/node_modules/@code-yeongyu/senpi";

const LANE = process.env.OMO_CHECK_LANE_ROOT || "C:/Users/USER/.omo-stable-500";
const HOME_OMO = process.env.OMO_CHECK_HOME_OMO || path.dirname(AGENT);
const PR_WATCH =
  process.env.OMO_CHECK_PR_WATCH ||
  "C:/Users/USER/orca/projects/기타 작업/.omo/scripts/pr-watch.mjs";
const LEDGER = path.join(HERE, "PATCHES.md");
const SCOPE =
  "installed bytes, patch state, source preservation, ledger and discovery; loading and behaviour in a new process are not checked";

const ORCH = REPO;
const COORD = "C:/Users/USER/orca/projects/piomo-agent-coordination-mod";
const COMPACTION = "C:/Users/USER/orca/projects/omo-compaction-model";
const EARLY = "C:/Users/USER/orca/projects/piomo-early-compaction-mod";
const BRIEFING = "C:/Users/USER/orca/projects/piomo-briefing";
const DASHBOARD = "C:/Users/USER/orca/projects/omo-herdr-dashboard";
const ORACLE = "C:/Users/USER/orca/projects/piomo-oracle-advisor-mod";
const PRIMARY = "C:/Users/USER/orca/projects/piomo-primary-agents";
const PRIMARY_V11 = "C:/Users/USER/orca/projects/piomo-primary-agents-wt/harness-review-opt-prometheus-v1-w1";
const ARSENAL = "C:/Users/USER/orca/projects/piomo-oracle-arsenal-mod";

// Both chunk names are listed: chunk-35M5MVUZ.js is senpi 2026.10.19, chunk-F4ZU4RBE.js is 2026.10.19-2.
// The lists only decide whether a --from-backups probe runs; an absent file is skipped.
const FREEZE_FILES = [
  "dist/core/extensions/builtin/moved-path-guard/command-paths.js",
  "dist/core/tools/filesystem-policy.js",
  "dist/bundle/chunks/chunk-35M5MVUZ.js",
  "dist/bundle/chunks/chunk-F4ZU4RBE.js",
  "dist/bundle/chunks/session-worker.js",
];

const LEAK_FILES = [
  "dist/bundle/chunks/chunk-35M5MVUZ.js",
  "dist/bundle/chunks/chunk-F4ZU4RBE.js",
  "dist/bundle/chunks/session-worker.js",
  "dist/core/extensions/builtin/anthropic-subscription/session-commit-boundary.js",
];
// The compaction session-header patch adds the current bundle chunk plus the
// two older chunks; only the files that exist in a root are inspected.
const OPENCODE_SESSION_FILES = [
  "dist/core/extensions/builtin/compaction/speculative-summary.js",
  "dist/bundle/chunks/chunk-35M5MVUZ.js",
  "dist/bundle/chunks/chunk-F4ZU4RBE.js",
  "dist/bundle/chunks/chunk-BLWWTQZO.js",
  "dist/bundle/chunks/session-worker.js",
];

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested by test/check-patches.test.mjs)

export function parseRevCount(text) {
  const m = String(text ?? "").trim().match(/^(\d+)\s+(\d+)$/);
  if (!m) return null;
  return { behind: Number(m[1]), ahead: Number(m[2]) };
}

export const STATES = Object.freeze(["tracked", "local-commit", "private", "external", "retired"]);

export function classifyState({ hint, upstream, ahead } = {}) {
  // A retired row records a patch whose upstream fix shipped: it keeps history and
  // claims no installed file, so a reappearing file is reported as unledgered.
  if (hint === "retired") return "retired";
  // Owner configuration and third-party copies have no repository of ours by design.
  if (hint === "private" || hint === "external") return hint;
  if (hint === "local-commit") return "local-commit";
  if (!upstream) return "local-commit";
  if (typeof ahead !== "number") return "local-commit";
  return ahead > 0 ? "local-commit" : "tracked";
}

// missing > drift > ok
export function aggregate(statuses) {
  const list = statuses.filter(Boolean);
  if (list.includes("missing")) return "missing";
  if (list.includes("drift")) return "drift";
  if (list.includes("error")) return "error";
  return "ok";
}

/** Runtime snapshot directories senpi hands off to (each holds runtime-snapshot.json). */
export function runtimeRoots(agentDir) {
  const root = path.join(agentDir, "runtime");
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names
    .map((name) => path.join(root, name))
    .filter((dir) => fs.existsSync(path.join(dir, "runtime-snapshot.json")));
}

export function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function short(hash) {
  return hash ? hash.slice(0, 7) : "-";
}

export function formatRow(row) {
  const repo = row.repo || {};
  const installed = row.installed || [];
  const okCount = installed.filter((f) => f.status === "ok").length;
  const parts = [
    `PATCH ${row.name}`,
    `state=${row.state}`,
    `source=${row.location}`,
    `sourceCheck=${row.sourceCheck}`,
    `repo=${repo.name || "-"}`,
    `remote=${repo.remote || "-"}`,
    `head=${short(repo.head)}`,
    `upstream=${repo.upstream || "-"}`,
    `ahead=${repo.ahead ?? "-"}`,
    `behind=${repo.behind ?? "-"}`,
    `dirty=${repo.dirty == null ? "-" : repo.dirty ? "yes" : "no"}`,
    `installed=${aggregate(installed.map((f) => f.status))}(${okCount}/${installed.length})`,
  ];
  if (row.extras && row.extras.length) parts.push(...row.extras);
  return parts.join(" ");
}

/** Git's object id for these bytes (same as `git hash-object --no-filters`). */
export function gitBlobId(buf) {
  return crypto.createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

/** One hash for a directory: sha256 over sorted `relative-path NUL sha256 LF` lines. */
export function treeHash(dir) {
  const files = [];
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs)) {
      const child = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      if (fs.statSync(child).isDirectory()) walk(child, childRel);
      else files.push([childRel, sha256File(child)]);
    }
  };
  walk(dir, "");
  files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const hash = crypto.createHash("sha256");
  for (const [rel, sum] of files) hash.update(`${rel}\0${sum}\n`);
  return { files: files.length, hash: hash.digest("hex") };
}

function walkRegularTree(rootDir, ignoreSet) {
  if (typeof rootDir !== "string" || !rootDir) return { state: "missing", files: new Map() };
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (error) {
    if (error && error.code === "ENOENT") return { state: "missing", files: new Map() };
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { state: "not-directory", files: new Map() };
  }
  const files = new Map();
  const visit = (abs, relDir) => {
    const names = fs.readdirSync(abs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const child = path.join(abs, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      if (ignoreSet.has(rel)) continue;
      const stat = fs.lstatSync(child);
      if (stat.isSymbolicLink()) {
        files.set(rel, { fullPath: child, kind: "symlink", hash: null });
      } else if (stat.isDirectory()) {
        visit(child, rel);
      } else if (stat.isFile()) {
        files.set(rel, { fullPath: child, kind: "file", hash: sha256File(child) });
      } else {
        files.set(rel, { fullPath: child, kind: "other", hash: null });
      }
    }
  };
  visit(rootDir, "");
  return { state: "ok", files };
}

/** Compare a managed source tree against an installed destination tree file-by-file (SHA-256). */
export function checkTreePair(spec) {
  const { src, dst, label, ignore } = spec || {};
  const treeLabel = label || path.basename(dst || src || "tree");
  const ignoreList = Array.isArray(ignore) ? ignore : ignore ? [ignore] : [];
  const ignoreSet = new Set(ignoreList.map((entry) => String(entry).replace(/\\/g, "/")));

  const srcTree = walkRegularTree(src, ignoreSet);
  if (srcTree.state !== "ok") {
    return [{
      status: srcTree.state === "missing" ? "missing" : "drift",
      label: `${treeLabel} (source ${srcTree.state}: ${src})`,
      path: src ?? null,
      actual: srcTree.state,
      expected: "source tree directory",
    }];
  }

  const dstTree = walkRegularTree(dst, ignoreSet);
  if (dstTree.state === "missing") {
    if (srcTree.files.size === 0) {
      return [{ status: "missing", label: `${treeLabel} (${dst})`, path: dst, actual: null, expected: "directory" }];
    }
    return [...srcTree.files.entries()].map(([rel, srcEntry]) => ({
      status: "missing",
      label: `${treeLabel}/${rel}`,
      path: path.join(dst, rel),
      actual: null,
      expected: srcEntry.hash,
    }));
  }
  if (dstTree.state !== "ok") {
    return [{
      status: "drift",
      label: `${treeLabel} (not a regular directory: ${dst})`,
      path: dst,
      actual: dstTree.state,
      expected: "directory",
    }];
  }

  const issues = [];
  for (const [rel, srcEntry] of srcTree.files.entries()) {
    const dstEntry = dstTree.files.get(rel);
    const itemLabel = `${treeLabel}/${rel}`;
    if (srcEntry.kind !== "file") {
      issues.push({
        status: "drift",
        label: `${itemLabel} (source not regular file)`,
        path: srcEntry.fullPath,
        actual: srcEntry.kind,
        expected: "file",
      });
    } else if (!dstEntry) {
      issues.push({
        status: "missing",
        label: itemLabel,
        path: path.join(dst, rel),
        actual: null,
        expected: srcEntry.hash,
      });
    } else if (dstEntry.kind !== "file") {
      issues.push({
        status: "drift",
        label: `${itemLabel} (not regular file)`,
        path: dstEntry.fullPath,
        actual: dstEntry.kind,
        expected: srcEntry.hash,
      });
    } else if (dstEntry.hash !== srcEntry.hash) {
      issues.push({
        status: "drift",
        label: itemLabel,
        path: dstEntry.fullPath,
        actual: dstEntry.hash,
        expected: srcEntry.hash,
      });
    }
  }
  for (const [rel, dstEntry] of dstTree.files.entries()) {
    if (!srcTree.files.has(rel)) {
      issues.push({
        status: "drift",
        label: `${treeLabel}/${rel} (extra)`,
        path: dstEntry.fullPath,
        actual: dstEntry.hash ?? dstEntry.kind,
        expected: "absent",
      });
    }
  }
  if (issues.length) return issues;
  return [{
    status: "ok",
    label: `${treeLabel} (tree)`,
    path: dst,
    actual: `${srcTree.files.size}/${srcTree.files.size} files match`,
    expected: `${srcTree.files.size} files from ${src}`,
    files: srcTree.files.size,
  }];
}

/** Rows of every Markdown table whose header starts with `| name |`: id and state cell. */
export function parseLedger(text) {
  const rows = [];
  let table = null; // null outside a table, false in another table, { state } in a ledger table
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      table = null;
      continue;
    }
    const cells = trimmed.replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
    if (table === null) {
      table = cells[0] === "name" ? { state: cells.indexOf("state") } : false;
      continue;
    }
    if (!table || /^:?-{3,}:?$/.test(cells[0])) continue;
    rows.push({ id: cells[0].replace(/`/g, ""), state: table.state >= 0 ? cells[table.state] ?? null : null });
  }
  return rows;
}

/** Both directions: ledger ids without a checker row, checker rows without a ledger id, state disagreements. */
export function compareLedger(ledgerRows, checkerRows) {
  const ids = ledgerRows.map((row) => row.id);
  const ledger = new Map(ledgerRows.map((row) => [row.id, row.state]));
  const checker = new Map(checkerRows.map((row) => [row.name, row.hint]));
  return {
    ids,
    duplicates: ids.filter((id, index) => ids.indexOf(id) !== index),
    missingFromChecker: ids.filter((id) => !checker.has(id)),
    missingFromLedger: [...checker.keys()].filter((name) => !ledger.has(name)),
    stateMismatch: [...ledger]
      .filter(([id, state]) => checker.has(id) && checker.get(id) !== state)
      .map(([id, state]) => ({ id, ledger: state, checker: checker.get(id) })),
  };
}

/** Every launcher pin must name the installed version, and the overlay must be the pinned omo. */
export function pinConsistency(pins, installed) {
  const problems = [];
  for (const pin of pins) {
    for (const key of ["omo", "senpi"]) {
      if (!pin[key] || pin[key] !== installed[key]) problems.push(`${pin.label}.${key}=${pin[key] ?? "missing"}`);
    }
  }
  if (!installed.overlay || installed.overlay !== installed.omo) problems.push(`overlay=${installed.overlay ?? "missing"}`);
  const versions = `omo=${installed.omo ?? "missing"} senpi=${installed.senpi ?? "missing"}`;
  return problems.length
    ? { status: "drift", actual: `${problems.join(",")} installed ${versions}` }
    : { status: "ok", actual: versions };
}

const HOST_SHIM =
  /^\/\/ Generated by OmO\. Delete this file to stop loading the default global extension\.\r?\nexport \{ default \} from "file:\/\/\/[^"]+\/@code-yeongyu\/senpi\/dist\/core\/extensions\/builtin\/([\w-]+)\.js";\s*$/;
const EXTENSION_FILE = /\.(?:[cm]?js|ts)$/i;
const EXTENSION_DIR_MARKERS = ["index.ts", "index.js", "index.mjs", "package.json"];

function pathKey(entry) {
  return path.resolve(entry).replace(/\\/g, "/").toLowerCase();
}

/**
 * Active custom entries of an agent dir: files and extension directories under
 * agent/extensions plus the settings.json `packages` and `extensions` paths. Each must be
 * claimed by some row's `discover` list. Host-generated shims that only re-export a senpi
 * builtin are recognised by their exact content; directories without an entry file are inert.
 */
export function discoverActive(agentDir, rows) {
  const owners = new Map();
  for (const row of rows) for (const entry of row.discover || []) owners.set(pathKey(entry), row.name);
  const result = { entries: [], unledgered: [], missing: [], hostShims: [], inert: [], errors: [] };
  const claim = (source, entry) => {
    const owner = owners.get(pathKey(entry)) || null;
    result.entries.push({ source, path: entry, owner });
    if (!owner) result.unledgered.push(entry);
  };

  const extensionsDir = path.join(agentDir, "extensions");
  let names = [];
  try {
    names = fs.readdirSync(extensionsDir).sort();
  } catch (error) {
    if (error.code !== "ENOENT") result.errors.push(`extensions dir unreadable (${error.code})`);
  }
  for (const name of names) {
    const entry = path.join(extensionsDir, name);
    try {
      if (fs.statSync(entry).isDirectory()) {
        if (EXTENSION_DIR_MARKERS.some((marker) => fs.existsSync(path.join(entry, marker)))) claim("extensions", entry);
        else result.inert.push(entry);
        continue;
      }
      if (!EXTENSION_FILE.test(name)) continue;
      const shim = HOST_SHIM.exec(fs.readFileSync(entry, "utf8"));
      if (shim && `${shim[1]}${path.extname(name)}` === name) result.hostShims.push(entry);
      else claim("extensions", entry);
    } catch (error) {
      result.errors.push(`${entry} unreadable (${error.code || error.message})`);
    }
  }

  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
  } catch (error) {
    result.errors.push(`settings.json unreadable (${error.code || "invalid JSON"})`);
  }
  for (const key of ["packages", "extensions"]) {
    const list = settings?.[key] ?? [];
    if (!Array.isArray(list)) {
      result.errors.push(`settings.${key} is not a list`);
      continue;
    }
    for (const item of list) {
      if (typeof item !== "string") {
        result.errors.push(`settings.${key} has an entry that is not a path`);
        continue;
      }
      if (/^(?:npm|git|https?):/i.test(item)) {
        claim(`settings.${key}`, item);
        continue;
      }
      const entry = path.resolve(agentDir, item);
      if (!fs.existsSync(entry)) result.missing.push(entry);
      claim(`settings.${key}`, entry);
    }
  }
  return result;
}

/** The --strict verdict. Failures win; anything unverified keeps the run from passing. */
export function strictVerdict({ results = [], ledger = null, discovery = null, partial = false } = {}) {
  const failures = [];
  const unverified = [];
  const warnings = [];
  const dirty = new Set();
  for (const row of results) {
    if (row.sourceCheck !== "ok") failures.push(`${row.name}: source ${row.sourceCheck}`);
    for (const item of row.installed || []) {
      if (item.status !== "ok") failures.push(`${row.name}: ${item.status} ${item.label}`);
    }
    if (row.repo?.error) failures.push(`${row.name}: repository state unreadable`);
    if (row.state === "local-commit") unverified.push(`${row.name}: source not on its remote (local-commit)`);
    for (const reason of row.unverified || []) unverified.push(`${row.name}: ${reason}`);
    for (const step of row.manual || []) unverified.push(`${row.name}: manual check - ${step}`);
    if (row.repo?.dirty && !dirty.has(row.repo.path)) {
      dirty.add(row.repo.path);
      warnings.push(`${row.repo.name}: worktree has uncommitted changes (rows compare HEAD blobs)`);
    }
  }
  const skipped = partial ? " (--only run)" : "";
  if (!ledger) unverified.push(`ledger: not compared${skipped}`);
  else if (ledger.error) failures.push(`ledger: ${ledger.error}`);
  else {
    for (const id of ledger.duplicates) failures.push(`ledger: duplicate row '${id}'`);
    for (const id of ledger.missingFromChecker) failures.push(`ledger: '${id}' has no checker row`);
    for (const id of ledger.missingFromLedger) failures.push(`ledger: checker row '${id}' is not in PATCHES.md`);
    for (const m of ledger.stateMismatch) {
      failures.push(`ledger: '${m.id}' is ${m.ledger} in PATCHES.md but ${m.checker} in the checker`);
    }
  }
  if (!discovery) unverified.push(`discovery: not run${skipped}`);
  else {
    for (const entry of discovery.unledgered) failures.push(`discovery: active entry not in the ledger: ${entry}`);
    for (const entry of discovery.missing) failures.push(`discovery: settings entry does not exist: ${entry}`);
    for (const error of discovery.errors) failures.push(`discovery: ${error}`);
  }
  const verdict = failures.length ? "fail" : unverified.length ? "incomplete" : "pass";
  return { verdict, exitCode: { pass: 0, fail: 1, incomplete: 3 }[verdict], failures, unverified, warnings };
}

// ---------------------------------------------------------------------------
// Read-only git helpers

const repoCache = new Map();

function git(args, opts = {}) {
  return execFileSync("git", ["-C", opts.cwd, ...args], {
    encoding: opts.encoding === null ? null : opts.encoding || "utf8",
    timeout: opts.timeout ?? 30000,
    maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function readRepoState(repoPath) {
  if (repoCache.has(repoPath)) return repoCache.get(repoPath);
  const state = {
    name: path.basename(repoPath).replace(/-source$/, ""),
    path: repoPath,
    head: null,
    remote: null,
    upstream: null,
    ahead: null,
    behind: null,
    dirty: null,
    exists: fs.existsSync(path.join(repoPath, ".git")) || fs.existsSync(path.join(repoPath, ".git", "HEAD")),
    error: null,
  };
  try {
    state.head = git(["rev-parse", "HEAD"], { cwd: repoPath }).trim();
    state.remote = git(["remote", "get-url", "origin"], { cwd: repoPath }).trim();
    state.branch = git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoPath }).trim();
    try {
      state.upstream = git(["rev-parse", "--abbrev-ref", "@{upstream}"], { cwd: repoPath }).trim();
    } catch {
      state.upstream = null;
    }
    if (!state.upstream && state.branch && state.branch !== "HEAD") {
      // A detached branch config is common in these checkouts; the plan's command is
      // origin/<branch>...HEAD, so use origin/<branch> when it exists.
      const fallback = `origin/${state.branch}`;
      try {
        git(["rev-parse", "--verify", fallback], { cwd: repoPath });
        state.upstream = fallback;
        state.upstreamFallback = true;
      } catch {
        state.upstream = null;
      }
    }
    state.dirty = git(["status", "--porcelain"], { cwd: repoPath }).trim().length > 0;
    if (state.upstream) {
      const counts = parseRevCount(
        git(["rev-list", "--left-right", "--count", `${state.upstream}...HEAD`], { cwd: repoPath }),
      );
      if (counts) {
        state.behind = counts.behind;
        state.ahead = counts.ahead;
      }
    }
  } catch (error) {
    state.error = error.message;
  }
  repoCache.set(repoPath, state);
  return state;
}

function checkBlob(repoPath, relPath, expected) {
  try {
    const buf = git(["show", `HEAD:${relPath}`], { cwd: repoPath, encoding: null });
    const actual = sha256Buffer(buf);
    const accepted = Array.isArray(expected) ? expected : [expected];
    return { status: accepted.includes(actual) ? "ok" : "drift", actual, expected: accepted.join("|"), label: relPath };
  } catch (error) {
    return { status: "missing", actual: null, expected, label: relPath, error: error.message };
  }
}

export function checkInstalled(file, expected) {
  const expectedList = Array.isArray(expected) ? expected : [expected];
  try {
    const actual = sha256File(file);
    let matched = expectedList.find((value) => value === actual) || null;
    let normalizedBy;
    // Compare the full original bytes after undoing this exact managed delta.
    // Any unrelated change still fails the existing baseline hash check.
    if (!matched && path.basename(file) === "omo-task.js") {
      let text = fs.readFileSync(file, "utf8");
      const normalized = [];
      if (classifyF3PolicyText(text) === "patched") {
        text = transformF3PolicyText(text, "remove");
        normalized.push("f3-process-policy-direct-wake");
        const baseHash = sha256Buffer(Buffer.from(text));
        matched = expectedList.find((value) => value === baseHash) || null;
      }
      if (classifyOwnedWorkText(text) === "patched") {
        text = transformOwnedWorkText(text, "remove");
        normalized.push("task-owned-work-reclaim-guard");
        const baseHash = sha256Buffer(Buffer.from(text));
        matched = expectedList.find((value) => value === baseHash) || null;
      }
      if (!matched && classifyPlanReviewText(text) === "patched") {
        const baseHash = sha256Buffer(Buffer.from(transformPlanReviewText(text, "remove")));
        matched = expectedList.find((value) => value === baseHash) || null;
        normalized.push("plan-review-unlock");
      }
      if (matched) normalizedBy = normalized.join("+");
    }
    return {
      status: matched ? "ok" : "drift",
      actual,
      expected: expectedList.join("|"),
      matched,
      label: file,
      ...(normalizedBy ? { normalizedBy } : {}),
    };
  } catch {
    return { status: "missing", actual: null, expected: expectedList.join("|"), matched: null, label: file };
  }
}

function checkWorktree(file, expected) {
  return checkInstalled(file, expected);
}

// Owner configuration: presence and, for .json, parseability. Contents and hashes are never
// reported; legitimate edits are expected between checks.
function checkConfigFile(file) {
  const item = { label: file, expected: "present", actual: "present", status: "ok" };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { ...item, status: "missing", actual: null };
  }
  if (!text.trim()) return { ...item, status: "drift", actual: "empty" };
  if (file.endsWith(".json")) {
    try {
      JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
      return { ...item, status: "drift", actual: "not valid JSON" };
    }
  }
  return item;
}

function readVersion(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

function checkPins(pins, opts, pinRoots) {
  const item = { label: "pin-consistency", expected: "launcher pins = installed omo-ai, senpi and overlay versions" };
  const values = [];
  for (const pin of pins) {
    let text;
    try {
      text = fs.readFileSync(pin.file, "utf8");
    } catch {
      return { ...item, status: "missing", actual: `${pin.label} unreadable` };
    }
    if (pin.json) {
      let data = {};
      try {
        data = JSON.parse(text);
      } catch {
        // reported below as a missing pin
      }
      values.push({ label: pin.label, omo: data.omo ?? null, senpi: data.senpi ?? null });
    } else {
      values.push({ label: pin.label, omo: pin.omo.exec(text)?.[1] ?? null, senpi: pin.senpi.exec(text)?.[1] ?? null });
    }
  }
  const installed = {
    omo: readVersion(pinRoots?.omo || GLOBAL_OMO),
    senpi: readVersion(pinRoots?.senpi || opts.senpiRoot),
    overlay: readVersion(pinRoots?.overlay || OVERLAY),
  };
  return { ...item, ...pinConsistency(values, installed) };
}

// A generation-installed product: the shim points into <product>/integration/generation-N,
// current.json names the same generation, its recorded per-file hashes match, and the
// installed entry's bytes (raw, or CRLF normalised to LF) exist in the source remote's history.
function checkIntegration(row, opts, out) {
  const { shim, product, current, candidateDist } = row.integration;
  const extensionsDir = path.join(opts.agentDir, "extensions");
  const shimPath = path.join(extensionsDir, shim);
  const integrationRoot = path.join(opts.agentDir, product, "integration");
  let target = null;
  let shimText = null;
  try {
    shimText = fs.readFileSync(shimPath, "utf8");
  } catch {
    out.installed.push({ status: "missing", label: shimPath, actual: null, expected: "managed shim" });
    return;
  }
  const m = /export \{ default \} from ['"](\.\.\/[^'"]+|file:\/\/\/[^'"]+)['"]/.exec(shimText);
  if (m) {
    try {
      target = m[1].startsWith("file:") ? fileURLToPath(m[1]) : path.resolve(extensionsDir, m[1]);
    } catch {
      target = null; // malformed file URL: reported as drift below
    }
  }
  const parts = target ? path.relative(integrationRoot, target).split(path.sep) : [];
  const generation = /^generation-\d{6}$/.test(parts[0] || "") ? parts[0] : null;
  out.installed.push({
    status: generation ? "ok" : "drift",
    label: shimPath,
    actual: target,
    expected: `${integrationRoot}/generation-NNNNNN/...`,
  });
  if (!generation) return;
  out.extras.push(`generation=${generation}`);
  const genDir = path.join(integrationRoot, generation);
  const entry = parts.slice(1).join("/");

  const recordPath = path.join(opts.agentDir, current);
  let record = null;
  try {
    record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  } catch {
    // reported as missing below
  }
  out.installed.push({
    status: !record ? "missing" : record.generation === generation ? "ok" : "drift",
    label: recordPath,
    actual: record?.generation ?? null,
    expected: generation,
  });
  out.installed.push({
    status: fs.existsSync(target) ? "ok" : "missing",
    label: target,
    actual: null,
    expected: "entry file",
  });

  const recorded = record?.sha256 ?? record?.files;
  const hashes = record?.generation === generation && recorded && typeof recorded === "object"
    ? Object.entries(recorded)
    : [];
  if (hashes.length) {
    const bad = hashes.filter(([file, expected]) => {
      try {
        return sha256File(path.join(genDir, file.replace(/\\/g, "/"))) !== expected;
      } catch {
        return true;
      }
    });
    out.installed.push({
      status: bad.length ? "drift" : "ok",
      label: `${genDir} recorded hashes`,
      actual: bad.length
        ? `${bad.length}/${hashes.length} differ or missing: ${bad.slice(0, 3).map(([file]) => file).join(", ")}`
        : `${hashes.length}/${hashes.length} match`,
      expected: `${hashes.length} recorded hashes`,
    });
    if (candidateDist) {
      const candidate = treeHash(candidateDist);
      const installed = treeHash(genDir);
      out.installed.push({
        status: candidate.hash === installed.hash ? "ok" : "drift",
        label: `${genDir} from local v1.1 build`,
        actual: installed.hash,
        expected: candidate.hash,
      });
      out.extras.push(`local-build=${candidateDist}`);
    }
  } else {
    out.unverified.push(`${generation} has no recorded file hashes; only the entry file's presence was checked`);
  }

  const upstream = out.repo?.upstream;
  if (!upstream || !fs.existsSync(target)) {
    out.unverified.push("installed entry not traced to a source commit (no upstream or no entry)");
    return;
  }
  const raw = fs.readFileSync(target);
  const lf = Buffer.from(raw.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
  for (const [form, bytes] of [["", raw], ["(lf)", lf]]) {
    if (form && bytes.equals(raw)) continue;
    let commit = "";
    try {
      commit = git(["log", "-1", "--format=%H", `--find-object=${gitBlobId(bytes)}`, upstream], { cwd: row.repoPath }).trim();
    } catch {
      // treated as not found
    }
    if (commit) {
      out.extras.push(`entry-source=${upstream}@${commit.slice(0, 7)}${form}`);
      return;
    }
  }
  out.unverified.push(`installed entry ${entry} not found in ${upstream} history (unpushed or built differently)`);
}

/** Repository paths whose uncommitted changes mean the row's next source is not preserved yet. */
function rowSourcePaths(row) {
  if (row.sourcePaths) return row.sourcePaths;
  if (row.repoPath === ORCH && row.location.startsWith("custom-layer/")) return [row.location];
  return [...new Set([
    ...(row.sourceBlobs || []).map((blob) => blob.path),
    ...(row.trackedFiles || []),
    ...(row.sourceText || []).map((text) => text.path),
  ])];
}

function readLedger(rows, ledgerPath = LEDGER) {
  let text;
  try {
    text = fs.readFileSync(ledgerPath, "utf8");
  } catch (error) {
    return { path: ledgerPath, error: `PATCHES.md unreadable (${error.code || error.message})` };
  }
  const parsed = parseLedger(text);
  if (!parsed.length) return { path: ledgerPath, error: "no ledger table in PATCHES.md" };
  return { path: ledgerPath, ...compareLedger(parsed, rows) };
}

function runProbeReport(command, args, outPath) {
  try {
    execFileSync(command, args, {
      encoding: "utf8",
      timeout: 1800000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "ignore", "ignore"],
    });
  } catch (error) {
    // A failing scenario still writes the report; the report is the evidence.
    if (!fs.existsSync(outPath)) throw error;
  }
  return JSON.parse(fs.readFileSync(outPath, "utf8"));
}

function runJsonLine(command, args, prefix, timeout = 60000) {
  try {
    const out = execFileSync(command, args, {
      encoding: "utf8",
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const line = out.split(/\r?\n/).find((l) => l.startsWith(`${prefix} `));
    if (!line) return { error: `no ${prefix} line` };
    return JSON.parse(line.slice(prefix.length + 1));
  } catch (error) {
    return { error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Rows. `location` is the source location printed on the check line; PATCHES.md
// carries the full remote/commit/apply details.

export function makeRows() {
  const doriRepo = process.env.OMO_CHECK_DORI_ROOT || path.resolve(REPO, "../susemi-dori");
  const direct = "integrations/google-direct";
  const profile = path.dirname(HOME_OMO);
  const doriFiles = [
    ["dori-google.js", `${AGENT}/extensions/dori-google.js`],
    ["dori-host.md", `${profile}/.gemini/config/agents/dori-host.md`],
    ...["config.mjs", "inbox.mjs", "mcp.mjs", "package.json", "provider.js", "runtime.mjs", "session.mjs"]
      .map(name => [`direct/${name}`, `${profile}/.dori/direct/${name}`]),
  ];
  return [
    {
      name: "dori-google",
      kind: "integration",
      hint: "tracked",
      location: `susemi-dori/${direct}`,
      repoPath: doriRepo,
      sourcePaths: [direct, "docs/google-direct.md"],
      sourceFiles: doriFiles.map(([name]) => path.join(doriRepo, direct, name)),
      discover: [`${AGENT}/extensions/dori-google.js`],
      configFiles: [`${profile}/.dori/google-direct.json`],
      installed: doriFiles.map(([name, target]) => {
        const source = path.join(doriRepo, direct, name);
        return { path: target, expected: fs.existsSync(source) ? sha256File(source) : "missing source" };
      }),
      manual: ["Check Google direct in the profile picker; only the Dori launcher may enable dori_reply."],
    },
    {
      name: "f3-process-policy-direct-wake",
      kind: "candidate",
      hint: "local-commit",
      location: "custom-layer/f3-process-policy-direct-wake",
      repoPath: ORCH,
      sourcePaths: ["custom-layer/f3-process-policy-direct-wake"],
      sourceFiles: ["patch.mjs", "probe.mjs", "policy.mjs", "capsule.mjs", "observer-policy.mjs",
        "installer.mjs", "retirement.mjs", "candidate-gate.mjs", "qualification.json", "README.md"]
        .map((name) => `${HERE}/f3-process-policy-direct-wake/${name}`),
      installed: [],
      unverified: ["G1 candidate only; no installation or real observer acceptance"],
      manual: ["G2 through G5 require separate authorization; global incomplete is not candidate PASS"],
    },
    {
      "name": "design-workflow",
      "hint": "local-commit",
      "location": "C:/Users/USER/orca/projects/기타 작업/.omo/research/design-skill-upgrade-20261106/custom-layer",
      "discover": [
        "C:/Users/USER/.omo-stable-500/home/.omo/agent/extensions/design-workflow"
      ],
      "worktreeChecks": [
        {
          "path": "C:/Users/USER/orca/projects/기타 작업/.omo/research/design-skill-upgrade-20261106/custom-layer/omo-design-workflow.js",
          "expected": "d2e28b2a1091dab3333cfc18e41090cc9f8b6ee7eb0a8194bfa90c1efa3c77dd"
        },
        {
          "path": "C:/Users/USER/orca/projects/기타 작업/.omo/research/design-skill-upgrade-20261106/custom-layer/WORKFLOW.md",
          "expected": "024b72ee2cd1cce0ec27604c8d9d0b83a0a2fd9e5b2a3eb65373124f0d227eb9"
        },
        {
          "path": "C:/Users/USER/orca/projects/기타 작업/.omo/research/design-skill-upgrade-20261106/custom-layer/ATTRIBUTION.md",
          "expected": "a39051150472114d1f95d2b433a450f66ae2f7dc08842df78d337e80a616e2dc"
        },
        {
          "path": "C:/Users/USER/orca/projects/기타 작업/.omo/research/design-skill-upgrade-20261106/custom-layer/package.json",
          "expected": "609158e6c5fbc237939fa3ddf7faab80ab690bdc0c8d584414a885130103c4e8"
        }
      ],
      "installed": [
        {
          "path": "C:/Users/USER/.omo-stable-500/home/.omo/agent/extensions/design-workflow/index.js",
          "expected": "d2e28b2a1091dab3333cfc18e41090cc9f8b6ee7eb0a8194bfa90c1efa3c77dd"
        },
        {
          "path": "C:/Users/USER/.omo-stable-500/home/.omo/agent/extensions/design-workflow/WORKFLOW.md",
          "expected": "024b72ee2cd1cce0ec27604c8d9d0b83a0a2fd9e5b2a3eb65373124f0d227eb9"
        },
        {
          "path": "C:/Users/USER/.omo-stable-500/home/.omo/agent/extensions/design-workflow/ATTRIBUTION.md",
          "expected": "a39051150472114d1f95d2b433a450f66ae2f7dc08842df78d337e80a616e2dc"
        },
        {
          "path": "C:/Users/USER/.omo-stable-500/home/.omo/agent/extensions/design-workflow/package.json",
          "expected": "609158e6c5fbc237939fa3ddf7faab80ab690bdc0c8d584414a885130103c4e8"
        }
      ],
      "unverified": [
        "Source is an untracked scratch copy with no remote; operational behavior remains unverified",
        "Current writer/release UNKNOWN; registration candidate only, no live acceptance claimed"
      ],
      "manual": [
        "Preserve final lead intake WORKFLOW 024b72ee; no reinstall or source changes authorized"
      ]
    },
    {
      "name": "dori-main-session",
      "hint": "local-commit",
      "location": "C:/Users/USER/orca/projects/susemi-dori-wt/susemi-discord-voice-w1/voice/src/host/dori-main-session.mjs",
      "repoPath": "C:/Users/USER/orca/projects/susemi-dori-wt/susemi-discord-voice-w1",
      "sourcePaths": [
        "voice/src/host/dori-main-session.mjs"
      ],
      "discover": [
        "C:/Users/USER/orca/projects/susemi-dori-wt/susemi-discord-voice-w1/voice/src/host/dori-main-session.mjs"
      ],
      "worktreeChecks": [
        {
          "path": "C:/Users/USER/orca/projects/susemi-dori-wt/susemi-discord-voice-w1/voice/src/host/dori-main-session.mjs",
          "expected": "2e079cdea10167d16580fed974e5146ef7d816463db7b5707c190d7f2caa6dde"
        }
      ],
      "installed": [
        {
          "path": "C:/Users/USER/orca/projects/susemi-dori-wt/susemi-discord-voice-w1/voice/src/host/dori-main-session.mjs",
          "expected": "2e079cdea10167d16580fed974e5146ef7d816463db7b5707c190d7f2caa6dde"
        }
      ],
      "unverified": [
        "Current custodian UNKNOWN; historical D1 completeD1Pass=false and post exit1 preserved"
      ],
      "manual": [
        "Existing settings.extensions[1] registration only; no reload, voice operation or deployment authorized"
      ]
    },
    {
      name: "piomo-dots-reviewer",
      hint: "local-commit",
      location: "settings.packages: C:/Users/USER/orca/projects/piomo-dots-reviewer (dist/extension.js entry)",
      discover: ["C:/Users/USER/orca/projects/piomo-dots-reviewer"],
      installed: [
        { path: "C:/Users/USER/orca/projects/piomo-dots-reviewer/package.json", expected: "f115645492ffa114baf9882988c6ccdf9124f0abcfa223a4a58b1882cd782be0" },
        { path: "C:/Users/USER/orca/projects/piomo-dots-reviewer/dist/extension.js", expected: "972e89be5eba20fdb678ecfa443f818cb060e8844905ad60e792cc736f734e6b" },
      ],
      unverified: [
        "Gate B approved the 2026-11-26 live apply; that receipt is deployment authority, not current validation - no new-process load, provider registration or roundtrip probe was run in this review",
        "`local-commit` is a provisional incomplete machine status from this hint, not proof of a local repository: the row has no repoPath and performs no source check. The target is an installed package location; source and push provenance are unrecorded (no source history was recorded at build or deployment), and managed source/capture must be established before claiming the normal local-commit meaning; settings.packages bytes outside the two pinned files are unchecked",
      ],
      manual: [
        "A new process registers the dots-reviewer provider from package.json pi.extensions and one owner-approved bounded roundtrip passes; this row claims neither",
      ],
    },
    {
      name: "task-owned-work-reclaim-guard",
      kind: "candidate",
      hint: "local-commit",
      location: "custom-layer/task-owned-work-reclaim-guard",
      repoPath: ORCH,
      sourcePaths: ["custom-layer/task-owned-work-reclaim-guard"],
      sourceFiles: [
        `${HERE}/task-owned-work-reclaim-guard/patch.mjs`,
        `${HERE}/task-owned-work-reclaim-guard/probe.mjs`,
        `${HERE}/task-owned-work-reclaim-guard/installer.mjs`,
        `${HERE}/task-owned-work-reclaim-guard/qualification.json`,
        `${HERE}/task-owned-work-reclaim-guard/README.md`,
        `${HERE}/task-owned-work-reclaim-guard/test/patch.test.mjs`,
        `${HERE}/task-owned-work-reclaim-guard/test/installer.test.mjs`,
      ],
      installed: [],
      unverified: ["Candidate only: not installed or activated; installer is restricted to disposable fixtures"],
      manual: ["Deployment and real-runtime ownership acceptance require separate authorization"],
    },
    {
      name: "plan-review-convergence",
      kind: "candidate",
      hint: "local-commit",
      location: "custom-layer/plan-review-convergence",
      repoPath: ORCH,
      sourcePaths: ["custom-layer/plan-review-convergence"],
      sourceFiles: [
        `${HERE}/plan-review-convergence/state.mjs`,
        `${HERE}/plan-review-convergence/owner-resume.mjs`,
        `${HERE}/plan-review-convergence/receipt.mjs`,
        `${HERE}/plan-review-convergence/convergence.mjs`,
        `${HERE}/plan-review-convergence/display.mjs`,
        `${HERE}/plan-review-convergence/extension.mjs`,
        `${HERE}/plan-review-convergence/patch.mjs`,
        `${HERE}/plan-review-convergence/probe.mjs`,
        `${HERE}/plan-review-convergence/maintenance.mjs`,
        `${HERE}/plan-review-convergence/handoff.mjs`,
        `${HERE}/plan-review-convergence/lead-submission.mjs`,
        `${HERE}/plan-review-convergence/boundary.md`,
        `${HERE}/plan-review-convergence/README.md`,
        `${HERE}/plan-review-convergence/workflow-contract.md`,
        `${HERE}/plan-review-convergence/test/budget-progress.test.mjs`,
        `${HERE}/plan-review-convergence/test/child-read-multichunk.test.mjs`,
        `${HERE}/plan-review-convergence/test/fixtures/pre-nonce-state.mjs`,
        `${HERE}/plan-review-convergence/test/gate-round-inject.test.mjs`,
        `${HERE}/plan-review-convergence/test/gate-round-inject-r2.test.mjs`,
        `${HERE}/plan-review-convergence/test/gate-round-inject-r4.test.mjs`,
        `${HERE}/plan-review-convergence/test/handoff-pending-race.test.mjs`,
        `${HERE}/plan-review-convergence/test/handoff-task-record-collision.test.mjs`,
        `${HERE}/plan-review-convergence/test/inconclusive-owner-resume.test.mjs`,
        `${HERE}/plan-review-convergence/test/launch-nonce.test.mjs`,
        `${HERE}/plan-review-convergence/test/manual-stop-resume.test.mjs`,
        `${HERE}/plan-review-convergence/test/round-prompt.test.mjs`,
      ],
      installed: [],
      unverified: [
        "Candidate only: not installed or activated; managed delta applied only to a fixture copy",
        "The live installation remains outside the candidate; the isolated replay covers receipt, child read, resume, handoff, findings delivery and forged inputs",
        "Behavior replay is unavailable: probe.mjs imports test/helpers/host.mjs, which the 2f09ff4 refactor deleted; repair the harness before running --behavior",
      ],
      manual: [
        "Live installation and real host acceptance require separate authorization",
        "Restore or replace the deleted test/helpers/host.mjs harness before claiming any probe.mjs behavior run",
      ],
      behavior: {
        probe: `${HERE}/plan-review-convergence/probe.mjs`,
      },
    },
    {
      name: "plan-review-unlock",
      hint: "tracked",
      location: "custom-layer/plan-review-unlock",
      repoPath: ORCH,
      sourceFiles: [
        `${HERE}/plan-review-unlock/patch.mjs`,
        `${HERE}/plan-review-unlock/probe.mjs`,
        `${HERE}/plan-review-unlock/test/patch.test.mjs`,
      ],
      omoPatch: true,
      installed: [],
    },
    {
      name: "memory-overlay",
      hint: "tracked",
      location: "custom-layer/memory-overlay",
      repoPath: ORCH,
      captured: [
        "omo.js",
        "omo-memory-doctor.diff",
        "omo-memory-memfs.diff",
        "PROVENANCE.md",
        "build/src/stage.mjs",
        "build/src/bundle-patch.mjs",
        "build/src/gate.mjs",
        "build/test-captured/native-scenarios.mjs",
        "build/test-captured/memory-fixture.mjs",
      ],
      capturedExpected: {
        "omo.js": "37022d7f3363e8661e498176d43e6aef71994746f8aaac850482d3b0b69b1ea5",
        "build/src/gate.mjs": "b9c2f4f3e2d63d0329f10df71d0834652f01367949635915df34f7b834218d54",
      },
      installed: [
        { path: `${OVERLAY}/plugin/extensions/omo.js`, expected: "37022d7f3363e8661e498176d43e6aef71994746f8aaac850482d3b0b69b1ea5" },
        { path: `${OVERLAY}/plugin/extensions/omo-memory-doctor.js`, expected: "aba965e9f8c8a9b5b3ffdff9b63d2ecb4b749c155c4f1fddd2df692b7884f17c" },
        { path: `${OVERLAY}/plugin/extensions/omo-memory-memfs.js`, expected: "7be447bbd8c1b541438964f4c4c6cd78eaee69e75c4bed37b2d132f1885fa28e" },
      ],
    },
    {
      name: "coordination-adapters",
      hint: "tracked",
      location: "dist/extension.js+scripts/build-adapter.mjs",
      repoPath: COORD,
      discover: [`${AGENT}/packages/piomo-agent-coordination-mod`],
      sourcePaths: ["dist", "scripts", "src", "test"],
      worktreeChecks: [
        { path: `${COORD}/dist/extension.js`, expected: "0c5c86c8665794f7c7eb022fad51dabebdbbab17a25e660c61e91dd82a8d9054" },
      ],
      sourceText: [
        { path: "scripts/build-adapter.mjs", contains: "d41bc807b6f91768db84b7f8f76092107aebf9934888cc749174d88a1c00ac6b" },
        { path: "scripts/build-adapter.mjs", contains: "20b052ca970054d4357c5923b087dcb8a0440cdf898945087201145958d0424a" },
      ],
      installed: [
        { path: `${AGENT}/packages/piomo-agent-coordination-mod/dist/extension.js`, expected: "0c5c86c8665794f7c7eb022fad51dabebdbbab17a25e660c61e91dd82a8d9054" },
        { path: `${OVERLAY}/plugin/extensions/omo-task.js`, expected: "6d66684e90dfa303bacc098997b42ac6301154bf5060d590e901a39b8e4054e4" },
        { path: `${LANE}/staging/memory-rollback-5.1.81-prc-r2/package/plugin/extensions/omo-task.js`, expected: "2c763f309874ee77d740499372d0fed77181d15aaef87c8f08924db6cde8a470" },
        { path: `${GLOBAL_OMO}/plugin/extensions/omo-task.js`, expected: "2c763f309874ee77d740499372d0fed77181d15aaef87c8f08924db6cde8a470" },
      ],
      extras: ["carrier=2c763f30 (prc-r2 + v1 deny-precedence + QA 3-condition seal; prior 1a9cc2a9); r1 overlay 6d66684e remains a retained historical check; stock bytes and pins under qa/fixtures"],
    },
    {
      name: "omo-memento",
      hint: "tracked",
      location: "agent/memento/integration/generation-000003/src/extension.mjs",
      repoPath: "C:/Users/USER/orca/projects/piomo-memento-mod",
      discover: [`${AGENT}/extensions/omo-memento.js`],
      sourceBlobs: [
        { path: "src/extension.mjs", expected: "d3dfb320ab9a06f6b4c394d0e2693ebf730741392bbf9440c8bba84dcb5869fa" },
      ],
      installed: [
        { path: `${AGENT}/memento/integration/generation-000003/src/extension.mjs`, expected: "d3dfb320ab9a06f6b4c394d0e2693ebf730741392bbf9440c8bba84dcb5869fa" },
        { path: `${AGENT}/extensions/omo-memento.js`, expected: "cfe9562b8b32fb026de65e125123e574ddae871e87ac0d3524c18da62528ae41" },
      ],
      extras: ["generation=generation-000003 (pointer in agent/memento/current.json)"],
    },
    {
      name: "task-record-publish-retry",
      hint: "tracked",
      location: "custom-layer/task-record-publish-retry/extension.mjs",
      repoPath: ORCH,
      discover: [`${AGENT}/extensions/omo-task-record-publish-retry.js`],
      sourceBlobs: [
        {
          path: "custom-layer/task-record-publish-retry/extension.mjs",
          expected: [
            "6264d44e49cae147569237ba5e200a8f41c7ab517cda03b64f8f7839e72cd2c7",
            "4000be68adc43821153f3555b29433bd96a11d9fa328c6ff19fa0e3dc0f5a1a5",
            "e7e232d846224ec27703f0b013e4ff7d59076c4ae1d307efa178148acb9631a9",
            "89a2218f03f0cc16389af5d54112f73428edd98f34083f75b0ec7b28eecdb08d",
          ],
        },
      ],
      worktreeChecks: [
        { path: `${ORCH}/custom-layer/task-record-publish-retry/extension.mjs`, expected: "89a2218f03f0cc16389af5d54112f73428edd98f34083f75b0ec7b28eecdb08d" },
      ],
      installed: [
        {
          path: `${AGENT}/task-record-publish-retry/extension.mjs`,
          expected: [
            "6264d44e49cae147569237ba5e200a8f41c7ab517cda03b64f8f7839e72cd2c7",
            "4000be68adc43821153f3555b29433bd96a11d9fa328c6ff19fa0e3dc0f5a1a5",
            "e7e232d846224ec27703f0b013e4ff7d59076c4ae1d307efa178148acb9631a9",
            "89a2218f03f0cc16389af5d54112f73428edd98f34083f75b0ec7b28eecdb08d",
          ],
        },
      ],
      extras: ["accepted=old-HEAD|D9-no-breaker|D9-breaker-global|D9-breaker-per-record"],
    },
    {
      name: "settings-guard",
      hint: "tracked",
      location: "custom-layer/settings-guard/extension.mjs",
      repoPath: ORCH,
      discover: [`${AGENT}/extensions/omo-settings-guard.js`],
      sourceBlobs: [
        { path: "custom-layer/settings-guard/extension.mjs", expected: "f241cc1d04f0462234b2b81beff8b2632608e95756fdcfe75b810599678e2d54" },
      ],
      installed: [
        { path: `${AGENT}/settings-guard/extension.mjs`, expected: "f241cc1d04f0462234b2b81beff8b2632608e95756fdcfe75b810599678e2d54" },
      ],
    },
    {
      name: "task-no-fallback-pkg",
      hint: "tracked",
      location: "custom-layer/task-no-fallback-pkg",
      repoPath: ORCH,
      discover: [`${AGENT}/task-no-fallback-pkg`],
      sourceBlobs: [
        { path: "custom-layer/task-no-fallback-pkg/omo-task-no-fallback.js", expected: "7fbe60b402ce2b55535e615d196b4e685810ea01eee6b8e05bc0977283883bca" },
        { path: "custom-layer/task-no-fallback-pkg/package.json", expected: "1a14d2903c4174e5ca54becded10e7d99d74e97163e2c84e25d53cf191f39119" },
      ],
      worktreeChecks: [
        { path: `${HERE}/task-no-fallback-pkg/omo-task-no-fallback.js`, expected: "7fbe60b402ce2b55535e615d196b4e685810ea01eee6b8e05bc0977283883bca" },
      ],
      installed: [
        { path: `${AGENT}/task-no-fallback-pkg/omo-task-no-fallback.js`, expected: "7fbe60b402ce2b55535e615d196b4e685810ea01eee6b8e05bc0977283883bca" },
        { path: `${AGENT}/task-no-fallback-pkg/package.json`, expected: "1a14d2903c4174e5ca54becded10e7d99d74e97163e2c84e25d53cf191f39119" },
      ],
    },
    {
      name: "herdr-agent-sidebar-repair",
      hint: "tracked",
      location: "custom-layer/herdr-agent-sidebar-repair/herdr-senpi.mjs",
      repoPath: ORCH,
      discover: ["C:/Users/USER/orca/projects/herdr-agent-sidebar-diagnosis/repair/herdr-senpi.mjs"],
      sourceBlobs: [
        { path: "custom-layer/herdr-agent-sidebar-repair/herdr-senpi.mjs", expected: "7eeb9a5fd9b3b169ef4de375b1d5443445f4666205445989afc62d760a27fdcd" },
      ],
      installed: [
        { path: "C:/Users/USER/orca/projects/herdr-agent-sidebar-diagnosis/repair/herdr-senpi.mjs", expected: "7eeb9a5fd9b3b169ef4de375b1d5443445f4666205445989afc62d760a27fdcd" },
      ],
    },
    {
      name: "omo-compaction-model",
      hint: "retired",
      location: "src/omo-compaction-model.ts",
      repoPath: COMPACTION,
      sourceBlobs: [
        { path: "src/omo-compaction-model.ts", expected: "f5bbe48a2b30afc3f3303365ad4b98717f344343c8e540ff8080826ead48fb48" },
      ],
      installed: [],
    },
    {
      name: "early-compaction",
      hint: "tracked",
      location: "src/extension.ts+bun-run-build",
      repoPath: EARLY,
      discover: [`${AGENT}/extensions/early-compaction.js`],
      trackedFiles: ["src/extension.ts", "scripts/mod.mjs"],
      sourceText: [
        { path: "package.json", contains: "bun build src/extension.ts --outfile dist/early-compaction.js" },
      ],
      installed: [
        { path: `${AGENT}/extensions/early-compaction.js`, expected: "047b8bd17c0add66ad8c6eff9c97c5b05e1828f308d988a640ec392667e5c81a" },
      ],
      extras: ["build=bun-run-build(dist gitignored)"],
      qualified: `${AGENT}/early-compaction/qualified.json`,
    },
    {
      name: "permission-readiness",
      hint: "local-commit",
      location: "custom-layer/permission-readiness",
      repoPath: ORCH,
      sourcePaths: ["custom-layer/permission-readiness"],
      sourceFiles: [
        `${HERE}/permission-readiness/patch.mjs`,
        `${HERE}/permission-readiness/readiness.test.mjs`,
        `${HERE}/permission-readiness/README.md`,
      ],
      installed: [
        { path: `${SENPI}/dist/core/extensions/builtin/permission-system/index.js`, expected: "de94157630fefa2a58066bda3089fbfd48c5d5f7551db8a6487e574692c111f7" },
        { path: `${SENPI}/dist/bundle/chunks/chunk-TKWH62JR.js`, expected: "53ca19bc42b02e14f2739135d6b97e186a4820c8849a83d9fa0f8a5f997ef42a" },
        { path: `${SENPI}/dist/bundle/chunks/session-worker.js`, expected: "62bfa5756c8b8e0bad0851b2dba2490309ac91fefaf61b112e6fa96ec49205a8" },
      ],
      manual: ["Run the asynchronous permission readiness probe on the unmodified official SDK before deciding to reapply or retire; existing processes need verified reload/restart."],
    },
    {
      name: "senpi-freeze-fix",
      hint: "tracked",
      location: "custom-layer/senpi-freeze-fix",
      repoPath: ORCH,
      sourceFiles: [
        `${HERE}/senpi-freeze-fix/patch.mjs`,
        `${HERE}/senpi-freeze-fix/probe.mjs`,
        `${HERE}/senpi-freeze-fix/baselines.json`,
        `${HERE}/senpi-freeze-fix/unc-timeout-predicate.mjs`,
      ],
      senpiPatch: { dir: "senpi-freeze-fix", backupSuffix: ".freeze-fix.bak", files: FREEZE_FILES },
      installed: [],
    },
    {
      name: "senpi-stream-hash-leak",
      hint: "tracked",
      location: "custom-layer/senpi-stream-hash-leak",
      repoPath: ORCH,
      sourceFiles: [
        `${HERE}/senpi-stream-hash-leak/patch.mjs`,
        `${HERE}/senpi-stream-hash-leak/probe.mjs`,
      ],
      senpiPatch: { dir: "senpi-stream-hash-leak", backupSuffix: ".leak-fix.bak", files: LEAK_FILES },
      installed: [],
    },
    {
      name: "senpi-opencode-compaction-session",
      hint: "tracked",
      location: "custom-layer/senpi-opencode-compaction-session",
      repoPath: ORCH,
      sourceFiles: [
        `${HERE}/senpi-opencode-compaction-session/patch.mjs`,
        `${HERE}/senpi-opencode-compaction-session/probe.mjs`,
        `${HERE}/senpi-opencode-compaction-session/README.ko.md`,
      ],
      senpiPatch: {
        dir: "senpi-opencode-compaction-session",
        backupSuffix: ".opencode-session.bak",
        files: OPENCODE_SESSION_FILES,
      },
      installed: [],
    },
    {
      name: "hydrogen-summary-tools",
      kind: "candidate",
      hint: "local-commit",
      location: "custom-layer/hydrogen-summary-tools",
      repoPath: ORCH,
      sourcePaths: ["custom-layer/hydrogen-summary-tools"],
      sourceFiles: [
        `${HERE}/hydrogen-summary-tools/patch.mjs`,
        `${HERE}/hydrogen-summary-tools/probe.mjs`,
        `${HERE}/hydrogen-summary-tools/pins.json`,
        `${HERE}/hydrogen-summary-tools/patch.test.mjs`,
        `${HERE}/hydrogen-summary-tools/README.ko.md`,
      ],
      senpiPatch: {
        dir: "hydrogen-summary-tools",
        backupSuffix: ".bak-hydrogen-summary-tools",
        files: [
          "dist/core/extensions/builtin/compaction/speculative-summary.js",
          "dist/bundle/chunks/chunk-TKWH62JR.js",
          "dist/bundle/chunks/session-worker.js",
        ],
      },
      installed: [],
      manual: ["Disk state is not live load; verify the existing writer's formal auto/compact path at a safe code reload boundary without terminating game/host."],
    },
    {
      name: "luna-native-fallback-20261116",
      hint: "tracked",
      location: "custom-layer/luna-native-fallback-20261116",
      repoPath: ORCH,
      sourcePaths: ["patch.mjs", "probe.test.mjs", "original.js", "README.md"]
        .map((name) => `custom-layer/luna-native-fallback-20261116/${name}`),
      sourceFiles: ["patch.mjs", "probe.test.mjs", "original.js", "README.md"]
        .map((name) => `${HERE}/luna-native-fallback-20261116/${name}`),
      installed: [
        { path: `${AGENT}/task-no-fallback-pkg/omo-task-no-fallback.js`, expected: "7fbe60b402ce2b55535e615d196b4e685810ea01eee6b8e05bc0977283883bca" },
      ],
      manual: ["On updates, run the designation-preservation and other-model-blocking probe against the unmodified guard before reapply or retirement. Existing verified runtime evidence is separate from this source ledger."],
    },
    {
      name: "antigravity-hydrogen-tool-catalog",
      hint: "tracked",
      location: "custom-layer/antigravity-hydrogen-tool-catalog",
      repoPath: ORCH,
      sourcePaths: ["custom-layer/antigravity-hydrogen-tool-catalog"],
      sourceFiles: [
        `${HERE}/antigravity-hydrogen-tool-catalog/patch.mjs`,
        `${HERE}/antigravity-hydrogen-tool-catalog/candidate.preload.mjs`,
        `${HERE}/antigravity-hydrogen-tool-catalog/probe.test.mjs`,
        `${HERE}/antigravity-hydrogen-tool-catalog/README.ko.md`,
      ],
      installed: [
        { path: path.join(process.env.OMO_CHECK_OPENCODEX_ROOT || path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "npm", "node_modules", "@bitkyc08", "opencodex"), "src", "adapters", "google.ts"), expected: "ff42b72b913f6259a562ce502ea4b070b298255ad9dbcaefb23f7be5067aa6e9" },
      ],
      manual: ["Run patch.mjs --ocx-root <root> --check; on official updates run the native Hydrogen tool proof before rederive/retire. Actual quick read tool verified 2026-11-16; source is maintained in this repository."],
    },
    // Rows below are not package patches. They are the other active custom items an update
    // must keep: generation-installed products, a third-party copy, owner configuration,
    // the launcher and the skill's script. `manual` lists what no automated check covers.
    {
      name: "omo-briefing",
      kind: "integration",
      hint: "tracked",
      location: "piomo-briefing (generation install)",
      repoPath: BRIEFING,
      sourcePaths: ["."],
      integration: { shim: "omo-briefing.js", product: "briefing", current: "briefing/current.json" },
      discover: [`${AGENT}/extensions/omo-briefing.js`],
      manual: ["a new process registers the brief tools; the board page renders and a board answer reaches the session"],
      installed: [],
    },
    {
      name: "omo-herdr-dashboard",
      kind: "integration",
      hint: "tracked",
      location: "omo-herdr-dashboard (generation install)",
      repoPath: DASHBOARD,
      sourcePaths: ["."],
      integration: {
        shim: "omo-herdr-dashboard.js",
        product: "herdr-dashboard",
        current: "herdr-dashboard/integration/current.json",
      },
      discover: [`${AGENT}/extensions/omo-herdr-dashboard.js`],
      manual: ["a new process loads the dashboard; todo/worker/DAG state shows in an owned test pane"],
      installed: [],
    },
    {
      name: "omo-oracle-advisor",
      kind: "integration",
      hint: "tracked",
      location: "oracle-advisor-mod (generation install)",
      repoPath: ORACLE,
      sourcePaths: ["."],
      integration: { shim: "omo-oracle-advisor.js", product: "oracle-advisor", current: "oracle-advisor/current.json" },
      discover: [`${AGENT}/extensions/omo-oracle-advisor.js`],
      manual: ["a new process registers the four oracle tools without a load error"],
      installed: [],
    },
    {
      name: "omo-primary-agents",
      kind: "integration",
      hint: "tracked",
      location: "piomo-primary-agents (stable-500 generation-000010 install; 3-role Atlas routing)",
      repoPath: PRIMARY,
      sourcePaths: ["."],
      integration: {
        shim: "omo-primary-agents.js",
        product: "primary-agents",
        current: "primary-agents/integration/current.json",
        candidateDist: `${PRIMARY}/dist`,
      },
      discover: [`${AGENT}/extensions/omo-primary-agents.js`],
      manual: ["a new process shows the four-agent label, Tab cycles the three execution leads and /agent atlas switches"],
      installed: [],
    },
    {
      name: "ulw-three-role-skills",
      kind: "overlay",
      hint: "local-commit",
      location: "custom-layer/ulw-three-role-skills",
      repoPath: ORCH,
      sourcePaths: ["custom-layer/ulw-three-role-skills"],
      sourceFiles: [
        `${HERE}/ulw-three-role-skills/manifest.json`,
        `${HERE}/ulw-three-role-skills/overlay.mjs`,
        `${HERE}/ulw-three-role-skills/overlay-core.mjs`,
        `${HERE}/ulw-three-role-skills/overlay-ops.mjs`,
        `${HERE}/ulw-three-role-skills/retire-jsonc.mjs`,
        `${HERE}/ulw-three-role-skills/retire-legacy-ouroboros.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/SKILL.md`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/references/full-workflow.md`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/references/intent-unclear.md`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/references/pre-convergence.md`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/references/seed-contract.md`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/ambiguity.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/execution-plan.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/plan-templates.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/scaffold-plan.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/seed.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/seed-ac.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/seed-approval.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/seed-contract.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/seed-draft.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/seed-files.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/seed-json.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/seed-schema.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/seed-state.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/seed-yaml.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-plan/scripts/validate-execution-lead.mjs`,
        `${HERE}/ulw-three-role-skills/deltas/ulw-execute/SKILL.md`,
      ],
      overlayBuild: {
        script: `${HERE}/ulw-three-role-skills/overlay.mjs`,
      },
      trees: [
        { label: "ulw-plan", skill: "ulw-plan", ignore: [".ulw-three-role-overlay-receipt.json"] },
        { label: "ulw-execute", skill: "ulw-execute", ignore: [".ulw-three-role-overlay-receipt.json"] },
      ],
      manual: [
        "isolated $0-spend Senpi discovery loads 25-file r0 ulw-plan and 1-file ulw-execute ahead of bundled r2 skills",
        "disposable-home qualification and legacy ouroboros retirement/prior-r0 restore via retire-legacy-ouroboros.mjs verified before live Gate A cutover",
      ],
      installed: [],
    },
    {
      name: "omo-oracle-arsenal",
      kind: "integration",
      hint: "tracked",
      location: "piomo-oracle-arsenal-mod (generation install, live as generation-000001 since 2026-10-29, commit 3cf4ca3)",
      repoPath: ARSENAL,
      sourcePaths: ["."],
      integration: {
        shim: "omo-oracle-arsenal.js",
        product: "oracle-arsenal",
        current: "oracle-arsenal/current.json",
      },
      discover: [`${AGENT}/extensions/omo-oracle-arsenal.js`],
      manual: ["a new process answers /arsenal status and a worker dispatch shows a Loadout-armed Arsenal receipt"],
      installed: [],
    },
    {
      name: "cli-anything",
      kind: "external",
      hint: "external",
      location: "agent/extensions/cli-anything (third-party copy)",
      tree: { path: `${AGENT}/extensions/cli-anything`, expected: "842736d063d6a1f678fb0e78895120add5f8c3a01e943b4ae6f97db6542bffb4" },
      discover: [`${AGENT}/extensions/cli-anything`],
      unverified: ["origin not recorded (upstream repository, version and licence of this copy are unknown)"],
      manual: ["a new process registers the /cli-anything commands (index.ts imports @mariozechner/pi-coding-agent types)"],
      installed: [],
    },
    {
      name: "user-config-selection",
      kind: "private",
      hint: "private",
      location: "owner configuration (kept in place, never copied)",
      configFiles: [
        `${HOME_OMO}/omo.jsonc`,
        `${HOME_OMO}/config.jsonc`,
        `${HOME_OMO}/native-profile-selection.json`,
        `${HOME_OMO}/memory-model-selection.json`,
        `${AGENT}/settings.json`,
        `${AGENT}/models.json`,
        `${AGENT}/models.yml`,
        `${AGENT}/models-store.json`,
        `${AGENT}/native-profile-selection.json`,
        `${AGENT}/mcp.json`,
        `${AGENT}/trust.json`,
      ],
      manual: [
        "compare model, provider, thinking, profile and role selections with the pre-update inventory by safe per-field identities",
      ],
      installed: [],
    },
    {
      name: "stable-500-launcher",
      kind: "launcher",
      hint: "tracked",
      location: "custom-layer/stable-500-launcher",
      repoPath: ORCH,
      // capturedExpected is the historical R27 capture set, unchanged. installed[] now
      // carries the observed memory-rollback-5.1.193-r1 (R32) baseline for the active
      // omo.cmd plus the measured r32 entry/gate/manifest; the r27/r1/prc-r2 rows
      // remain retained historical checks.
      // Refreshing the captures is a separate authorized write.
      captured: ["omo.cmd", "omo-memory-selector-entry-r27.mjs", "manifest.json", "README.md"],
      capturedExpected: {
        "omo.cmd": "a39a6cf78f703d82b7e128b10de97ffd621d8eb9c512b5d42294208fe3104cdd",
        "omo-memory-selector-entry-r27.mjs": "d5ca3a0c3640a15a99c4552aeeb6377e931580d639f4d0c6816539312d23f380",
        "manifest.json": "09ff35c12734f4db7540a595b84eacc63cefe7ad27436f151de312450a082d14",
      },
      installed: [
        { path: `${LANE}/omo.cmd`, expected: "a1f959561cb1a7f7ae2c2309aa2578321108c1b0b9d96c0654ded13734084ae9" },
        { path: `${LANE}/staging/memory-rollback-5.1.193-r1/entry-r32.mjs`, expected: "38934198e047378ebe292c13f9630337b703aa43193e372439a0e587ce0d5846" },
        { path: `${LANE}/staging/memory-rollback-5.1.193-r1/gate.mjs`, expected: "1c8ebe1f6ab688be96374e074cb46916bfc42f07941572b518c7fafe211c16fe" },
        { path: `${LANE}/staging/memory-rollback-5.1.193-r1/manifest.json`, expected: "1f993556f49a641108cfb9a4667fed2ca0043822f3b9647854174331f2a19f78" },
        { path: `${LANE}/staging/omo-memory-selector-entry-r27.mjs`, expected: "d5ca3a0c3640a15a99c4552aeeb6377e931580d639f4d0c6816539312d23f380" },
        { path: `${LANE}/staging/memory-rollback-5.1.81-r1/gate.mjs`, expected: "b9c2f4f3e2d63d0329f10df71d0834652f01367949635915df34f7b834218d54" },
        { path: `${LANE}/staging/memory-rollback-5.1.81-r1/manifest.json`, expected: "09ff35c12734f4db7540a595b84eacc63cefe7ad27436f151de312450a082d14" },
        { path: `${LANE}/staging/memory-rollback-5.1.81-prc-r2/entry-prc-r1.mjs`, expected: "88593934f5c45e5eca947361e7eb8a6f8cc672bc5e6fbf3aed45ea29a0de88b0" },
        { path: `${LANE}/staging/memory-rollback-5.1.81-prc-r2/gate.mjs`, expected: "b9c2f4f3e2d63d0329f10df71d0834652f01367949635915df34f7b834218d54" },
        { path: `${LANE}/staging/memory-rollback-5.1.81-prc-r2/manifest.json`, expected: "28ef4270dcb05f66008298d07652dc324ca2eac17b5f53f3408d5bad63f38320" },
        { path: `${AGENT}/plan-review-convergence/plan-bundle.mjs`, expected: "53c35bfa6ecf73d6fb1dd07bc26e60d9fa3b5c0a904a7e2ac9b56a9a1820fb20" },
        { path: `${AGENT}/plan-review-convergence/state.mjs`, expected: "8dfd0b858b173260f4f34ac2c149157eed62b392a1aa79d893c8f7cf18354656" },
        { path: `${AGENT}/plan-review-convergence/extension.mjs`, expected: "1106189454b278c8f0bb8fb3c0c22aad0f0dc5490e2c0637e12dc3271b90b2d7" },
        { path: `${AGENT}/plan-review-convergence/owner-resume.mjs`, expected: "b4caab65f3e7c26f34357990cefb7a7afb2479dba3c5e0abcff64fa4aa479c7a" },
        { path: `${AGENT}/plan-review-convergence/handoff.mjs`, expected: "c25aede90adc9866526b3c89cd643f400b903a27d348f164d1fd6e563133e80c" },
        { path: `${AGENT}/plan-review-convergence/round-prompt.mjs`, expected: "3c49c470d2869ff3023709fb44ef6789c440626fa5694890060af2f1753c6ce2" },
        { path: `${AGENT}/plan-review-convergence/workflow-contract.md`, expected: "b4199774c62108e1bb8aee4c255f91fbdcc76f94039c7016978ca2f41859d6e6" },
        { path: `${AGENT}/plan-review-convergence/test/gate-round-inject.test.mjs`, expected: "12df4715876155c100b3c809ca5ddd35ec6a11ab6267ee034245d75d614c0625" },
        { path: `${AGENT}/plan-review-convergence/test/manual-stop-resume.test.mjs`, expected: "bb453ee8ab4ae528f10b65eb27b045b2212b59b3a0e39fba09db7fed72844672" },
        { path: `${AGENT}/plan-review-convergence/test/child-read-multichunk.test.mjs`, expected: "c54550370e948ba81476570e9153cbd006d20c2e19f893a78034c622a44c0036" },
      ],
      pins: [
        { label: "omo.cmd", file: `${LANE}/omo.cmd`, omo: /omo-ai ([0-9]+(?:\.[0-9]+)*)/, senpi: /senpi ([0-9]+(?:\.[0-9]+)*(?:-[0-9]+)?)/ },
        { label: "reentry", file: `${LANE}/staging/memory-rollback-5.1.193-r1/entry-r32.mjs`, omo: /^const PINNED_OMO = "([^"]+)"/m, senpi: /^const PINNED_SENPI = "([^"]+)"/m },
        { label: "manifest", file: `${LANE}/staging/memory-rollback-5.1.193-r1/manifest.json`, json: true },
      ],
      pinRoots: {
        omo: `${LANE}/staging/memory-rollback-5.1.193-r1/package`,
        senpi: `${LANE}/staging/memory-rollback-5.1.193-r1/senpi-patched`,
        overlay: `${LANE}/staging/memory-rollback-5.1.193-r1/package`,
      },
      manual: ["after an approved update, launch probes through omo.cmd and the reentry select the intended home and plugin"],
    },
    {
      name: "pr-watch-script",
      kind: "tool",
      hint: "tracked",
      location: "scripts/pr-watch.mjs",
      repoPath: ORCH,
      sourceBlobs: [{ path: "scripts/pr-watch.mjs", expected: "a0e54106076801cf01cb097c63ac4a03a7de72b236d6acbf25de699bbeb271ef" }],
      installed: [{ path: PR_WATCH, expected: "873db7565bec4f4e3cefe20f45609ab10aee20afcb45da397c50545fffd6e4bd" }],
      manual: [
        "the published copy is a sanitized port (machine paths replaced); its behaviour has not been compared with the copy the omo-check skill runs",
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// Row evaluation

function evaluateRow(row, opts) {
  const out = {
    name: row.name,
    kind: row.kind || "patch",
    location: row.location,
    state: classifyState({ hint: row.hint }),
    repo: null,
    installed: [],
    extras: row.kind ? [`kind=${row.kind}`] : [],
    sourceCheck: "ok",
    unverified: [...(row.unverified || [])],
    manual: [...(row.manual || [])],
  };

  if (row.repoPath) {
    const rs = readRepoState(row.repoPath);
    out.repo = rs;
    out.state = classifyState({
      hint: row.hint,
      upstream: rs.upstream,
      ahead: rs.ahead,
    });
  }

  const sourceStatuses = [];

  for (const blob of row.sourceBlobs || []) {
    const result = checkBlob(row.repoPath, blob.path, blob.expected);
    sourceStatuses.push(result.status);
    if (opts.verbose) {
      out.extras.push(`blob:${blob.path}=${result.status}`);
    }
  }

  for (const relPath of row.trackedFiles || []) {
    try {
      git(["cat-file", "-e", `HEAD:${relPath}`], { cwd: row.repoPath });
      sourceStatuses.push("ok");
      if (opts.verbose) out.extras.push(`tracked:${relPath}=ok`);
    } catch {
      sourceStatuses.push("missing");
      if (opts.verbose) out.extras.push(`tracked:${relPath}=missing`);
    }
  }

  for (const text of row.sourceText || []) {
    try {
      const content = fs.readFileSync(`${row.repoPath}/${text.path}`, "utf8");
      const ok = content.includes(text.contains);
      sourceStatuses.push(ok ? "ok" : "drift");
      if (opts.verbose) out.extras.push(`text:${text.path}=${ok ? "ok" : "drift"}`);
    } catch {
      sourceStatuses.push("missing");
      if (opts.verbose) out.extras.push(`text:${text.path}=missing`);
    }
  }

  for (const check of row.worktreeChecks || []) {
    const result = checkWorktree(check.path, check.expected);
    sourceStatuses.push(result.status);
    if (opts.verbose) out.extras.push(`worktree:${path.basename(check.path)}=${result.status}`);
  }

  for (const file of row.captured || []) {
    const filePath = `${HERE}/${path.basename(row.location)}/${file}`;
    try {
      const stat = fs.statSync(filePath);
      const expected = row.capturedExpected?.[file];
      if (expected && sha256File(filePath) !== expected) {
        sourceStatuses.push("drift");
        if (opts.verbose) out.extras.push(`captured:${file}=drift`);
      } else if (stat.size === 0) {
        sourceStatuses.push("missing");
        if (opts.verbose) out.extras.push(`captured:${file}=empty`);
      } else {
        sourceStatuses.push("ok");
        if (opts.verbose) out.extras.push(`captured:${file}=ok`);
      }
    } catch {
      sourceStatuses.push("missing");
      if (opts.verbose) out.extras.push(`captured:${file}=missing`);
    }
  }

  for (const file of row.sourceFiles || []) {
    const ok = fs.existsSync(file);
    sourceStatuses.push(ok ? "ok" : "missing");
    if (opts.verbose) out.extras.push(`source:${path.basename(file)}=${ok ? "ok" : "missing"}`);
  }

  // Rows compare HEAD blobs; uncommitted edits under the row's source mean the next
  // version of the source is not preserved yet.
  if (row.repoPath && out.repo && !out.repo.error) {
    const paths = rowSourcePaths(row);
    if (paths.length) {
      try {
        const changed = git(["status", "--porcelain", "--untracked-files=all", "--", ...paths], { cwd: row.repoPath })
          .split(/\r?\n/)
          .filter(Boolean);
        if (changed.length) {
          out.extras.push(`worktree=modified(${changed.length})`);
          out.unverified.push(`${changed.length} uncommitted source change(s) under ${paths.join(", ")}`);
        }
      } catch {
        sourceStatuses.push("error");
      }
    }
  }

  out.sourceCheck = sourceStatuses.length ? aggregate(sourceStatuses) : "ok";

  for (const file of row.installed || []) {
    out.installed.push(checkInstalled(file.path, file.expected));
  }

  if (row.integration) checkIntegration(row, opts, out);

  if (row.tree) {
    let actual = null;
    try {
      actual = treeHash(row.tree.path);
    } catch {
      // reported as missing
    }
    out.installed.push({
      status: !actual ? "missing" : actual.hash === row.tree.expected ? "ok" : "drift",
      label: `${row.tree.path} (tree)`,
      actual: actual ? `${actual.hash} (${actual.files} files)` : null,
      expected: row.tree.expected,
    });
  }

  if (row.overlayBuild && Array.isArray(row.trees)) {
    const tmpBuilt = fs.mkdtempSync(path.join(os.tmpdir(), `check-patches-overlay-${row.name}-`));
    try {
      const buildRes = spawnSync(process.execPath, [row.overlayBuild.script, "--build", tmpBuilt, "--json"], {
        encoding: "utf8",
        timeout: 60000,
        windowsHide: true,
      });
      if (buildRes.status !== 0) {
        out.installed.push({
          status: "drift",
          label: `${row.name} (overlay build)`,
          actual: (buildRes.stderr || buildRes.stdout || `exit ${buildRes.status}`).trim(),
          expected: "overlay --build exit 0",
        });
      } else {
        for (const tree of row.trees) {
          const skillName = tree.skill || tree.label;
          out.installed.push(...checkTreePair({
            ...tree,
            src: tree.src || path.join(tmpBuilt, skillName),
            dst: tree.dst || path.join(opts.agentDir, "skills", skillName),
          }));
        }
      }
    } finally {
      fs.rmSync(tmpBuilt, { recursive: true, force: true });
    }
  } else if (Array.isArray(row.trees)) {
    for (const tree of row.trees) {
      out.installed.push(...checkTreePair(tree));
    }
  }

  for (const file of row.configFiles || []) out.installed.push(checkConfigFile(file));

  if (row.pins) {
    const pins = checkPins(row.pins, opts, row.pinRoots);
    out.installed.push(pins);
    out.extras.push(`pins=${pins.status === "ok" ? pins.actual.replace(/ /g, ",") : "mismatch"}`);
  }

  if (out.manual.length) out.extras.push(`manual=${out.manual.length}`);

  if (row.omoPatch) {
    for (const [tag, root] of [["overlay", OVERLAY], ["global", GLOBAL_OMO]]) {
      const patch = runJsonLine(process.execPath,
        [`${HERE}/plan-review-unlock/patch.mjs`, "--omo-root", root, "--check"], "CHECK");
      const probe = runJsonLine(process.execPath,
        [`${HERE}/plan-review-unlock/probe.mjs`, "--omo-root", root], "PROBE");
      const patched = patch.supported === true &&
        Object.values(patch.files || {}).length === 1 &&
        Object.values(patch.files).every((file) => file.state === "patched");
      const fixed = probe.verdict === "defect-absent";
      out.extras.push(`plan-gate[${tag}]=${probe.error || probe.verdict || "unknown"}`);
      out.installed.push({
        status: patched && fixed ? "ok" : "drift",
        label: `plan-review-unlock:${tag}`,
        actual: patch.error || JSON.stringify(patch.files || {}),
        expected: "patched; explicit review after execution allowed",
      });
    }
  }

  // A mod that gates itself on qualified senpi versions is dormant on an unlisted version.
  if (row.qualified) {
    const installedSenpi = readVersion(SENPI);
    let versions = [];
    try {
      versions = Object.keys(JSON.parse(fs.readFileSync(row.qualified, "utf8")).versions ?? {});
    } catch {
      // reported below as not qualified
    }
    out.extras.push(`qualified=${versions.join(",") || "none"}`);
    if (!installedSenpi || !versions.includes(installedSenpi)) {
      out.unverified.push(`qualified.json does not list the installed senpi ${installedSenpi ?? "(unreadable)"}; the mod is dormant until requalified`);
    }
  }

  if (row.name === "task-record-publish-retry" && out.installed[0]) {
    const actual = out.installed[0].actual;
    out.extras.push(
      actual === "89a2218f03f0cc16389af5d54112f73428edd98f34083f75b0ec7b28eecdb08d"
        ? "installed-version=D9-breaker-per-record"
        : actual === "e7e232d846224ec27703f0b013e4ff7d59076c4ae1d307efa178148acb9631a9"
        ? "installed-version=D9-breaker-global"
        : actual === "4000be68adc43821153f3555b29433bd96a11d9fa328c6ff19fa0e3dc0f5a1a5"
        ? "installed-version=D9-no-breaker"
        : actual === "6264d44e49cae147569237ba5e200a8f41c7ab517cda03b64f8f7839e72cd2c7"
          ? "installed-version=old-HEAD"
          : "installed-version=other",
    );
  }

  if (row.senpiPatch) {
    const { dir, backupSuffix, files } = row.senpiPatch;
    const patchScript = `${HERE}/${dir}/patch.mjs`;
    const probeScript = `${HERE}/${dir}/probe.mjs`;
    const roots = [
      { tag: "install", root: opts.senpiRoot, live: false },
      ...runtimeRoots(opts.agentDir).map((root) => ({ tag: `runtime:${path.basename(root).slice(0, 8)}`, root, live: true })),
    ];
    for (const { tag, root, live } of roots) {
      const check = runJsonLine(process.execPath, [patchScript, "--senpi-root", root, "--check"], "CHECK");
      const summary = check.error ? `error(${check.error})` : check.files ? summarizePatchCheck(check) : "unknown";
      out.extras.push(`patch-check[${tag}]=${summary}`);

      const probe = runJsonLine(process.execPath, [probeScript, "--senpi-root", root], "PROBE");
      out.extras.push(`probe[${tag}]=${probe.error ? `error(${probe.error})` : probe.verdict}`);

      if (files.some((rel) => fs.existsSync(`${root}/${rel}${backupSuffix}`))) {
        const fromBackups = runJsonLine(process.execPath, [probeScript, "--senpi-root", root, "--from-backups"], "PROBE");
        out.extras.push(`probe-backups[${tag}]=${fromBackups.error ? `error(${fromBackups.error})` : fromBackups.verdict}`);
      }

      // The install only has to be recognized (pristine or patched). A runtime snapshot is
      // what sessions execute, so it must be patched for the fix to be live.
      const recognized = !check.error && check.files && Object.values(check.files).every((f) => f.state === "pristine" || f.state === "patched");
      const ok = live ? recognized && summary === "patched" : recognized;
      out.installed.push({
        status: ok ? "ok" : "drift",
        label: `${row.name}:${tag}`,
        actual: check.error ? check.error : summary,
        expected: live ? "patched" : "pristine|patched",
      });
    }
  }

  if (row.behavior) {
    const pushVerdict = (verdict) => {
      out.extras.push(`maintenance=${verdict.verdict}`);
      out.installed.push({
        status: verdict.verdict === "candidate-pass" ? "ok" : "drift",
        label: "behavior:stock-vs-candidate",
        actual: verdict.verdict,
        expected: "candidate-pass",
      });
      if (opts.verbose) out.extras.push(`behavior=${JSON.stringify(verdict.inputs)}`);
      if (verdict.verdict !== "candidate-pass") {
        out.unverified.push(`maintenance verdict ${verdict.verdict}: ${JSON.stringify(verdict.inputs)}`);
      }
    };
    if (!opts.behavior && !opts.behaviorEvidence) {
      out.unverified.push("behavior parity not run: pass --behavior to replay stock and candidate in isolation, or --behavior-evidence <dir> for recorded real reports");
    } else {
      try {
        let verdict;
        if (opts.behaviorEvidence) {
          const evidenceDir = opts.behaviorEvidence;
          const stockName = ["case-stock-second-review.json", "case-all-stock.json", "case-boundary-stock-replay.json"]
            .find((name) => fs.existsSync(path.join(evidenceDir, name)));
          if (!stockName) throw new Error(`behavior evidence missing: stock report in ${evidenceDir}`);
          const stockReport = JSON.parse(fs.readFileSync(path.join(evidenceDir, stockName), "utf8"));
          const allPath = path.join(evidenceDir, "case-all.json");
          let candidateReport;
          if (fs.existsSync(allPath)) {
            candidateReport = JSON.parse(fs.readFileSync(allPath, "utf8"));
            const freshResume = path.join(evidenceDir, "case-native-resume.json");
            if (fs.existsSync(freshResume)) {
              const fresh = JSON.parse(fs.readFileSync(freshResume, "utf8"));
              const index = candidateReport.scenarios.findIndex((scenario) => scenario.caseId === "native-resume");
              if (index >= 0 && fresh.scenarios?.[0]) {
                candidateReport.scenarios[index] = fresh.scenarios[0];
                candidateReport.ok = candidateReport.scenarios.every((scenario) => scenario.state === scenario.expectedState);
              }
            }
          } else {
            const scenarios = [];
            let boundaryDetail = null;
            let ownerTranscript = null;
            for (const name of fs.readdirSync(evidenceDir)
              .filter((file) => /^case-.*\.json$/.test(file))
              .filter((file) => !file.startsWith("case-stock-") && file !== "case-boundary-stock-replay.json")) {
              const report = JSON.parse(fs.readFileSync(path.join(evidenceDir, name), "utf8"));
              scenarios.push(...(report.scenarios || []));
              boundaryDetail ??= report.boundaryDetail;
              ownerTranscript ??= report.ownerTranscript;
            }
            candidateReport = {
              schema: "plan-review-convergence/probe/v2",
              variant: "candidate",
              ok: scenarios.every((scenario) => scenario.state === scenario.expectedState),
              boundary: boundaryDetail?.state,
              boundaryDetail,
              ownerTranscript,
              scenarios,
            };
          }
          verdict = maintenanceFromReports({
            stockReport,
            candidateReport,
            boundary: candidateReport.boundaryDetail,
          });
        } else {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), `check-patches-${row.name}-`));
          try {
            const stockOut = path.join(dir, "stock.json");
            const stockReport = runProbeReport(process.execPath, [
              row.behavior.probe,
              "--variant", "stock",
              "--case", "all",
              "--out", stockOut,
            ], stockOut);
            const candidateCases = [
              "native-single-review",
              "native-batch-review",
              "native-auto-progress",
              "native-no-progress",
              "native-resume",
              "native-delegation-handoff",
              "probe-forged-records",
              "probe-forged-handoff",
              "candidate-second-review",
              "native-ledger-deleted",
            ];
            const scenarios = [];
            let boundaryDetail = null;
            let ownerTranscript = null;
            for (const caseId of candidateCases) {
              const candidateOut = path.join(dir, `candidate-${caseId}.json`);
              const report = runProbeReport(process.execPath, [
                row.behavior.probe,
                "--variant", "candidate",
                "--case", caseId,
                "--out", candidateOut,
              ], candidateOut);
              scenarios.push(...report.scenarios);
              boundaryDetail ??= report.boundaryDetail;
              ownerTranscript ??= report.ownerTranscript;
            }
            const candidateReport = {
              schema: "plan-review-convergence/probe/v2",
              variant: "candidate",
              ok: scenarios.every((scenario) => scenario.state === scenario.expectedState),
              boundary: boundaryDetail?.state,
              boundaryDetail,
              ownerTranscript,
              scenarios,
            };
            verdict = maintenanceFromReports({
              stockReport,
              candidateReport,
              boundary: candidateReport.boundaryDetail,
            });
          } finally {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        }
        pushVerdict(verdict);
      } catch (error) {
        out.installed.push({
          status: "drift",
          label: "behavior:stock-vs-candidate",
          actual: error.message,
          expected: "candidate-pass",
        });
      }
    }
  }

  out.status = aggregate([out.sourceCheck, ...out.installed.map((item) => item.status)]);
  return out;
}

function summarizePatchCheck(check) {
  const states = Object.values(check.files || {}).map((f) => f.state);
  if (!states.length) return "unknown";
  if (check.version === "unsupported") return "unsupported";
  if (states.every((s) => s === "patched")) return "patched";
  if (states.every((s) => s === "pristine")) return "pristine";
  if (states.every((s) => s === "pristine" || s === "patched")) return "partial";
  return "unknown";
}

// ---------------------------------------------------------------------------
// CLI

function loadCandidateConfig(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (Array.isArray(raw)) return { rows: raw, replace: false, ledgerPath: null };
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.rows)) {
    throw new Error(`candidate rows file must be an array or { rows: [...] }: ${filePath}`);
  }
  return {
    rows: raw.rows,
    replace: Boolean(raw.replace),
    ledgerPath: typeof raw.ledgerPath === "string" ? raw.ledgerPath : null,
  };
}

function parseArgs(argv) {
  const opts = {
    only: null,
    verbose: false,
    strict: false,
    json: false,
    behavior: false,
    behaviorEvidence: null,
    senpiRoot: SENPI,
    agentDir: process.env.OMO_CHECK_AGENT_DIR || AGENT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--only") opts.only = argv[++i];
    else if (arg === "--verbose" || arg === "-v") opts.verbose = true;
    else if (arg === "--senpi-root") opts.senpiRoot = argv[++i];
    else if (arg === "--strict") opts.strict = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--behavior") opts.behavior = true;
    else if (arg === "--behavior-evidence") opts.behaviorEvidence = argv[++i];
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(`check-patches: ${error.message}`);
    return 2;
  }

  if (opts.help) {
    console.log(
      "usage: node custom-layer/check-patches.mjs [--only <name>] [--senpi-root <dir>] [--verbose] [--strict] [--json] [--behavior] [--behavior-evidence <dir>]",
    );
    return 0;
  }

  let rows = makeRows();
  let ledgerPath = LEDGER;
  const candidateFile = process.env.OMO_CHECK_CANDIDATE_ROWS_FILE;
  if (candidateFile) {
    let candidate;
    try {
      candidate = loadCandidateConfig(candidateFile);
    } catch (error) {
      console.error(`check-patches: ${error.message}`);
      return 2;
    }
    rows = candidate.replace ? candidate.rows : [...rows, ...candidate.rows];
    if (candidate.ledgerPath) ledgerPath = candidate.ledgerPath;
  }
  const selected = opts.only ? rows.filter((row) => row.name === opts.only) : rows;
  if (opts.only && selected.length === 0) {
    console.error(`check-patches: unknown row '${opts.only}'. Known rows: ${rows.map((r) => r.name).join(", ")}`);
    return 2;
  }

  const results = [];
  for (const row of selected) {
    try {
      results.push(evaluateRow(row, opts));
    } catch (error) {
      results.push({
        name: row.name,
        location: row.location,
        state: row.hint || "local-commit",
        status: "error",
        repo: row.repoPath ? readRepoState(row.repoPath) : null,
        installed: [{ status: "error", label: row.name, actual: error.message, expected: "-" }],
        extras: [`error=${error.message.replace(/\s+/g, " ")}`],
        sourceCheck: "error",
      });
    }
  }

  const count = (state) => results.filter((r) => r.state === state).length;
  const summary = {
    patches: results.length,
    tracked: count("tracked"),
    localCommit: count("local-commit"),
    private: count("private"),
    external: count("external"),
    drift: results.filter(
      (r) => r.sourceCheck !== "ok" || aggregate(r.installed.map((f) => f.status)) !== "ok",
    ).length,
    manual: results.reduce((n, r) => n + (r.manual?.length || 0), 0),
  };

  // Ledger and discovery are whole-inventory checks; an --only run cannot pass them.
  const gate = opts.strict || opts.json;
  const ledger = gate && !opts.only ? readLedger(rows, ledgerPath) : null;
  const discovery = gate && !opts.only ? discoverActive(opts.agentDir, rows) : null;
  const verdict = strictVerdict({ results, ledger, discovery, partial: Boolean(opts.only) });

  if (opts.json) {
    const doc = {
      schema: "omo-check-patches/1",
      checkedAt: new Date().toISOString(),
      options: { only: opts.only, strict: opts.strict, agentDir: opts.agentDir, senpiRoot: opts.senpiRoot },
      scope: SCOPE,
      summary,
      rows: results,
      ledger,
      discovery,
      verdict,
    };
    console.log(JSON.stringify(doc, null, 2));
    return opts.strict ? verdict.exitCode : 0;
  }

  for (const result of results) console.log(formatRow(result));
  console.log(
    `SUMMARY patches=${summary.patches} tracked=${summary.tracked} local-commit=${summary.localCommit} untracked=0 ` +
      `drift=${summary.drift} private=${summary.private} external=${summary.external} manual=${summary.manual}`,
  );
  if (!opts.strict) return 0;

  if (ledger) {
    console.log(
      ledger.error
        ? `LEDGER error=${ledger.error}`
        : `LEDGER rows=${ledger.ids.length} missing-from-checker=${ledger.missingFromChecker.length} ` +
            `missing-from-ledger=${ledger.missingFromLedger.length} state-mismatch=${ledger.stateMismatch.length}`,
    );
  }
  if (discovery) {
    console.log(
      `DISCOVERY entries=${discovery.entries.length} unledgered=${discovery.unledgered.length} ` +
        `missing=${discovery.missing.length} host-shims=${discovery.hostShims.length} inert=${discovery.inert.length} ` +
        `errors=${discovery.errors.length}`,
    );
  }
  for (const line of verdict.failures) console.log(`FAIL ${line}`);
  for (const line of verdict.unverified) console.log(`UNVERIFIED ${line}`);
  for (const line of verdict.warnings) console.log(`WARN ${line}`);
  console.log(`SCOPE ${SCOPE}`);
  console.log(
    `STRICT verdict=${verdict.verdict} exit=${verdict.exitCode} failures=${verdict.failures.length} ` +
      `unverified=${verdict.unverified.length} warnings=${verdict.warnings.length}`,
  );
  return verdict.exitCode;
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invoked && invoked === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
