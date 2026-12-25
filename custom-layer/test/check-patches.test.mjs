// Unit tests for the ledger checker's pure parts. No installed file or repository is
// modified; temp files live under os.tmpdir() and are removed by the test.
//
//   node --test custom-layer/test/check-patches.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EDITS, transformText } from "../plan-review-unlock/patch.mjs";
import {
  EDITS as OWNED_WORK_EDITS,
  transformText as transformOwnedWorkText,
} from "../task-owned-work-reclaim-guard/patch.mjs";
import {
  STATES,
  aggregate,
  checkInstalled,
  classifyState,
  compareLedger,
  discoverActive,
  formatRow,
  gitBlobId,
  makeRows,
  parseLedger,
  parseRevCount,
  pinConsistency,
  runtimeRoots,
  sha256File,
  strictVerdict,
  treeHash,
} from "../check-patches.mjs";

const CHECKER = fileURLToPath(new URL("../check-patches.mjs", import.meta.url));
const LEDGER_FILE = fileURLToPath(new URL("../PATCHES.md", import.meta.url));

test("parseRevCount reads behind/ahead from rev-list --left-right --count", () => {
  assert.deepEqual(parseRevCount("0\t3"), { behind: 0, ahead: 3 });
  assert.deepEqual(parseRevCount(" 2   0 \n"), { behind: 2, ahead: 0 });
  assert.equal(parseRevCount(""), null);
  assert.equal(parseRevCount("not a count"), null);
});

test("classifyState never returns untracked", () => {
  assert.equal(classifyState({ hint: "local-commit", upstream: "origin/main", ahead: 0 }), "local-commit");
  assert.equal(classifyState({ hint: "tracked", upstream: null, ahead: null }), "local-commit");
  assert.equal(classifyState({ hint: "tracked", upstream: "origin/main", ahead: 2 }), "local-commit");
  assert.equal(classifyState({ hint: "tracked", upstream: "origin/main", ahead: 0 }), "tracked");
  // A dirty worktree is reported separately and does not change the source state.
  assert.equal(classifyState({ hint: "tracked", upstream: "origin/main", ahead: 0, dirty: true }), "tracked");
});

test("aggregate reports missing before drift", () => {
  assert.equal(aggregate([]), "ok");
  assert.equal(aggregate(["ok", "ok"]), "ok");
  assert.equal(aggregate(["ok", "drift"]), "drift");
  assert.equal(aggregate(["drift", "missing"]), "missing");
  assert.equal(aggregate(["ok", null]), "ok");
});

test("sha256File hashes bytes and checkInstalled classifies ok/drift/missing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-patches-test-"));
  try {
    const file = path.join(dir, "a.js");
    fs.writeFileSync(file, "export default 1;\n");
    const good = sha256File(file);

    assert.equal(good, "96909e1dce85ca534fd8881f6c8369a8a87e06df5a4bf81ef44a72db195b0704");
    assert.equal(checkInstalled(file, good).status, "ok");
    assert.equal(checkInstalled(file, ["0".repeat(64), good]).status, "ok");
    assert.equal(checkInstalled(file, "0".repeat(64)).status, "drift");
    assert.equal(checkInstalled(path.join(dir, "missing.js"), good).status, "missing");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every checker row is a PATCHES.md row and back, with the same state", () => {
  const rows = makeRows();
  assert.equal(new Set(rows.map((r) => r.name)).size, rows.length);
  for (const row of rows) {
    assert.ok(row.location && row.location.length > 0, `${row.name} lacks a location`);
    assert.ok(STATES.includes(row.hint), `${row.name} has an invalid hint`);
    assert.ok(Array.isArray(row.installed), `${row.name} lacks an installed list`);
  }
  const diff = compareLedger(parseLedger(fs.readFileSync(LEDGER_FILE, "utf8")), rows);
  assert.equal(diff.ids.length, rows.length);
  assert.deepEqual(diff.duplicates, []);
  assert.deepEqual(diff.missingFromChecker, []);
  assert.deepEqual(diff.missingFromLedger, []);
  assert.deepEqual(diff.stateMismatch, []);
});

test("parseLedger reads only tables headed by `name` and skips separators", () => {
  const text = [
    "| entry | reason |",
    "| --- | --- |",
    "| not-a-row | other table |",
    "",
    "| name | target | state | check |",
    "| --- | :---: | --- | --- |",
    "| `alpha` | a | tracked | x |",
    "| beta | b<br>c | local-commit | y |",
    "text between tables",
    "| name | state |",
    "|---|---|",
    "| gamma | private |",
  ].join("\r\n");
  assert.deepEqual(parseLedger(text), [
    { id: "alpha", state: "tracked" },
    { id: "beta", state: "local-commit" },
    { id: "gamma", state: "private" },
  ]);
  assert.deepEqual(parseLedger("no table"), []);
});

test("compareLedger reports both directions, duplicates and state disagreements", () => {
  const diff = compareLedger(
    [
      { id: "a", state: "tracked" },
      { id: "b", state: "tracked" },
      { id: "b", state: "tracked" },
      { id: "only-ledger", state: "tracked" },
    ],
    [
      { name: "a", hint: "tracked" },
      { name: "b", hint: "local-commit" },
      { name: "only-checker", hint: "tracked" },
    ],
  );
  assert.deepEqual(diff.duplicates, ["b"]);
  assert.deepEqual(diff.missingFromChecker, ["only-ledger"]);
  assert.deepEqual(diff.missingFromLedger, ["only-checker"]);
  assert.deepEqual(diff.stateMismatch, [{ id: "b", ledger: "tracked", checker: "local-commit" }]);
});

test("classifyState keeps private and external rows out of the repository states", () => {
  assert.equal(classifyState({ hint: "private" }), "private");
  assert.equal(classifyState({ hint: "external", upstream: "origin/main", ahead: 0 }), "external");
});

test("classifyState reports a retired row as retired", () => {
  assert.ok(STATES.includes("retired"));
  assert.equal(classifyState({ hint: "retired", upstream: "origin/main", ahead: 0 }), "retired");
});

test("strictVerdict: failures win, anything unverified is incomplete, only a clean full run passes", () => {
  const okRow = { name: "a", state: "tracked", sourceCheck: "ok", installed: [{ status: "ok", label: "f" }] };
  const ledger = { ids: ["a"], duplicates: [], missingFromChecker: [], missingFromLedger: [], stateMismatch: [] };
  const discovery = { entries: [], unledgered: [], missing: [], hostShims: [], inert: [], errors: [] };

  const pass = strictVerdict({ results: [okRow], ledger, discovery });
  assert.equal(pass.verdict, "pass");
  assert.equal(pass.exitCode, 0);

  const dirty = strictVerdict({
    results: [{ ...okRow, repo: { name: "r", path: "/r", dirty: true } }],
    ledger,
    discovery,
  });
  assert.equal(dirty.verdict, "pass");
  assert.equal(dirty.warnings.length, 1);

  for (const results of [
    [{ ...okRow, state: "local-commit" }],
    [{ ...okRow, manual: ["look at the page"] }],
    [{ ...okRow, unverified: ["origin not recorded"] }],
  ]) {
    const verdict = strictVerdict({ results, ledger, discovery });
    assert.equal(verdict.verdict, "incomplete");
    assert.equal(verdict.exitCode, 3);
  }
  assert.equal(strictVerdict({ results: [okRow], partial: true }).exitCode, 3);
  assert.equal(strictVerdict({ results: [okRow], ledger }).verdict, "incomplete");

  const failing = [
    { results: [{ ...okRow, sourceCheck: "drift" }], ledger, discovery },
    { results: [{ ...okRow, installed: [{ status: "missing", label: "f" }] }], ledger, discovery },
    { results: [okRow], ledger: { ...ledger, missingFromChecker: ["x"] }, discovery },
    { results: [okRow], ledger: { ...ledger, missingFromLedger: ["x"] }, discovery },
    { results: [okRow], ledger: { ...ledger, stateMismatch: [{ id: "a", ledger: "tracked", checker: "private" }] }, discovery },
    { results: [okRow], ledger: { error: "no ledger table in PATCHES.md" }, discovery },
    { results: [okRow], ledger, discovery: { ...discovery, unledgered: ["/x.js"] } },
    { results: [okRow], ledger, discovery: { ...discovery, missing: ["/gone"] } },
    { results: [{ ...okRow, state: "local-commit", manual: ["m"] }], ledger, discovery: { ...discovery, errors: ["e"] } },
  ];
  for (const input of failing) {
    const verdict = strictVerdict(input);
    assert.equal(verdict.verdict, "fail", JSON.stringify(input));
    assert.equal(verdict.exitCode, 1);
  }
});

test("discoverActive matches extension files, extension dirs and settings paths to ledger rows", () => {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), "check-discover-"));
  try {
    const ext = path.join(agent, "extensions");
    fs.mkdirSync(path.join(ext, "goal", "no-session"), { recursive: true });
    fs.mkdirSync(path.join(ext, "pkgdir"), { recursive: true });
    fs.writeFileSync(path.join(ext, "pkgdir", "index.ts"), "export default () => {};\n");
    const shim = (target) =>
      `// Generated by OmO. Delete this file to stop loading the default global extension.\n` +
      `export { default } from "file:///C:/x/node_modules/@code-yeongyu/senpi/dist/core/extensions/builtin/${target}.js";\n`;
    fs.writeFileSync(path.join(ext, "diff.js"), shim("diff"));
    fs.writeFileSync(path.join(ext, "tps.js"), shim("files")); // shim text, wrong builtin
    fs.writeFileSync(path.join(ext, "owned.js"), "export default () => {};\n");
    fs.writeFileSync(path.join(ext, "stray.ts"), "export default () => {};\n");
    fs.writeFileSync(path.join(ext, "notes.md"), "not an extension\n");
    const ownedPkg = path.join(agent, "owned-pkg");
    fs.mkdirSync(ownedPkg);
    fs.writeFileSync(
      path.join(agent, "settings.json"),
      JSON.stringify({ packages: [ownedPkg, path.join(agent, "gone-pkg")], extensions: ["npm:some-extension"] }),
    );
    const rows = [
      { name: "owned", discover: [path.join(ext, "owned.js"), ownedPkg.replace(/\\/g, "/").toUpperCase()] },
    ];
    const found = discoverActive(agent, rows);
    assert.deepEqual(found.hostShims, [path.join(ext, "diff.js")]);
    assert.deepEqual(found.inert, [path.join(ext, "goal")]);
    assert.deepEqual(found.unledgered.sort(), [
      "npm:some-extension",
      path.join(agent, "gone-pkg"),
      path.join(ext, "pkgdir"),
      path.join(ext, "stray.ts"),
      path.join(ext, "tps.js"),
    ].sort());
    assert.deepEqual(found.missing, [path.join(agent, "gone-pkg")]);
    assert.deepEqual(found.errors, []);
    assert.equal(found.entries.filter((e) => e.owner === "owned").length, 2);

    fs.writeFileSync(path.join(agent, "settings.json"), "{ not json");
    assert.equal(discoverActive(agent, rows).errors.length, 1);
  } finally {
    fs.rmSync(agent, { recursive: true, force: true });
  }
});

test("gitBlobId equals git's object id and treeHash changes with any file", () => {
  assert.equal(gitBlobId(Buffer.from("hello\n")), "ce013625030ba8dba906f756967f9e9ca394464a");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-tree-"));
  try {
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "a.txt"), "a");
    fs.writeFileSync(path.join(dir, "sub", "b.txt"), "b");
    const first = treeHash(dir);
    assert.equal(first.files, 2);
    assert.deepEqual(treeHash(dir), first);
    fs.writeFileSync(path.join(dir, "sub", "b.txt"), "B");
    assert.notEqual(treeHash(dir).hash, first.hash);
    fs.writeFileSync(path.join(dir, "sub", "b.txt"), "b");
    fs.writeFileSync(path.join(dir, "c.txt"), "");
    assert.notEqual(treeHash(dir).hash, first.hash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pinConsistency fails when any launcher pin or the overlay lags the installed versions", () => {
  const pins = [
    { label: "omo.cmd", omo: "5.1.38", senpi: "2026.10.19" },
    { label: "manifest", omo: "5.1.38", senpi: "2026.10.19" },
  ];
  const installed = { omo: "5.1.38", senpi: "2026.10.19", overlay: "5.1.38" };
  assert.equal(pinConsistency(pins, installed).status, "ok");
  const bumped = pinConsistency(pins, { ...installed, omo: "5.1.40" });
  assert.equal(bumped.status, "drift");
  assert.match(bumped.actual, /omo\.cmd\.omo=5\.1\.38/);
  assert.match(bumped.actual, /overlay=5\.1\.38/);
  assert.equal(pinConsistency([{ label: "reentry", omo: null, senpi: "2026.10.19" }], installed).status, "drift");
  assert.equal(pinConsistency(pins, { ...installed, senpi: null }).status, "drift");
});

test("stable-500-launcher row pins R32 (5.1.193 / 2026.12.25-7) with staged pinRoots", () => {
  const row = makeRows().find((r) => r.name === "stable-500-launcher");
  assert.ok(row, "stable-500-launcher row exists");
  assert.ok(row.pinRoots?.omo?.endsWith("/staging/memory-rollback-5.1.193-r1/package"));
  assert.ok(row.pinRoots?.senpi?.endsWith("/staging/memory-rollback-5.1.193-r1/senpi-patched"));
  assert.ok(row.pinRoots?.overlay?.endsWith("/staging/memory-rollback-5.1.193-r1/package"));
  const omoCmdPin = row.pins.find((p) => p.label === "omo.cmd");
  const sampleHeader = "@rem R32 CANDIDATE memory-rollback-5.1.193-r1; omo-ai 5.1.193 (source build 21e2dc7a) / senpi 2026.12.25-7.";
  assert.equal(omoCmdPin.omo.exec(sampleHeader)?.[1], "5.1.193");
  assert.equal(omoCmdPin.senpi.exec(sampleHeader)?.[1], "2026.12.25-7");
});

test("CLI: default run exits 0 on drift, --strict fails it, an --only run never passes", () => {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), "check-cli-agent-"));
  const run = (...args) =>
    spawnSync(process.execPath, [CHECKER, "--only", "settings-guard", ...args], {
      encoding: "utf8",
      timeout: 60000,
      env: { ...process.env, OMO_CHECK_AGENT_DIR: agent },
    });
  try {
    const plain = run();
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /^PATCH settings-guard .*installed=missing\(0\/1\)/m);
    assert.match(plain.stdout, /^SUMMARY patches=1 /m);
    assert.doesNotMatch(plain.stdout, /^STRICT /m);

    const strict = run("--strict");
    assert.equal(strict.status, 1, strict.stdout);
    assert.match(strict.stdout, /^FAIL settings-guard: missing /m);
    assert.match(strict.stdout, /^STRICT verdict=fail exit=1 /m);

    const json = run("--json");
    assert.equal(json.status, 0, json.stderr);
    const doc = JSON.parse(json.stdout);
    assert.equal(doc.schema, "omo-check-patches/1");
    assert.equal(doc.rows.length, 1);
    assert.equal(doc.verdict.verdict, "fail");
    assert.equal(doc.ledger, null);

    // Same bytes as the row's HEAD source: every automated item is ok, yet --only stays incomplete.
    const source = execFileSync("git", ["show", "HEAD:custom-layer/settings-guard/extension.mjs"], {
      cwd: path.dirname(path.dirname(CHECKER)),
      encoding: null,
    });
    fs.mkdirSync(path.join(agent, "settings-guard"));
    fs.writeFileSync(path.join(agent, "settings-guard", "extension.mjs"), source);
    const partial = run("--strict", "--json");
    const partialDoc = JSON.parse(partial.stdout);
    assert.deepEqual(partialDoc.verdict.failures, []);
    assert.equal(partialDoc.verdict.verdict, "incomplete");
    assert.equal(partial.status, 3);
    assert.ok(partialDoc.verdict.unverified.some((line) => line.includes("--only run")));
  } finally {
    fs.rmSync(agent, { recursive: true, force: true });
  }
});

test("installed baseline accepts only the exact managed plan-review delta", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-plan-delta-"));
  try {
    const file = path.join(dir, "omo-task.js");
    const original = `${EDITS.map((edit) => edit.anchor).join("\n")}\n// unrelated\n`;
    fs.writeFileSync(file, original);
    const baseline = sha256File(file);
    fs.writeFileSync(file, transformText(original));
    assert.equal(checkInstalled(file, baseline).status, "ok");
    assert.equal(checkInstalled(file, baseline).normalizedBy, "plan-review-unlock");
    fs.appendFileSync(file, "// unrelated corruption\n");
    assert.equal(checkInstalled(file, baseline).status, "drift");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("owned-work inverse composes before plan-review without changing expected hashes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-owned-work-"));
  try {
    const file = path.join(dir, "omo-task.js");
    const original = `${OWNED_WORK_EDITS.map((edit) => edit.anchor).join("\n")}\n${EDITS.map((edit) => edit.anchor).join("\n")}\n`;
    fs.writeFileSync(file, original);
    const baseline = sha256File(file);
    const withPlan = transformText(original);
    fs.writeFileSync(file, withPlan);
    const planHash = sha256File(file);
    fs.writeFileSync(file, transformOwnedWorkText(withPlan));
    const both = checkInstalled(file, baseline);
    assert.equal(both.status, "ok");
    assert.equal(both.matched, baseline);
    assert.equal(both.normalizedBy, "task-owned-work-reclaim-guard+plan-review-unlock");
    const ownedOnly = checkInstalled(file, planHash);
    assert.equal(ownedOnly.status, "ok");
    assert.equal(ownedOnly.normalizedBy, "task-owned-work-reclaim-guard");
    fs.appendFileSync(file, "// unrelated corruption\n");
    assert.equal(checkInstalled(file, baseline).status, "drift");
    fs.writeFileSync(file, withPlan.replace(OWNED_WORK_EDITS[0].anchor, OWNED_WORK_EDITS[0].replacement));
    assert.equal(checkInstalled(file, baseline).status, "drift");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("owned-work candidate registration is truthful and leaves existing targets qualified", () => {
  const rows = makeRows();
  const candidate = rows.find((row) => row.name === "task-owned-work-reclaim-guard");
  assert.equal(candidate.hint, "local-commit");
  assert.equal(candidate.kind, "candidate");
  assert.deepEqual(candidate.installed, []);
  assert.ok(candidate.unverified.length > 0);
  assert.ok(candidate.manual.length > 0);
  const coordination = rows.find((row) => row.name === "coordination-adapters");
  const targets = coordination.installed.filter((item) => item.path.endsWith("omo-task.js"));
  assert.equal(targets.length, 3);
  // Historical r1 overlay keeps 6d66684e; active prc-r2 overlay and global package match 2c763f30.
  assert.equal(targets[0].expected, "6d66684e90dfa303bacc098997b42ac6301154bf5060d590e901a39b8e4054e4");
  assert.equal(targets[1].expected, "2c763f309874ee77d740499372d0fed77181d15aaef87c8f08924db6cde8a470");
  assert.equal(targets[2].expected, "2c763f309874ee77d740499372d0fed77181d15aaef87c8f08924db6cde8a470");
});

function oracleRowFor(agent) {
  const res = spawnSync(process.execPath, [CHECKER, "--only", "omo-oracle-advisor", "--json"], {
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, OMO_CHECK_AGENT_DIR: agent },
  });
  assert.equal(res.status, 0, res.stderr);
  const doc = JSON.parse(res.stdout);
  assert.equal(doc.rows.length, 1);
  return doc.rows[0];
}

function writeAdvisorGeneration(agent, shimTarget, record) {
  const gen = path.join(agent, "oracle-advisor", "integration", "generation-000002", "src");
  fs.mkdirSync(gen, { recursive: true });
  fs.writeFileSync(path.join(gen, "extension.mjs"), "export default {};\n");
  fs.mkdirSync(path.join(agent, "extensions"), { recursive: true });
  fs.writeFileSync(
    path.join(agent, "extensions", "omo-oracle-advisor.js"),
    `// managed by omo-oracle-advisor\nexport { default } from ${JSON.stringify(shimTarget)};\n`,
  );
  fs.writeFileSync(path.join(agent, "oracle-advisor", "current.json"), JSON.stringify(record));
  return path.join(gen, "extension.mjs");
}

test("integration shim with an absolute file URL resolves its generation", () => {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), "check-int-url-"));
  try {
    const entry = writeAdvisorGeneration(
      agent,
      pathToFileURL(path.join(agent, "oracle-advisor", "integration", "generation-000002", "src", "extension.mjs")).href,
      { generation: "generation-000002" },
    );
    assert.ok(fs.existsSync(entry));
    assert.deepEqual(oracleRowFor(agent).installed.map((item) => item.status), ["ok", "ok", "ok"]);
  } finally {
    fs.rmSync(agent, { recursive: true, force: true });
  }
});

test("integration record with files and no sha256 is hash-checked and reports a mismatch", () => {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), "check-int-files-"));
  try {
    const entry = writeAdvisorGeneration(agent, "../oracle-advisor/integration/generation-000002/src/extension.mjs", {
      generation: "generation-000002",
      files: { "src/extension.mjs": "0".repeat(64) },
    });
    assert.deepEqual(oracleRowFor(agent).installed.map((item) => item.status), ["ok", "ok", "ok", "drift"]);
    fs.writeFileSync(path.join(agent, "oracle-advisor", "current.json"), JSON.stringify({
      generation: "generation-000002",
      files: { "src/extension.mjs": sha256File(entry) },
    }));
    assert.deepEqual(oracleRowFor(agent).installed.map((item) => item.status), ["ok", "ok", "ok", "ok"]);
  } finally {
    fs.rmSync(agent, { recursive: true, force: true });
  }
});

test("runtimeRoots lists only snapshot directories that carry runtime-snapshot.json", () => {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), "check-patches-agent-"));
  try {
    assert.deepEqual(runtimeRoots(agent), []);
    fs.mkdirSync(path.join(agent, "runtime", "aaaa-1111"), { recursive: true });
    fs.writeFileSync(path.join(agent, "runtime", "aaaa-1111", "runtime-snapshot.json"), "{}");
    fs.mkdirSync(path.join(agent, "runtime", ".tmp-bbbb-1111-42"), { recursive: true });
    assert.deepEqual(runtimeRoots(agent), [path.join(agent, "runtime", "aaaa-1111")]);
  } finally {
    fs.rmSync(agent, { recursive: true, force: true });
  }
});

test("formatRow prints one line with state, source, repo and installed counts", () => {
  const line = formatRow({
    name: "demo",
    state: "tracked",
    location: "custom-layer/demo",
    sourceCheck: "ok",
    repo: {
      name: "demo-repo",
      remote: "https://example.invalid/demo.git",
      upstream: "origin/main",
      head: "0123456789abcdef",
      ahead: 0,
      behind: 0,
      dirty: false,
    },
    installed: [
      { status: "ok", label: "a" },
      { status: "ok", label: "b" },
    ],
    extras: ["patch-check=patched"],
  });

  assert.match(line, /^PATCH demo state=tracked source=custom-layer\/demo sourceCheck=ok /);
  assert.match(line, /repo=demo-repo /);
  assert.match(line, /head=0123456 upstream=origin\/main ahead=0 behind=0 dirty=no /);
  assert.match(line, /installed=ok\(2\/2\)/);
  assert.match(line, /patch-check=patched$/);
  assert.doesNotMatch(line, /untracked/);
});
