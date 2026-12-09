import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  SCHEMA,
  DEFAULT_BUDGET,
  resolveBudget,
  effectiveBudget,
  manualUsedForStop,
  logicalKey,
  initialize,
  reserve,
  completeByKey,
  readState,
} from "../state.mjs";
import {
  ConvergenceLedger,
  findingKeys,
  nextRoundProgress,
  markdownBlockerKey,
  recoverOpenFromReceipt,
  resolvedKeysOf,
} from "../convergence.mjs";
import { bindReceipt, parseFindings } from "../receipt.mjs";

const PROMPT_SHA = "a".repeat(64);
const PLAN_SHA = "f".repeat(64);

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prc-bp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function keyFor(root, planPath = "plans/a.md") {
  return logicalKey({ workspaceId: "ws-a", workspaceRoot: root, planPath }).key;
}

function stateDirFor(root, key) {
  return path.join(root, createHash("sha256").update(key).digest("hex").slice(0, 16));
}

function writeStateFile(root, key, revision, overrides = {}) {
  const dir = stateDirFor(root, key);
  fs.mkdirSync(dir, { recursive: true });
  const state = {
    schema: SCHEMA,
    W: key,
    B: null,
    U: 0,
    autoUsed: 0,
    manualUsed: 0,
    revision,
    status: "ready",
    stopRevision: null,
    manualForStop: null,
    usedOwnerEventIds: [],
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, `state-${revision}.json`), `${JSON.stringify(state)}\n`);
  return state;
}

function initArgs(root, {
  planPath = "plans/a.md",
  eventId = "evt-1",
  explicitLimit = undefined,
  limit = null,
  anchorRoot = null,
  planSha256 = PLAN_SHA,
} = {}) {
  return {
    root,
    workspaceId: "ws-a",
    workspaceRoot: root,
    planPath,
    planSha256,
    explicitLimit,
    firstRequest: {
      eventId,
      promptSha256: PROMPT_SHA,
      source: "host",
      limit: {
        explicit: limit,
        source: limit === null ? "default" : "owner-request",
        values: [],
      },
    },
    anchorRoot,
  };
}

function reserveArgs(root, {
  planPath = "plans/a.md",
  launchKey = "launch-1",
  roundNo = 1,
  kind = "auto",
  ownerEventId,
  allowStopped,
  planSha256 = PLAN_SHA,
} = {}) {
  return {
    root,
    workspaceId: "ws-a",
    workspaceRoot: root,
    planPath,
    planSha256,
    roundNo,
    launchKey,
    kind,
    ownerEventId,
    allowStopped,
  };
}

function reserveAndComplete(root, options) {
  const args = reserveArgs(root, options);
  const reserved = reserve(args);
  if (!reserved.ok) return reserved;
  const completed = completeByKey({
    root,
    key: keyFor(root, args.planPath),
    launchKey: args.launchKey,
    childReceiptId: `child-${args.launchKey}`,
  });
  assert.equal(completed.ok, true, `complete failed: ${completed.reason}`);
  return reserved;
}

test("DEFAULT_BUDGET is unlimited and resolveBudget accepts only explicit 1-5", () => {
  assert.equal(DEFAULT_BUDGET, null);
  assert.equal(resolveBudget(undefined), null);
  assert.equal(resolveBudget(null), null);
  assert.equal(resolveBudget(3), 3);
  for (const bad of [0, 6, 2.5, "3"]) {
    assert.throws(() => resolveBudget(bad), /INVALID_BUDGET/u);
  }
});

test("default budget allows six consecutive automatic reservations", (t) => {
  const root = tempRoot(t);
  const initialized = initialize(initArgs(root));
  assert.equal(initialized.ok, true);
  assert.equal(initialized.state.B, null);
  assert.equal(initialized.state.firstRequestLimitSource, "default");
  for (let round = 1; round <= 6; round += 1) {
    const reserved = reserveAndComplete(root, { launchKey: `auto-${round}`, roundNo: round });
    assert.equal(reserved.ok, true, `reservation ${round}: ${reserved.reason}`);
    assert.equal(reserved.state.autoUsed, round);
  }
  assert.equal(readState(root, keyFor(root)).autoUsed, 6);
});

test("explicit owner limit 3 refuses the fourth automatic reservation", (t) => {
  const root = tempRoot(t);
  const initialized = initialize(initArgs(root, { explicitLimit: 3, limit: 3 }));
  assert.equal(initialized.ok, true);
  assert.equal(initialized.state.B, 3);
  assert.equal(initialized.state.firstRequestLimitSource, "owner-request");
  assert.equal(effectiveBudget(initialized.state), 3);
  for (let round = 1; round <= 3; round += 1) {
    const reserved = reserveAndComplete(root, { launchKey: `auto-${round}`, roundNo: round });
    assert.equal(reserved.ok, true, `reservation ${round}: ${reserved.reason}`);
  }
  const denied = reserve(reserveArgs(root, { launchKey: "auto-4", roundNo: 4 }));
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "BUDGET_EXHAUSTED");
});

test("effectiveBudget distinguishes legacy explicit limits from the legacy default", () => {
  assert.equal(effectiveBudget(null), null);
  assert.equal(effectiveBudget({ B: null, firstRequestLimitSource: "default" }), null);
  assert.equal(effectiveBudget({ B: 5, firstRequestLimitSource: "default" }), null);
  assert.equal(effectiveBudget({ B: 5, firstRequestLimitSource: "owner-request" }), 5);
  assert.equal(effectiveBudget({ B: 3, firstRequestLimitSource: "owner-request" }), 3);
  assert.equal(effectiveBudget({ B: 5 }), null);
  assert.equal(effectiveBudget({ B: 3 }), 3);
  assert.equal(effectiveBudget({ B: 3, firstRequestLimit: 3 }), 3);
  assert.equal(effectiveBudget({ B: 5, firstRequestLimit: 5 }), 5);
});

test("reserve applies effectiveBudget to legacy on-disk state", (t) => {
  const unlimitedRoot = tempRoot(t);
  const unlimitedKey = keyFor(unlimitedRoot);
  writeStateFile(unlimitedRoot, unlimitedKey, 0, { B: 5, autoUsed: 5 });
  const unlimited = reserve(reserveArgs(unlimitedRoot, { launchKey: "legacy-default-6" }));
  assert.equal(unlimited.ok, true, unlimited.reason);
  assert.equal(unlimited.state.autoUsed, 6);

  const cappedRoot = tempRoot(t);
  const cappedKey = keyFor(cappedRoot);
  writeStateFile(cappedRoot, cappedKey, 0, { B: 3, firstRequestLimit: 3, autoUsed: 3 });
  const capped = reserve(reserveArgs(cappedRoot, { launchKey: "legacy-explicit-4" }));
  assert.equal(capped.ok, false);
  assert.equal(capped.reason, "BUDGET_EXHAUSTED");
});

test("manual resume is once per stop revision, not once per ledger", (t) => {
  assert.equal(manualUsedForStop([{ manualForStop: 4 }, { manualForStop: 4 }, { manualForStop: 7 }], 4), 2);
  assert.equal(manualUsedForStop([{ manualForStop: 4 }], 9), 0);
  assert.equal(manualUsedForStop(null, 4), 0);

  const usedRoot = tempRoot(t);
  const usedKey = keyFor(usedRoot);
  writeStateFile(usedRoot, usedKey, 0, { status: "stopped", stopRevision: 0 });
  writeStateFile(usedRoot, usedKey, 1, {
    status: "stopped",
    stopRevision: 0,
    manualForStop: 0,
    manualUsed: 1,
    usedOwnerEventIds: ["evt-old"],
  });
  const second = reserve(reserveArgs(usedRoot, {
    kind: "manual",
    ownerEventId: "evt-new",
    allowStopped: true,
    launchKey: "manual-second",
  }));
  assert.equal(second.ok, false);
  assert.equal(second.reason, "MANUAL_EXHAUSTED");

  const freshRoot = tempRoot(t);
  const freshKey = keyFor(freshRoot);
  writeStateFile(freshRoot, freshKey, 0, { status: "stopped", stopRevision: 2 });
  const firstForOtherStop = reserve(reserveArgs(freshRoot, {
    kind: "manual",
    ownerEventId: "evt-new",
    allowStopped: true,
    launchKey: "manual-other-stop",
  }));
  assert.equal(firstForOtherStop.ok, true, firstForOtherStop.reason);
});

test("same request id across two plans is a duplicate, different ids are independent", (t) => {
  const root = tempRoot(t);
  const first = initialize(initArgs(root, { planPath: "plans/a.md", eventId: "evt-same" }));
  assert.equal(first.ok, true);
  const duplicate = initialize(initArgs(root, { planPath: "plans/b.md", eventId: "evt-same" }));
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, "DUPLICATE_REQUEST_PLAN");
  const other = initialize(initArgs(root, { planPath: "plans/b.md", eventId: "evt-other" }));
  assert.equal(other.ok, true);
});

test("two Node processes racing one request produce exactly one plan reservation", { timeout: 30000 }, async (t) => {
  const root = tempRoot(t);
  const stateUrl = pathToFileURL(path.join(import.meta.dirname, "..", "state.mjs")).href;
  const childCode = `
const { initialize, reserve } = await import(${JSON.stringify(stateUrl)});
const args = JSON.parse(process.env.PRC_CHILD_ARGS);
const firstRequest = {
  eventId: args.eventId,
  promptSha256: "a".repeat(64),
  source: "host",
  limit: { explicit: null, source: "default", values: [] },
};
const initialized = initialize({
  root: args.root,
  workspaceId: "ws-a",
  workspaceRoot: args.root,
  planPath: args.planPath,
  planSha256: args.sha,
  firstRequest,
  anchorRoot: null,
});
if (!initialized.ok) {
  console.log(JSON.stringify({ init: initialized.reason }));
  process.exit(0);
}
const reserved = reserve({
  root: args.root,
  workspaceId: "ws-a",
  workspaceRoot: args.root,
  planPath: args.planPath,
  planSha256: args.sha,
  roundNo: 1,
  launchKey: args.launchKey,
  kind: "auto",
});
console.log(JSON.stringify({ init: "ok", reserve: reserved.ok ? "ok" : reserved.reason }));
`;
  const runChild = (planPath, launchKey) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
      cwd: path.join(import.meta.dirname, ".."),
      env: {
        ...process.env,
        PRC_CHILD_ARGS: JSON.stringify({
          root,
          planPath,
          launchKey,
          eventId: "evt-race",
          sha: PLAN_SHA,
        }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`child ${launchKey} exited ${code}: ${stderr}`));
        return;
      }
      const line = stdout.trim().split(/\r?\n/u).at(-1);
      resolve(JSON.parse(line));
    });
  });
  const results = await Promise.all([
    runChild("plans/a.md", "race-a"),
    runChild("plans/b.md", "race-b"),
  ]);
  const success = results.filter((entry) => entry.init === "ok" && entry.reserve === "ok");
  const duplicates = results.filter((entry) => entry.init === "DUPLICATE_REQUEST_PLAN");
  assert.equal(success.length, 1, JSON.stringify(results));
  assert.equal(duplicates.length, 1, JSON.stringify(results));
});

test("independent revision guard denies stale ledger, stale anchor, and same-revision tampering", (t) => {
  const root = tempRoot(t);
  const anchorRoot = path.join(root, "anchors");
  const args = initArgs(root, { anchorRoot });
  assert.equal(initialize(args).ok, true);
  assert.equal(reserveAndComplete(root, { launchKey: "auto-1", roundNo: 1 }).ok, true);
  const key = keyFor(root);
  const dir = stateDirFor(root, key);
  const anchorPath = fs.readdirSync(anchorRoot).map((name) => path.join(anchorRoot, name))[0];
  const savedAnchor = fs.readFileSync(anchorPath);
  assert.equal(reserveAndComplete(root, { launchKey: "auto-2", roundNo: 2 }).ok, true);
  assert.equal(reserveAndComplete(root, { launchKey: "auto-3", roundNo: 3 }).ok, true);
  // Simulate restoring the ledger AND the anchor to the revision-2 snapshot.
  for (const revision of [3, 4, 5, 6]) {
    fs.rmSync(path.join(dir, `state-${revision}.json`));
  }
  fs.writeFileSync(anchorPath, savedAnchor);
  const rolledBack = initialize(args);
  assert.equal(rolledBack.ok, false);
  assert.equal(rolledBack.reason, "LEDGER_ROLLBACK");

  const tamperRoot = tempRoot(t);
  const tamperArgs = initArgs(tamperRoot);
  assert.equal(initialize(tamperArgs).ok, true);
  assert.equal(reserveAndComplete(tamperRoot, { launchKey: "auto-1", roundNo: 1 }).ok, true);
  const tamperKey = keyFor(tamperRoot);
  const tamperDir = stateDirFor(tamperRoot, tamperKey);
  const tamperFile = path.join(tamperDir, "state-2.json");
  const tampered = JSON.parse(fs.readFileSync(tamperFile, "utf8"));
  tampered.autoUsed = 0;
  fs.writeFileSync(tamperFile, `${JSON.stringify(tampered)}\n`);
  const tamperResult = initialize(tamperArgs);
  assert.equal(tamperResult.ok, false);
  assert.equal(tamperResult.reason, "LEDGER_ROLLBACK");

  const lowerRoot = tempRoot(t);
  const lowerArgs = initArgs(lowerRoot);
  assert.equal(initialize(lowerArgs).ok, true);
  assert.equal(reserveAndComplete(lowerRoot, { launchKey: "auto-1", roundNo: 1 }).ok, true);
  fs.rmSync(path.join(stateDirFor(lowerRoot, keyFor(lowerRoot)), "state-2.json"));
  const lowerResult = initialize(lowerArgs);
  assert.equal(lowerResult.ok, false);
  assert.equal(lowerResult.reason, "LEDGER_ROLLBACK");
});

test("backup history blocks a fresh ledger but never a valid existing one", (t) => {
  const freshRoot = tempRoot(t);
  fs.mkdirSync(path.join(freshRoot, "plans"), { recursive: true });
  fs.writeFileSync(path.join(freshRoot, "plans", "a.md.bak-20260101"), "old\n");
  const blocked = initialize(initArgs(freshRoot));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "LEDGER_BACKUP_HISTORY");

  const existingRoot = tempRoot(t);
  const existingArgs = initArgs(existingRoot);
  assert.equal(initialize(existingArgs).ok, true);
  fs.mkdirSync(path.join(existingRoot, "plans"), { recursive: true });
  fs.writeFileSync(path.join(existingRoot, "plans", "a.md.bak-20260101"), "old\n");
  const continued = initialize(existingArgs);
  assert.equal(continued.ok, true);
  assert.equal(continued.created, false);

  const deletedRoot = tempRoot(t);
  const deletedArgs = initArgs(deletedRoot);
  assert.equal(initialize(deletedArgs).ok, true);
  fs.rmSync(stateDirFor(deletedRoot, keyFor(deletedRoot)), { recursive: true, force: true });
  const deleted = initialize(deletedArgs);
  assert.equal(deleted.ok, false);
  assert.equal(deleted.reason, "LEDGER_DELETED");
});

test("state validation accepts B null and rejects B outside 1-5", (t) => {
  const root = tempRoot(t);
  const key = keyFor(root);
  writeStateFile(root, key, 0, { B: null });
  assert.equal(readState(root, key).B, null);
  fs.rmSync(stateDirFor(root, key), { recursive: true, force: true });
  writeStateFile(root, key, 0, { B: 6 });
  assert.throws(() => readState(root, key), /STATE_INVALID/u);
});

const PLAN_V1 = "# Plan one\nbody\n";
const PLAN_V2 = "# Plan two\nbody\n";
const SHA_V1 = sha256(PLAN_V1);
const SHA_V2 = sha256(PLAN_V2);
const SNAPSHOT_V1 = { text: PLAN_V1, sha256: SHA_V1 };
const SNAPSHOT_V2 = { text: PLAN_V2, sha256: SHA_V2 };

function makeReceipt({
  raw,
  taskId,
  reviewedBodySha = SHA_V1,
  status = "CHANGES_REQUESTED",
  verdict = "REJECT",
  findings = null,
}) {
  return {
    W: "ws-a::plans/a.md",
    taskId,
    roundId: taskId,
    responseSha256: sha256(raw),
    rawResponseUtf8: raw,
    planSha256: reviewedBodySha,
    reviewedBodySha256: reviewedBodySha,
    verdict,
    status,
    findings: (findings ?? parseFindings(raw)).map((finding) => ({ ...finding, receiptRef: taskId })),
  };
}

function reservedFromRound(round) {
  return {
    W: "ws-a::plans/a.md",
    status: "CHANGES_REQUESTED",
    verdict: "REJECT",
    taskId: round.taskId,
    responseSha256: round.responseSha256,
    findings: round.findings,
  };
}

const RAW_AB = `[REJECT]
## Blocking Issues
1. [B1] Missing budget guard
2. [B2] Stale anchor accepted
`;
const RAW_B = `[REJECT]
## Blocking Issues
2. [B2] Stale anchor accepted
`;
const RAW_A = `[REJECT]
## Blocking Issues
1. [B1] Missing budget guard
`;

test("markdown blockers are first-class keys and keep their [B<n>] identity", () => {
  assert.equal(markdownBlockerKey("[B7] Totally different wording"), "md:id:7");
  assert.equal(markdownBlockerKey("- [B12] Another wording"), "md:id:12");
  const ledger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const receipt = makeReceipt({ raw: RAW_AB, taskId: "task-r1" });
  const round = ledger.recordRound({ receipt, snapshot: SNAPSHOT_V1, findings: receipt.findings });
  assert.deepEqual(round.openKeys, ["md:id:1", "md:id:2"]);
});

test("same [B<n>] id with changed wording is SAME_BLOCKER", () => {
  const ledger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const first = makeReceipt({ raw: RAW_AB, taskId: "task-r1" });
  ledger.recordRound({ receipt: first, snapshot: SNAPSHOT_V1, findings: first.findings });
  const next = makeReceipt({
    raw: `[REJECT]
## Blocking Issues
1. [B1] The budget guard is entirely absent
2. [B2] Stale anchor accepted
`,
    taskId: "task-r2",
  });
  const progress = nextRoundProgress({
    reserved: reservedFromRound(ledger.rounds[0]),
    next,
    W: "ws-a::plans/a.md",
    history: ledger.rounds,
  });
  assert.equal(progress.reason, "SAME_BLOCKER");
  assert.deepEqual(progress.sameKeys, ["md:id:1", "md:id:2"]);
});

test("mixed minor and numbered blockers are both parsed and ledgered", () => {
  const raw = `[REJECT]
## Blocking Issues
- [minor] cosmetic typo
1. [B1] Missing budget guard
`;
  const parsed = parseFindings(raw);
  const blocker = parsed.find((finding) => finding.severity === "blocker");
  assert.ok(blocker, "the numbered blocker must survive mixed parsing");
  assert.match(blocker.note, /\[B1\]/u);
  assert.ok(findingKeys(parsed).includes("md:id:1"));
  const ledger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const receipt = makeReceipt({ raw, taskId: "task-minor-r1", findings: parsed });
  const round = ledger.recordRound({ receipt, snapshot: SNAPSHOT_V1, findings: parsed });
  assert.deepEqual(round.openKeys, ["md:id:1"]);
});

function bindSynthetic(raw, taskId = "task-synthetic") {
  const snapshotText = "synthetic v1";
  const snapshotSha = sha256(snapshotText);
  return bindReceipt({
    taskRecord: {
      task_id: taskId,
      child_session_id: `child-${taskId}`,
      parent_session_id: `parent-${taskId}`,
      agent_type: "plan-reviewer",
      execution_mode: "foreground",
      status: "completed",
      started_at: "2026-11-29T00:00:00.000Z",
      terminal_at: "2026-11-29T00:00:01.000Z",
      final_response: raw,
      spawn_spec: { prompt: "Review the work plan at p/a.md" },
    },
    expected: {
      W: "av::p/a.md",
      roundId: 1,
      launchKey: `launch-${taskId}`,
      taskId,
      childSessionId: `child-${taskId}`,
      parentSessionId: `parent-${taskId}`,
      reviewerRole: "plan-reviewer",
      planPath: "p/a.md",
      reviewedSha: snapshotSha,
      currentSha: snapshotSha,
    },
    reviewedSnapshotRef: `snap-${taskId}`,
    reviewedSnapshotBytes: Buffer.from(snapshotText, "utf8"),
    safeRead: true,
    hostTrusted: true,
  });
}

test("bindReceipt exposes the numbered blocker in a mixed review", () => {
  const raw = `[REJECT]
## Blocking Issues
- [minor] typo
1. [B7] A
`;
  const receipt = bindSynthetic(raw, "task-mixed-bind");
  assert.equal(receipt.status, "CHANGES_REQUESTED");
  assert.ok(receipt.findings.some((finding) => finding.severity === "blocker" && /\[B7\]/u.test(finding.note)));
  assert.ok(findingKeys(receipt.findings).includes("md:id:7"));
});

test("labeled bullet continuation stays one finding", () => {
  const raw = `[REJECT]
## Blocking Issues
- [blocker] [B7] A
  More detail.
`;
  const parsed = parseFindings(raw);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].severity, "blocker");
  assert.equal(parsed[0].note, "[B7] A");
  const receipt = bindSynthetic(raw, "task-continuation");
  assert.equal(receipt.status, "CHANGES_REQUESTED");
  assert.equal(receipt.findings.length, 1);
  assert.equal(receipt.findings[0].note, "[B7] A");
  assert.deepEqual(findingKeys(receipt.findings), ["md:id:7"]);
});

const AV_W = "av::p/a.md";
const AV_V1 = "synthetic v1";
const AV_V2 = "synthetic v2";
const AV_SHA1 = sha256(AV_V1);
const AV_SHA2 = sha256(AV_V2);
const AV_B7 = `[REJECT]
## Blocking Issues
1. [B7] A
`;
const AV_B9 = `[REJECT]
## Blocking Issues
1. [B9] B
`;
const AV_B7_B9 = `[REJECT]
## Blocking Issues
1. [B7] A
2. [B9] B
`;
const AV_B7_B11 = `[REJECT]
## Blocking Issues
1. [B7] A
2. [B11] C
`;
function avSnapshot(sha) {
  return { text: sha === AV_SHA2 ? AV_V2 : AV_V1, sha256: sha };
}
function avReceipt(raw, taskId, bodySha = AV_SHA1) {
  return {
    W: AV_W,
    taskId,
    roundId: taskId,
    responseSha256: sha256(raw),
    rawResponseUtf8: raw,
    planSha256: bodySha,
    reviewedBodySha256: bodySha,
    verdict: "REJECT",
    status: "CHANGES_REQUESTED",
    findings: parseFindings(raw).map((finding) => ({ ...finding, receiptRef: taskId })),
  };
}
function avReserved(round) {
  return {
    W: AV_W,
    status: "CHANGES_REQUESTED",
    verdict: "REJECT",
    taskId: round.taskId,
    responseSha256: round.responseSha256,
    findings: round.findings,
  };
}

test("same-body fresh B11 outranks reappeared B7", () => {
  const ledger = new ConvergenceLedger({ W: AV_W, planSha256: AV_SHA1 });
  const r1 = avReceipt(AV_B7, "av-task-7");
  ledger.recordRound({ receipt: r1, snapshot: avSnapshot(AV_SHA1), findings: r1.findings });
  const r2 = avReceipt(AV_B9, "av-task-9");
  ledger.recordRound({ receipt: r2, snapshot: avSnapshot(AV_SHA1), findings: r2.findings });
  const r3 = avReceipt(AV_B7_B11, "av-task-11");
  const progress = nextRoundProgress({
    reserved: avReserved(ledger.rounds[1]),
    next: r3,
    W: AV_W,
    history: ledger.rounds,
  });
  assert.equal(progress.reason, "NEW_FATAL_BLOCKER");
  assert.equal(progress.allow, true);
  assert.deepEqual(progress.fresh, ["md:id:11"]);
  assert.deepEqual(progress.reappeared, ["md:id:7"]);

  const backToB7 = avReceipt(AV_B7, "av-task-7-again");
  const oscillation = nextRoundProgress({
    reserved: avReserved(ledger.rounds[1]),
    next: backToB7,
    W: AV_W,
    history: ledger.rounds,
  });
  assert.equal(oscillation.reason, "OSCILLATION");
});

test("Resolved B1 never closes B7; Resolved B7 does", () => {
  assert.deepEqual(resolvedKeysOf({ rawResponseUtf8: "Resolved: [B1]" }), ["md:id:1"]);
  assert.deepEqual(
    resolvedKeysOf({ rawResponseUtf8: "Resolved: [B7]", resolvedDisplayMap: { B7: "legacy-cause" } }),
    ["md:id:7", "legacy-cause"],
  );

  const ledger = new ConvergenceLedger({ W: AV_W, planSha256: AV_SHA1 });
  const r1 = avReceipt(AV_B7_B9, "av-task-resolve-1");
  ledger.recordRound({ receipt: r1, snapshot: avSnapshot(AV_SHA1), findings: r1.findings });
  const wrong = avReceipt(`[REJECT]
## Blocking Issues
1. [B9] B
Resolved: [B1]
`, "av-task-resolve-2", AV_SHA2);
  ledger.recordRound({ receipt: wrong, snapshot: avSnapshot(AV_SHA2), findings: wrong.findings });
  assert.deepEqual(ledger.openKeys(), ["md:id:7", "md:id:9"]);
  const omitted = nextRoundProgress({
    reserved: avReserved(ledger.rounds[0]),
    next: wrong,
    W: AV_W,
    history: ledger.rounds,
  });
  assert.equal(omitted.reason, "CLOSURE_OMITTED");
  assert.deepEqual(omitted.closedKeys, []);
  assert.deepEqual(omitted.unresolvedMissing, ["md:id:7"]);

  const control = new ConvergenceLedger({ W: AV_W, planSha256: AV_SHA1 });
  const c1 = avReceipt(AV_B7_B9, "av-task-control-1");
  control.recordRound({ receipt: c1, snapshot: avSnapshot(AV_SHA1), findings: c1.findings });
  const right = avReceipt(`[REJECT]
## Blocking Issues
1. [B9] B
Resolved: [B7]
`, "av-task-control-2", AV_SHA2);
  control.recordRound({ receipt: right, snapshot: avSnapshot(AV_SHA2), findings: right.findings });
  assert.deepEqual(control.openKeys(), ["md:id:9"]);
  const verified = nextRoundProgress({
    reserved: avReserved(control.rounds[0]),
    next: right,
    W: AV_W,
    history: control.rounds,
  });
  assert.equal(verified.reason, "CLOSURE_VERIFIED");
});

test("replay restores retained and duplicate open blockers without a new round", () => {
  const ledger = new ConvergenceLedger({ W: AV_W, planSha256: AV_SHA1 });
  const r1 = avReceipt(AV_B7_B9, "av-task-replay-1");
  ledger.recordRound({ receipt: r1, snapshot: avSnapshot(AV_SHA1), findings: r1.findings });
  const r2 = avReceipt(AV_B9, "av-task-replay-9");
  ledger.recordRound({ receipt: r2, snapshot: avSnapshot(AV_SHA1), findings: r2.findings });
  assert.deepEqual(ledger.openKeys(), ["md:id:7", "md:id:9"]);
  assert.equal(ledger.rounds.length, 2);

  const document = JSON.parse(JSON.stringify(ledger.toJSON()));
  document.open = [];
  const restored = ConvergenceLedger.fromJSON(document);
  assert.deepEqual(restored.openKeys(), []);
  const round = restored.roundForReceipt("av-task-replay-9", r2.responseSha256);
  assert.ok(round);
  assert.deepEqual(restored.openKeys(), ["md:id:7", "md:id:9"]);
  assert.deepEqual(round.openKeys, ["md:id:7", "md:id:9"]);
  assert.equal(restored.rounds.length, 2);

  const synthetic = {
    open: new Map(),
    openKeys() { return [...this.open.keys()]; },
    rounds: [
      {
        taskId: "av-task-replay-1",
        responseSha256: "s1",
        openKeys: ["md:id:7"],
        findings: [{ causeKey: "md:id:7", classification: "actual-blocker", receiptRef: "av-task-replay-1" }],
      },
      {
        taskId: "av-task-replay-9",
        responseSha256: "s2",
        openKeys: ["md:id:7"],
        findings: [{ causeKey: "md:id:9", classification: "duplicate", receiptRef: "unbound" }],
      },
    ],
  };
  assert.deepEqual(recoverOpenFromReceipt(synthetic, synthetic.rounds[1]), ["md:id:7"]);
});

test("older bound receipt replay preserves the current view after closure", () => {
  const ledger = new ConvergenceLedger({ W: AV_W, planSha256: AV_SHA1 });
  const r1 = avReceipt(AV_B7_B9, "av-task-old-1", AV_SHA1);
  ledger.recordRound({ receipt: r1, snapshot: avSnapshot(AV_SHA1), findings: r1.findings });
  const r2 = avReceipt(`[REJECT]
## Blocking Issues
1. [B9] B
Resolved: [B7]
`, "av-task-old-2", AV_SHA2);
  ledger.recordRound({ receipt: r2, snapshot: avSnapshot(AV_SHA2), findings: r2.findings });
  assert.deepEqual(ledger.openKeys(), ["md:id:9"]);
  assert.deepEqual(ledger.toJSON().closed, ["md:id:7"]);

  const restored = ConvergenceLedger.fromJSON(JSON.parse(JSON.stringify(ledger.toJSON())));
  const oldRound = restored.roundForReceipt("av-task-old-1", r1.responseSha256);
  assert.ok(oldRound);
  assert.deepEqual(restored.openKeys(), ["md:id:9"]);
  assert.deepEqual(restored.toJSON().closed, ["md:id:7"]);
  assert.equal(restored.rounds.length, 2);

  const latest = restored.roundForReceipt("av-task-old-2", r2.responseSha256);
  assert.ok(latest);
  assert.deepEqual(restored.openKeys(), ["md:id:9"]);
  assert.equal(restored.rounds.length, 2);
});

test("adding only a minor note keeps the open blocker SAME_BLOCKER", () => {
  const ledger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const first = makeReceipt({ raw: RAW_A, taskId: "task-r1" });
  ledger.recordRound({ receipt: first, snapshot: SNAPSHOT_V1, findings: first.findings });
  const next = makeReceipt({
    raw: `[REJECT]
## Blocking Issues
1. [B1] Missing budget guard
- [minor] cosmetic typo
`,
    taskId: "task-r2",
  });
  const progress = nextRoundProgress({
    reserved: reservedFromRound(ledger.rounds[0]),
    next,
    W: "ws-a::plans/a.md",
    history: ledger.rounds,
  });
  assert.equal(progress.reason, "SAME_BLOCKER");
  assert.deepEqual(progress.nextKeys, ["md:id:1"]);
});

test("same-sha omission is CLOSURE_OMITTED and leaves both keys open", () => {
  const ledger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const first = makeReceipt({ raw: RAW_AB, taskId: "task-r1" });
  ledger.recordRound({ receipt: first, snapshot: SNAPSHOT_V1, findings: first.findings });
  const next = makeReceipt({ raw: RAW_B, taskId: "task-r2" });
  ledger.recordRound({ receipt: next, snapshot: SNAPSHOT_V1, findings: next.findings });
  assert.deepEqual(ledger.openKeys(), ["md:id:1", "md:id:2"]);
  const progress = nextRoundProgress({
    reserved: reservedFromRound(ledger.rounds[0]),
    next,
    W: "ws-a::plans/a.md",
    history: ledger.rounds,
  });
  assert.equal(progress.reason, "CLOSURE_OMITTED");
  assert.deepEqual(progress.unresolvedMissing, ["md:id:1"]);
});

test("omission plus a fresh blocker continues with NEW_FATAL_BLOCKER", () => {
  const ledger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const first = makeReceipt({ raw: RAW_AB, taskId: "task-r1" });
  ledger.recordRound({ receipt: first, snapshot: SNAPSHOT_V1, findings: first.findings });
  const next = makeReceipt({
    raw: `[REJECT]
## Blocking Issues
2. [B2] Stale anchor accepted
3. [B3] Fresh fatal contradiction
`,
    taskId: "task-r2",
  });
  const progress = nextRoundProgress({
    reserved: reservedFromRound(ledger.rounds[0]),
    next,
    W: "ws-a::plans/a.md",
    history: ledger.rounds,
  });
  assert.equal(progress.reason, "NEW_FATAL_BLOCKER");
  assert.equal(progress.allow, true);
  assert.deepEqual(progress.fresh, ["md:id:3"]);
});

test("changed bytes plus an explicit Resolved marker verifies closure", () => {
  const ledger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const first = makeReceipt({ raw: RAW_AB, taskId: "task-r1" });
  ledger.recordRound({ receipt: first, snapshot: SNAPSHOT_V1, findings: first.findings });
  const next = makeReceipt({
    raw: `[REJECT]
## Blocking Issues
2. [B2] Stale anchor accepted
Resolved: [B1]
`,
    taskId: "task-r2",
    reviewedBodySha: SHA_V2,
  });
  ledger.recordRound({ receipt: next, snapshot: SNAPSHOT_V2, findings: next.findings });
  assert.deepEqual(ledger.openKeys(), ["md:id:2"]);
  assert.deepEqual(ledger.toJSON().closed, ["md:id:1"]);
  const progress = nextRoundProgress({
    reserved: reservedFromRound(ledger.rounds[0]),
    next,
    W: "ws-a::plans/a.md",
    history: ledger.rounds,
  });
  assert.equal(progress.reason, "CLOSURE_VERIFIED");
  assert.equal(progress.allow, true);
  assert.deepEqual(progress.closedKeys, ["md:id:1"]);
});

test("A to B to A is OSCILLATION and a never-seen key is fresh", () => {
  const ledger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const first = makeReceipt({ raw: RAW_A, taskId: "task-r1" });
  ledger.recordRound({ receipt: first, snapshot: SNAPSHOT_V1, findings: first.findings });
  const second = makeReceipt({
    raw: `[REJECT]
## Blocking Issues
2. [B2] Stale anchor accepted
`,
    taskId: "task-r2",
    reviewedBodySha: SHA_V2,
  });
  ledger.recordRound({ receipt: second, snapshot: SNAPSHOT_V2, findings: second.findings });
  const backToA = makeReceipt({ raw: RAW_A, taskId: "task-r3", reviewedBodySha: SHA_V2 });
  const oscillation = nextRoundProgress({
    reserved: reservedFromRound(ledger.rounds[1]),
    next: backToA,
    W: "ws-a::plans/a.md",
    history: ledger.rounds,
  });
  assert.equal(oscillation.reason, "OSCILLATION");
  assert.deepEqual(oscillation.reopened, []);
  assert.deepEqual(oscillation.reappeared, ["md:id:1"]);

  const freshLedger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const freshFirst = makeReceipt({ raw: RAW_A, taskId: "task-f1" });
  freshLedger.recordRound({ receipt: freshFirst, snapshot: SNAPSHOT_V1, findings: freshFirst.findings });
  const freshNext = makeReceipt({ raw: RAW_B, taskId: "task-f2", reviewedBodySha: SHA_V2 });
  const fresh = nextRoundProgress({
    reserved: reservedFromRound(freshLedger.rounds[0]),
    next: freshNext,
    W: "ws-a::plans/a.md",
    history: freshLedger.rounds,
  });
  assert.equal(fresh.reason, "NEW_FATAL_BLOCKER");
  assert.deepEqual(fresh.fresh, ["md:id:2"]);
});

test("NO_REVIEW_RESULT covers all three missing-result shapes", () => {
  const ledger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const first = makeReceipt({ raw: RAW_A, taskId: "task-r1" });
  ledger.recordRound({ receipt: first, snapshot: SNAPSHOT_V1, findings: first.findings });
  const reserved = reservedFromRound(ledger.rounds[0]);
  for (const next of [
    null,
    makeReceipt({ raw: "", taskId: "task-empty", status: "INCONCLUSIVE", verdict: "INCONCLUSIVE" }),
    makeReceipt({ raw: "[INCONCLUSIVE]", taskId: "task-inc", status: "INCONCLUSIVE", verdict: "INCONCLUSIVE" }),
  ]) {
    const progress = nextRoundProgress({ reserved, next, W: "ws-a::plans/a.md", history: ledger.rounds });
    assert.equal(progress.reason, "NO_REVIEW_RESULT");
    assert.equal(progress.allow, false);
  }
});

test("structured minor findings never become blocker keys", () => {
  const key = "IS-1|resume-order|gateway|contradiction";
  const minorKey = "IS-2|receipt-binding|receipt|regression";
  const reserved = {
    status: "CHANGES_REQUESTED",
    verdict: "REJECT",
    findings: [{ causeKey: key, severity: "blocker", receiptRef: "t1" }],
  };
  const next = {
    status: "CHANGES_REQUESTED",
    verdict: "REJECT",
    findings: [
      { causeKey: key, severity: "blocker", receiptRef: "t2" },
      { causeKey: minorKey, severity: "minor", receiptRef: "t2" },
    ],
  };
  assert.deepEqual(findingKeys(next.findings), [key]);
  const progress = nextRoundProgress({
    reserved,
    next,
    W: null,
    history: [{ openKeys: [key], findings: reserved.findings }],
  });
  assert.equal(progress.reason, "SAME_BLOCKER");
  assert.deepEqual(progress.nextKeys, [key]);
});

test("omitting history keeps the legacy NEW_BLOCKER_KEYS contract", () => {
  const reserved = {
    status: "CHANGES_REQUESTED",
    verdict: "REJECT",
    findings: [{ causeKey: "IS-1|resume-order|gateway|contradiction", severity: "blocker" }],
  };
  const next = {
    status: "CHANGES_REQUESTED",
    verdict: "REJECT",
    findings: [{ causeKey: "IS-2|receipt-binding|receipt|regression", severity: "blocker" }],
  };
  const progress = nextRoundProgress({ reserved, next, W: null });
  assert.equal(progress.reason, "NEW_BLOCKER_KEYS");
  assert.equal(progress.allow, true);
});

test("lead-only findings never open or advance a blocker", () => {
  const leadKey = "IS-1|resume-order|gateway|contradiction";
  assert.deepEqual(findingKeys([{ submittedBy: "lead", causeKey: leadKey, severity: "blocker", receiptRef: "t" }]), []);
  const ledger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const receipt = makeReceipt({ raw: RAW_A, taskId: "task-lead" });
  const round = ledger.recordRound({
    receipt,
    snapshot: SNAPSHOT_V1,
    findings: [{ submittedBy: "lead", causeKey: leadKey, severity: "blocker", receiptRef: "task-lead" }],
  });
  assert.deepEqual(round.openKeys, ["md:id:1"]);
});

test("a key closed earlier that returns is reopened oscillation", () => {
  const reserved = {
    status: "CHANGES_REQUESTED",
    verdict: "REJECT",
    findings: [{ causeKey: "md:id:2", severity: "blocker", markdownItem: true, note: "[B2] Stale anchor accepted" }],
  };
  const next = makeReceipt({ raw: RAW_A, taskId: "task-r4" });
  const progress = nextRoundProgress({
    reserved,
    next,
    W: null,
    history: [{ openKeys: [], closedKeys: ["md:id:1"], findings: [] }],
  });
  assert.equal(progress.reason, "OSCILLATION");
  assert.deepEqual(progress.reopened, ["md:id:1"]);
  assert.deepEqual(progress.reappeared, ["md:id:1"]);
});

test("unverified findings never become fresh blockers", () => {
  const reserved = {
    status: "CHANGES_REQUESTED",
    verdict: "REJECT",
    findings: [{ causeKey: "IS-1|resume-order|gateway|contradiction", severity: "blocker" }],
  };
  const next = {
    status: "CHANGES_REQUESTED",
    verdict: "REJECT",
    findings: [{
      causeKey: "IS-2|receipt-binding|receipt|regression",
      severity: "blocker",
      classification: "evidence-unconfirmed",
    }],
  };
  const progress = nextRoundProgress({
    reserved,
    next,
    W: null,
    history: [{ openKeys: ["IS-1|resume-order|gateway|contradiction"], findings: reserved.findings }],
  });
  assert.equal(progress.reason, "NO_STRUCTURED_FINDINGS");
  assert.deepEqual(progress.nextKeys, []);
  assert.deepEqual(progress.fresh, []);
});

test("roundForReceipt restores open blockers from the bound round", () => {
  const ledger = new ConvergenceLedger({ W: "ws-a::plans/a.md", planSha256: SHA_V1 });
  const first = makeReceipt({ raw: RAW_AB, taskId: "task-r1" });
  ledger.recordRound({ receipt: first, snapshot: SNAPSHOT_V1, findings: first.findings });
  const document = JSON.parse(JSON.stringify(ledger.toJSON()));
  document.open = [];
  const restored = ConvergenceLedger.fromJSON(document);
  assert.deepEqual(restored.openKeys(), []);
  const round = restored.roundForReceipt("task-r1", first.responseSha256);
  assert.ok(round);
  assert.deepEqual(restored.openKeys(), ["md:id:1", "md:id:2"]);
});
