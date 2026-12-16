// allow: SIZE_OK - one focused launch-link harness: the reservation nonce, the
// direct task pair, the host-record fallback and the persisted pre-nonce shape
// must all be exercised through one real resolver/gate surface.
//
// Todo 9 contract:
//   reserve() persists one launchNonce; the forced round prompt carries the same
//   token on its own `PRC-LAUNCH: <nonce>` line.
//   The direct parent task call/result pair still binds without a nonce, and a
//   task call may predate the reservation by up to ten minutes while the task
//   record creation cutoff stays at reservedAt.
//   When the direct link is absent, exactly one completed host task record with
//   the exact reserved role, parent, creation cutoff and launch nonce binds.
//   Zero or two matches fail closed; a running task, a wrong role/parent and an
//   unreadable record stay distinct from proven absence.
//   A missing or invalid reservation creation cutoff refuses before any record.
//   The pinned producer writes no reservation-to-task field, so a pre-nonce
//   reservation leaves same-path/time/role/parent candidates unbound instead of
//   inferring a legacy link.
//
// Synthetic temp roots only: no live state, no model calls, no live ledger edits;
// the pre-nonce controls rewrite only their own temp state file.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

import { gate, handoff } from "../extension.mjs";
import { completeByKey } from "../state.mjs";
import { captureReviewedSnapshot, loadConvergenceLedger, matchLaunchNonce, resolveReviewRound } from "../handoff.mjs";
// The pinned pre-nonce producer source: its reserve() writes no launchNonce.
import { initialize as initializePreNonce, reserve as reservePreNonce } from "./fixtures/pre-nonce-state.mjs";

const PROMPT_PLAN = "sample.md";
const DEFAULT_PLAN = "# Sample plan\n\nBODY-SENTINEL-w4 paragraph.\n\n1. do the work\n";
const ENV_KEYS = [
  "PRC_STATE_ROOT",
  "PRC_WORKSPACE_ROOT",
  "PRC_WORKSPACE_ID",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PRC_OWNER_TRANSCRIPT",
  "OMO_CODING_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
  "SENPI_CODING_AGENT_DIR",
  "PRC_GATE_LOG",
];
const TMP_PREFIX = `prc-w4-${process.pid}-`;
const LIVE_STATE = "C:/Users/USER/.omo-stable-500/home/.omo/agent/plan-review-convergence/state";

const BASELINE_ENV = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const TEMP_ROOTS = new Set();
const ALL_ROOTS = [];

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function ownerRequestText(limit = 5) {
  return `<user-request>Review .omo/plans/${PROMPT_PLAN} for blockers. review limit: ${limit}.</user-request>`;
}

function restoreBaselineEnv() {
  for (const key of ENV_KEYS) {
    const value = BASELINE_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function liveInventory() {
  try {
    const stat = fs.statSync(LIVE_STATE);
    return { exists: true, mtimeMs: stat.mtimeMs, names: fs.readdirSync(LIVE_STATE).sort() };
  } catch {
    return { exists: false, mtimeMs: null, names: [] };
  }
}

const LIVE_BEFORE = liveInventory();

function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  TEMP_ROOTS.add(root);
  ALL_ROOTS.push(root);
  const w = {
    root,
    agent: path.join(root, "agent"),
    ws: path.join(root, "ws"),
    state: path.join(root, "state"),
    sessionId: "owner-w4",
    planName: PROMPT_PLAN,
  };
  w.sessionFile = path.join(w.agent, "sessions", `${w.sessionId}.jsonl`);
  w.planPath = path.join(w.ws, ".omo", "plans", PROMPT_PLAN);
  w.prompt = `Review the work plan at .omo/plans/${PROMPT_PLAN} for contradictions and blocking issues.`;
  fs.mkdirSync(path.dirname(w.sessionFile), { recursive: true });
  fs.mkdirSync(path.dirname(w.planPath), { recursive: true });
  fs.writeFileSync(w.planPath, DEFAULT_PLAN);
  fs.writeFileSync(w.sessionFile, `${[
    { type: "session", id: w.sessionId, cwd: w.ws },
    { type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: ownerRequestText() } },
  ].map((row) => JSON.stringify(row)).join("\n")}\n`);
  process.env.PRC_STATE_ROOT = w.state;
  process.env.PRC_WORKSPACE_ROOT = w.ws;
  process.env.PI_SESSION_ID = w.sessionId;
  process.env.PI_SESSION_FILE = w.sessionFile;
  process.env.OMO_CODING_AGENT_DIR = w.agent;
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.SENPI_CODING_AGENT_DIR;
  delete process.env.PRC_OWNER_TRANSCRIPT;
  delete process.env.PRC_WORKSPACE_ID;
  process.env.PRC_GATE_LOG = path.join(w.root, "gate.log");
  t.after(() => {
    restoreBaselineEnv();
    fs.rmSync(w.root, { recursive: true, force: true });
    TEMP_ROOTS.delete(w.root);
  });
  return w;
}

function appendSession(w, rows) {
  fs.appendFileSync(w.sessionFile, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function readLatest(w) {
  if (!fs.existsSync(w.state)) return null;
  for (const entry of fs.readdirSync(w.state)) {
    const dir = path.join(w.state, entry);
    if (!fs.statSync(dir).isDirectory()) continue;
    const files = fs.readdirSync(dir)
      .filter((name) => /^state-\d+\.json$/u.test(name))
      .sort((left, right) => Number(left.match(/\d+/u)[0]) - Number(right.match(/\d+/u)[0]));
    if (files.length > 0) return JSON.parse(fs.readFileSync(path.join(dir, files.at(-1)), "utf8"));
  }
  return null;
}

function latestStatePath(w) {
  if (!fs.existsSync(w.state)) return null;
  for (const entry of fs.readdirSync(w.state)) {
    const dir = path.join(w.state, entry);
    if (!fs.statSync(dir).isDirectory()) continue;
    const files = fs.readdirSync(dir)
      .filter((name) => /^state-\d+\.json$/u.test(name))
      .sort((left, right) => Number(left.match(/\d+/u)[0]) - Number(right.match(/\d+/u)[0]));
    if (files.length > 0) return path.join(dir, files.at(-1));
  }
  return null;
}

// Simulate a pre-nonce reservation persisted by an older producer.  The state is
// on disk, not an in-memory view; only this temp workspace is rewritten.
function rewriteLatestState(w, mutate) {
  const file = latestStatePath(w);
  assert.ok(file, "no persisted state to rewrite");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  mutate(state);
  fs.writeFileSync(file, `${JSON.stringify(state)}\n`);
  return state;
}

// Use the actual pinned r5 reservation writer, not a rewrite of an r3 state:
// initialize() then reserve() persists a state with no launchNonce field.
function writePreNonceReservation(w, { eventId = "w4r3-prenonce", limit = 5 } = {}) {
  const planSha = sha256File(w.planPath);
  const snapshot = captureReviewedSnapshot({
    stateRoot: w.state,
    planPath: w.planPath,
    planBytes: fs.readFileSync(w.planPath),
  });
  const initialized = initializePreNonce({
    root: w.state,
    workspaceId: w.ws,
    workspaceRoot: w.ws,
    planPath: w.planPath,
    planSha256: planSha,
    explicitLimit: limit,
    firstRequest: {
      eventId,
      promptSha256: "a".repeat(64),
      source: "owner-session",
      sessionFile: w.sessionFile,
      limit: { explicit: limit, source: "owner-request", values: [{ value: limit, token: `review limit: ${limit}` }] },
    },
    anchorRoot: path.join(w.ws, ".omo", "plan-convergence"),
  });
  assert.equal(initialized.ok, true, initialized.reason);
  const reserved = reservePreNonce({
    root: w.state,
    workspaceId: w.ws,
    workspaceRoot: w.ws,
    planPath: w.planPath,
    planSha256: planSha,
    roundNo: 1,
    launchKey: `${w.sessionId}:0:${planSha}`,
    kind: "auto",
    expectedRevision: initialized.state.revision,
    reviewedBodySha256: snapshot.reviewedBodySha256,
    reviewedSnapshotRef: snapshot.reviewedSnapshotRef,
  });
  assert.equal(reserved.ok, true, reserved.reason);
  assert.equal(reserved.state.launchNonce, undefined, "pinned r5 writer must not write a launch nonce");
  return { state: readLatest(w), planSha, snapshot };
}

function runGate(w) {
  try {
    return gate({}, "plan-reviewer", { prompt: w.prompt }, null);
  } catch (error) {
    assert.fail(`gate() threw instead of returning a decision:\n${error?.stack ?? error}`);
  }
}

function resolve(w, state = readLatest(w)) {
  try {
    return resolveReviewRound({
      agentDir: w.agent,
      stateRoot: w.state,
      state,
      planPath: w.planPath,
      currentSha: sha256File(w.planPath),
      parentSessionId: w.sessionId,
      parentSessionFile: w.sessionFile,
      workspaceRoot: w.ws,
    });
  } catch (error) {
    assert.fail(`resolveReviewRound() threw instead of returning a binding:\n${error?.stack ?? error}`);
  }
}

function launchNonceFrom(prompt) {
  const match = /^PRC-LAUNCH: ([A-Za-z0-9][A-Za-z0-9._-]{7,127})$/mu.exec(String(prompt));
  assert.ok(match, `no PRC-LAUNCH line in prompt:\n${String(prompt).slice(-400)}`);
  return match[1];
}

function putHostTask(w, {
  taskId,
  agentType = "plan-reviewer",
  omitAgentType = false,
  prompt,
  raw = "[REJECT]\n## Blocking Issues\n1. Missing guard\n",
  planText = null,
  status = "completed",
  createdOffsetMs = 1000,
  terminalOffsetMs = 2000,
  parentSessionId = w.sessionId,
}) {
  const base = Date.parse(readLatest(w).reservedAt);
  const createdAt = new Date(base + createdOffsetMs).toISOString();
  const terminalAt = new Date(base + terminalOffsetMs).toISOString();
  const childSessionId = `child-${taskId}`;
  const children = path.join(w.ws, ".omo", "senpi-task", "children");
  const tasks = path.join(w.ws, ".omo", "senpi-task", "tasks");
  fs.mkdirSync(children, { recursive: true });
  fs.mkdirSync(tasks, { recursive: true });
  const rows = [
    { type: "session", id: childSessionId, cwd: w.ws, spawnedBy: { taskId, parentSessionId } },
    {
      type: "message",
      timestamp: createdAt,
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: `read-${taskId}`, name: "read", arguments: { path: w.planPath } }],
      },
    },
    {
      type: "message",
      timestamp: createdAt,
      message: {
        role: "toolResult",
        toolCallId: `read-${taskId}`,
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: planText ?? fs.readFileSync(w.planPath, "utf8") }],
      },
    },
    { type: "message", timestamp: terminalAt, message: { role: "assistant", content: [{ type: "text", text: raw }] } },
  ];
  fs.writeFileSync(path.join(children, `${taskId}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const record = {
    task_id: taskId,
    parent_session_id: parentSessionId,
    child_session_id: childSessionId,
    execution_mode: "foreground",
    status,
    created_at: createdAt,
    started_at: createdAt,
    terminal_at: terminalAt,
    final_response: raw,
    spawn_spec: { prompt },
  };
  if (!omitAgentType) record.agent_type = agentType;
  fs.writeFileSync(path.join(tasks, `${taskId}.json`), `${JSON.stringify(record)}\n`);
  return { taskId, childSessionId, createdAt, terminalAt };
}

test("terminal reviewer failure stops exactly once and refuses late binding and owner replay", t => {
  const w = world(t);
  const { prompt } = runGate(w);
  const before = readLatest(w);
  putHostTask(w, { taskId: "st_ab123456", prompt, status: "error", createdOffsetMs: 0, terminalOffsetMs: 0 });
  const denied = runGate(w);
  const stop = readLatest(w);
  assert.equal(stop.stopReason, "ORPHANED_LAUNCH");
  assert.equal(stop.revision, before.revision + 1);
  assert.equal(stop.childReceiptId, null);
  assert.equal(stop.U, before.U);
  assert.equal(stop.roundNo, before.roundNo);
  assert.equal(runGate(w).kind, "deny");
  assert.deepEqual(readLatest(w), stop);
  assert.equal(completeByKey({ root: w.state, key: stop.W, launchKey: stop.launchKey,
    childReceiptId: "st_ab123456" }).ok, false);
  const answer = denied.message.match(/\[PRC_ANSWER [^\]]+\] yes/u)[0];
  appendSession(w, [
    { type: "message", timestamp: new Date().toISOString(),
      message: { role: "toolResult", toolCallId: "denied", content: denied.message } },
    { type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: answer } },
  ]);
  assert.equal(runGate(w).kind, "force");
  const retried = readLatest(w);
  assert.equal(retried.manualUsed, before.manualUsed + 1);
  assert.equal(retried.autoUsed, before.autoUsed);
  assert.notEqual(retried.launchNonce, before.launchNonce);
  assert.equal(runGate(w).kind, "deny");
  assert.deepEqual(readLatest(w), retried);
  // An old prompt may be published after the retry cutoff; even a direct
  // host task link must not override a contradictory launch token.
  putHostTask(w, { taskId: "st_ab123456", prompt });
  appendDirectTaskPair(w, { taskId: "st_ab123456" });
  assert.equal(resolve(w).ok, false);
  assert.deepEqual(readLatest(w), retried);
});

test("age and repeated empty scans cannot replace a publication fence", t => {
  const w = world(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  runGate(w);
  const before = readLatest(w);
  t.mock.timers.tick(60000);
  assert.equal(runGate(w).kind, "deny");
  t.mock.timers.tick(5000);
  assert.match(runGate(w).message, /OPERATOR_RECONCILE_REQUIRED/u);
  assert.deepEqual(readLatest(w), before);
});

// Exercise the actual retry logger in a short-lived writer. Its exhausted
// rename is injected; the log entry, staging bytes and PID lifetime are real.
function exhaustPublication(w, state) {
  const tasks = path.join(w.ws, ".omo", "senpi-task", "tasks");
  fs.mkdirSync(tasks, { recursive: true });
  const file = path.join(tasks, "st_abcd0123.json");
  const retry = new URL("../../task-record-publish-retry/extension.mjs", import.meta.url);
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { createRetryingRename } from ${JSON.stringify(retry.href)};
    import { writeFileSync } from "node:fs";
    const dest = process.argv[1];
    const src = dest + "." + process.pid + ".01234567.tmp";
    writeFileSync(src, JSON.stringify({ ...JSON.parse(process.argv[2]), host_pid: process.pid }));
    const rename = createRetryingRename({ platform: "win32", budgetMs: 0,
      rename() { throw Object.assign(new Error("locked"), { code: "EBUSY" }); } });
    try { rename(src, dest); } catch (error) { if (error.code !== "EBUSY") throw error; }
    await rename.state.pendingLog;
  `, file, JSON.stringify({
    task_id: "st_abcd0123", parent_session_id: w.sessionId, agent_type: "plan-reviewer",
    status: "error", terminal_at: state.reservedAt, created_at: state.reservedAt,
    spawn_spec: { prompt: `PRC-LAUNCH: ${state.launchNonce}` },
  })], { timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
}

for (const race of [false, true]) {
  test(race ? "late publication defeats the second missing scan" : "fenced missing launch requires 60s plus two scans 5s apart", t => {
    const w = world(t);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 50000 });
    const { prompt } = runGate(w);
    const before = readLatest(w);
    exhaustPublication(w, before);
    t.mock.timers.tick(59999);
    assert.equal(runGate(w).kind, "deny");
    t.mock.timers.tick(1);
    assert.equal(runGate(w).kind, "deny");
    t.mock.timers.tick(4999);
    assert.equal(runGate(w).kind, "deny");
    assert.deepEqual(readLatest(w), before);
    if (race) putHostTask(w, { taskId: "st_abcd0123", prompt, status: "running" });
    t.mock.timers.tick(1);
    const result = runGate(w);
    assert.equal(result.kind, "deny");
    if (race) assert.deepEqual(readLatest(w), before);
    else assert.equal(readLatest(w).stopReason, "ORPHANED_LAUNCH", result.message);
  });
}

function appendDirectTaskPair(w, { taskId, callOffsetMs = -37000, resultOffsetMs = -30000, prompt = w.prompt }) {
  const base = Date.parse(readLatest(w).reservedAt);
  const callId = `call-${taskId}`;
  appendSession(w, [
    {
      type: "message",
      timestamp: new Date(base + callOffsetMs).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "task", arguments: { subagent_type: "plan-reviewer", prompt } }],
      },
    },
    {
      type: "message",
      timestamp: new Date(base + resultOffsetMs).toISOString(),
      message: {
        role: "toolResult",
        toolCallId: callId,
        toolName: "task",
        isError: false,
        details: { mode: "spawn", status: "completed", task_id: taskId },
        content: [],
      },
    },
  ]);
}

function appendTaskCall(w, { callId, args, prompt = w.prompt, callOffsetMs = -1000, omitTimestamp = false }) {
  const base = Date.parse(readLatest(w).reservedAt);
  const row = {
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: callId, name: "task", arguments: args ?? { subagent_type: "plan-reviewer", prompt } }],
    },
  };
  if (!omitTimestamp) row.timestamp = new Date(base + callOffsetMs).toISOString();
  appendSession(w, [row]);
}

function appendTaskResult(w, { callId, details = null, isError = false, omitIsError = false, text = "" }) {
  const base = Date.parse(readLatest(w).reservedAt);
  const message = {
    role: "toolResult",
    toolCallId: callId,
    toolName: "task",
    content: text ? [{ type: "text", text }] : [],
  };
  if (!omitIsError) message.isError = isError;
  if (details !== null) message.details = details;
  appendSession(w, [{ type: "message", timestamp: new Date(base + 1000).toISOString(), message }]);
}

function addConfirmedDirectReviewer(w, taskId) {
  appendDirectTaskPair(w, { taskId });
  putHostTask(w, { taskId, prompt: `Review the work plan at ${w.planPath}` });
  return taskId;
}

// ---------------------------------------------------------------------------
// The reservation nonce is the ordinary prompt-to-record link
// ---------------------------------------------------------------------------

test("a reservation prompt carries the persisted nonce that binds its host task", (t) => {
  const w = world(t);
  const forced = runGate(w);
  assert.equal(forced?.kind, "force", forced?.message ?? "");
  const state = readLatest(w);
  assert.match(state.launchNonce, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
  assert.ok(forced.prompt.includes(`PRC-LAUNCH: ${state.launchNonce}`));
  assert.equal(forced.prompt.includes("BODY-SENTINEL"), false);

  putHostTask(w, { taskId: "st_w4_nonce_r1", prompt: forced.prompt });
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, "st_w4_nonce_r1");
  assert.equal(bound.receipt.status, "CHANGES_REQUESTED");
  assert.equal(readLatest(w).childReceiptId, "st_w4_nonce_r1");
  assert.equal(loadConvergenceLedger({ stateRoot: w.state, W: state.W }).rounds.length, 1);
});

test("a bound nonce raises the next gate round with a fresh nonce", (t) => {
  const w = world(t);
  const r1 = runGate(w);
  const firstNonce = readLatest(w).launchNonce;
  putHostTask(w, { taskId: "st_w4_next_r1", prompt: r1.prompt });
  assert.equal(resolve(w).ok, true);

  fs.writeFileSync(w.planPath, "# Plan v2\n\nBODY-SENTINEL-w4-v2\n");
  const r2 = runGate(w);
  assert.equal(r2?.kind, "force", r2?.message ?? "");
  assert.match(r2.prompt, /Round 2: Verify each fix/u);
  const next = readLatest(w);
  assert.notEqual(next.launchNonce, firstNonce);
  assert.equal(launchNonceFrom(r2.prompt), next.launchNonce);
  assert.equal(r2.prompt.includes("BODY-SENTINEL"), false);
});

test("a host record with a different nonce is not bound", (t) => {
  const w = world(t);
  runGate(w);
  putHostTask(w, {
    taskId: "st_w4_wrong_nonce",
    prompt: `Review the work plan at ${w.planPath}\nPRC-LAUNCH: 00000000-0000-4000-8000-000000000000`,
  });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_LINK_MISSING");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("two host records with the same nonce are ambiguous", (t) => {
  const w = world(t);
  const forced = runGate(w);
  putHostTask(w, { taskId: "st_w4_dup_a", prompt: forced.prompt });
  putHostTask(w, { taskId: "st_w4_dup_b", prompt: forced.prompt });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "AMBIGUOUS_LAUNCH");
  assert.deepEqual([...bound.taskIds].sort(), ["st_w4_dup_a", "st_w4_dup_b"]);
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a matching nonce on a running task is not bound", (t) => {
  const w = world(t);
  const forced = runGate(w);
  putHostTask(w, { taskId: "st_w4_running", prompt: forced.prompt, status: "running" });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_TASK_NOT_TERMINAL");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a host task created before the reservation is not bound", (t) => {
  const w = world(t);
  const forced = runGate(w);
  putHostTask(w, { taskId: "st_w4_early", prompt: forced.prompt, createdOffsetMs: -1000 });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_TASK_BEFORE_RESERVATION");
});

test("an unreadable task file makes the nonce fallback incomplete, not absent", (t) => {
  const w = world(t);
  const forced = runGate(w);
  putHostTask(w, { taskId: "st_w4_readable", prompt: forced.prompt });
  fs.writeFileSync(path.join(w.ws, ".omo", "senpi-task", "tasks", "broken.json"), "{not json");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_EVIDENCE_UNREADABLE");
  assert.equal(readLatest(w).childReceiptId, null);
});

// ---------------------------------------------------------------------------
// Role binding: only the exact reserved reviewer can close the reservation
// ---------------------------------------------------------------------------

test("a consultant record carrying the reserved nonce is not a review candidate", (t) => {
  const w = world(t);
  const forced = runGate(w);
  putHostTask(w, { taskId: "st_w4_consult", agentType: "plan-consultant", prompt: forced.prompt });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_ROLE_MISMATCH");
});

test("when both consultant and reviewer complete, only the reviewer binds", (t) => {
  const w = world(t);
  const forced = runGate(w);
  putHostTask(w, { taskId: "st_w4_consult_both", agentType: "plan-consultant", prompt: forced.prompt });
  putHostTask(w, { taskId: "st_w4_review_both", prompt: forced.prompt });
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, "st_w4_review_both");
  assert.equal(bound.record.agent_type, "plan-reviewer");
});

test("a complete reviewer does not win over another running nonce carrier", (t) => {
  const w = world(t);
  const forced = runGate(w);
  putHostTask(w, { taskId: "st_w4_complete", prompt: forced.prompt });
  putHostTask(w, { taskId: "st_w4_still_running", prompt: forced.prompt, status: "running" });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_TASK_NOT_TERMINAL");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a nonce carrier with omitted role evidence is unresolved, not unrelated", (t) => {
  const w = world(t);
  const forced = runGate(w);
  putHostTask(w, { taskId: "st_w4r4_role_ok", prompt: forced.prompt });
  putHostTask(w, { taskId: "st_w4r4_role_missing", prompt: forced.prompt, omitAgentType: true });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_ROLE_UNVERIFIED");
  assert.equal(readLatest(w).childReceiptId, null);
});

// ---------------------------------------------------------------------------
// Direct parent task pair: nonce-free, with a bounded call-time lookback only
// ---------------------------------------------------------------------------

test("a direct task call 37 seconds before the reservation binds after its record", (t) => {
  const w = world(t);
  runGate(w);
  appendDirectTaskPair(w, { taskId: "st_w4_direct" });
  putHostTask(w, { taskId: "st_w4_direct", prompt: `Review the work plan at ${w.planPath}` });
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, "st_w4_direct");
  assert.equal(bound.receipt.status, "CHANGES_REQUESTED");
});

test("a direct task record created before the reservation is not bound", (t) => {
  const w = world(t);
  runGate(w);
  appendDirectTaskPair(w, { taskId: "st_w4_direct_early" });
  putHostTask(w, {
    taskId: "st_w4_direct_early",
    prompt: `Review the work plan at ${w.planPath}`,
    createdOffsetMs: -1000,
  });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_TASK_BEFORE_RESERVATION");
});

test("a launched task with no host record stays unresolved", (t) => {
  const w = world(t);
  runGate(w);
  appendDirectTaskPair(w, { taskId: "st_w4_missing" });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_TASK_NOT_FOUND");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("an unreadable record for the launched task is incomplete, not missing", (t) => {
  const w = world(t);
  runGate(w);
  appendDirectTaskPair(w, { taskId: "st_w4_unreadable" });
  const tasks = path.join(w.ws, ".omo", "senpi-task", "tasks");
  fs.mkdirSync(tasks, { recursive: true });
  fs.writeFileSync(path.join(tasks, "st_w4_unreadable.json"), "{not json");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_EVIDENCE_UNREADABLE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a complete direct reviewer does not win over a contradictory launched record", (t) => {
  const w = world(t);
  runGate(w);
  appendDirectTaskPair(w, { taskId: "st_w4_direct_ok" });
  appendDirectTaskPair(w, { taskId: "st_w4_direct_role" });
  putHostTask(w, { taskId: "st_w4_direct_ok", prompt: `Review the work plan at ${w.planPath}` });
  putHostTask(w, {
    taskId: "st_w4_direct_role",
    agentType: "plan-consultant",
    prompt: `Review the work plan at ${w.planPath}`,
  });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_ROLE_MISMATCH");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a complete direct reviewer binds over an older pre-cutoff launched task", (t) => {
  const w = world(t);
  runGate(w);
  appendDirectTaskPair(w, { taskId: "st_w4_direct_current" });
  appendDirectTaskPair(w, { taskId: "st_w4_direct_older" });
  putHostTask(w, { taskId: "st_w4_direct_current", prompt: `Review the work plan at ${w.planPath}` });
  putHostTask(w, {
    taskId: "st_w4_direct_older",
    prompt: `Review the work plan at ${w.planPath}`,
    createdOffsetMs: -1000,
  });
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, "st_w4_direct_current");
});

test("a pending relevant direct call blocks a confirmed direct reviewer", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r4_pending", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  addConfirmedDirectReviewer(w, "st_w4r4_confirmed_pending");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_PENDING");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("an uncertain direct dispatch blocks a confirmed direct reviewer", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r4_uncertain", args: { prompt: w.prompt } });
  addConfirmedDirectReviewer(w, "st_w4r4_confirmed_uncertain");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_DISPATCH_UNCERTAIN");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("an incomplete relevant result blocks a confirmed direct reviewer", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r4_incomplete", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, { callId: "call_w4r4_incomplete", details: { mode: "spawn", status: "running" } });
  addConfirmedDirectReviewer(w, "st_w4r4_confirmed_incomplete");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a definitive no-spawn relevant call does not block a confirmed direct reviewer", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r4_denied", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, { callId: "call_w4r4_denied", details: { mode: "spawn", status: "denied", task_id: "" } });
  const taskId = addConfirmedDirectReviewer(w, "st_w4r4_confirmed_denied");
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, taskId);
});

test("an explicit unrelated task call does not block a confirmed direct reviewer", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r4_other", args: { subagent_type: "omo-executor", prompt: w.prompt } });
  appendTaskResult(w, { callId: "call_w4r4_other", details: { mode: "spawn", status: "completed", task_id: "st_w4r4_other" } });
  const taskId = addConfirmedDirectReviewer(w, "st_w4r4_confirmed_other");
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, taskId);
});

test("an uncertain call with a definitive no-spawn result does not block", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r4_uncertain_denied", args: { prompt: w.prompt } });
  appendTaskResult(w, { callId: "call_w4r4_uncertain_denied", details: { mode: "spawn", status: "denied", task_id: "" } });
  const taskId = addConfirmedDirectReviewer(w, "st_w4r4_confirmed_uncertain_denied");
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, taskId);
});

test("a relevant call with missing prompt evidence blocks a confirmed reviewer", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r4_no_prompt", args: { subagent_type: "plan-reviewer" } });
  appendTaskResult(w, { callId: "call_w4r4_no_prompt", details: { mode: "spawn", status: "completed", task_id: "st_w4r4_no_prompt" } });
  addConfirmedDirectReviewer(w, "st_w4r4_confirmed_no_prompt");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_CALL_PROMPT_MISSING");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a relevant call with missing timestamp evidence blocks a confirmed reviewer", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r4_no_time", args: { subagent_type: "plan-reviewer", prompt: w.prompt }, omitTimestamp: true });
  addConfirmedDirectReviewer(w, "st_w4r4_confirmed_no_time");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_CALL_TIME_INVALID");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("an uncertain direct call with no launched task is unresolved at zero candidates", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r4_zero_uncertain", args: { prompt: w.prompt } });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_DISPATCH_UNCERTAIN");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a pending relevant call with no launched task is unresolved at zero candidates", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r4_zero_pending", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_PENDING");
  assert.equal(readLatest(w).childReceiptId, null);
});

// ---------------------------------------------------------------------------
// Producer result units, legacy markers and batch attribution
// ---------------------------------------------------------------------------

test("a denied result with a non-empty task id is contradictory and blocks", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r5_denied_id", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, { callId: "call_w4r5_denied_id", details: { mode: "spawn", status: "denied", task_id: "st_w4r5_denied_id" } });
  addConfirmedDirectReviewer(w, "st_w4r5_confirmed_denied_id");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("an error result with an empty task id is unresolved, not a pre-start no-spawn", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r5_error_empty", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, { callId: "call_w4r5_error_empty", details: { mode: "spawn", status: "error", task_id: "" } });
  addConfirmedDirectReviewer(w, "st_w4r5_confirmed_error_empty");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("an unfamiliar result mode with a task id is unresolved", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r5_mode", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, { callId: "call_w4r5_mode", details: { mode: "mystery", status: "running", task_id: "st_w4r5_mode" } });
  addConfirmedDirectReviewer(w, "st_w4r5_confirmed_mode");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a task result marked isError is unresolved, not a no-spawn", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r5_iserror", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, { callId: "call_w4r5_iserror", details: { error: { code: "x", message: "y" } }, isError: true });
  addConfirmedDirectReviewer(w, "st_w4r5_confirmed_iserror");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a confirmed invalid_arguments pre-start result does not block", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r5_invalid_args", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, { callId: "call_w4r5_invalid_args", details: { mode: "spawn", status: "invalid_arguments", task_id: "" } });
  const taskId = addConfirmedDirectReviewer(w, "st_w4r5_confirmed_invalid_args");
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, taskId);
});

test("malformed structured details are not overridden by legacy text", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r5_bad_details", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, {
    callId: "call_w4r5_bad_details",
    details: [],
    text: "[task_id: st_w4r5_text_marker - continue with task_send(to=\"st_w4r5_text_marker\", message=\"...\")]",
  });
  putHostTask(w, { taskId: "st_w4r5_text_marker", prompt: `Review the work plan at ${w.planPath}` });
  addConfirmedDirectReviewer(w, "st_w4r5_confirmed_bad_details");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("an unambiguous legacy Started task marker links the named task", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r5_legacy", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  const legacyId = "legacy-task.1";
  appendTaskResult(w, {
    callId: "call_w4r5_legacy",
    text: `Started task Reviewer (${legacyId}, completed). Completion is automatically delivered. End your turn if no independent work remains.`,
  });
  putHostTask(w, { taskId: legacyId, prompt: `Review the work plan at ${w.planPath}` });
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, legacyId);
});

test("two different legacy task markers are ambiguous", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r5_legacy_ambiguous", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, {
    callId: "call_w4r5_legacy_ambiguous",
    text: "[task_id: st_w4r5_a - continue with task_send(to=\"st_w4r5_a\", message=\"...\")]\n\n[task_id: st_w4r5_b - continue with task_send(to=\"st_w4r5_b\", message=\"...\")]",
  });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_AMBIGUOUS");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a multi-item batch uses the relevant item id, not the top-level id", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, {
    callId: "call_w4r5_batch",
    args: {
      tasks: [
        { subagent_type: "omo-executor", prompt: w.prompt },
        { subagent_type: "plan-reviewer", prompt: w.prompt },
      ],
    },
  });
  appendTaskResult(w, {
    callId: "call_w4r5_batch",
    details: {
      mode: "spawn",
      status: "running",
      task_id: "st_w4r5_first_other",
      items: [
        { task_id: "st_w4r5_first_other", subagent_type: "omo-executor", status: "running" },
        { task_id: "st_w4r5_relevant", subagent_type: "plan-reviewer", status: "running" },
      ],
    },
  });
  putHostTask(w, { taskId: "st_w4r5_relevant", prompt: `Review the work plan at ${w.planPath}` });
  putHostTask(w, { taskId: "st_w4r5_first_other", prompt: `Review the work plan at ${w.planPath}` });
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, "st_w4r5_relevant");
});

test("a multi-item batch without role attribution stays unresolved", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, {
    callId: "call_w4r5_batch_no_role",
    args: {
      tasks: [
        { subagent_type: "omo-executor", prompt: w.prompt },
        { subagent_type: "plan-reviewer", prompt: w.prompt },
      ],
    },
  });
  appendTaskResult(w, {
    callId: "call_w4r5_batch_no_role",
    details: {
      mode: "spawn",
      status: "running",
      task_id: "st_w4r5_batch_top",
      items: [
        { task_id: "st_w4r5_batch_top", status: "running" },
        { task_id: "st_w4r5_batch_other", status: "running" },
      ],
    },
  });
  putHostTask(w, { taskId: "st_w4r5_batch_top", prompt: `Review the work plan at ${w.planPath}` });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_BATCH_ATTRIBUTION_UNCERTAIN");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a single-item batch links its item", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, {
    callId: "call_w4r5_batch_one",
    args: { tasks: [{ subagent_type: "plan-reviewer", prompt: w.prompt }] },
  });
  appendTaskResult(w, {
    callId: "call_w4r5_batch_one",
    details: {
      mode: "spawn",
      status: "running",
      task_id: "st_w4r5_batch_one",
      items: [{ task_id: "st_w4r5_batch_one", subagent_type: "plan-reviewer", status: "running" }],
    },
  });
  putHostTask(w, { taskId: "st_w4r5_batch_one", prompt: `Review the work plan at ${w.planPath}` });
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, "st_w4r5_batch_one");
});

test("an errored single result with a valid task id is unresolved", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r6_error_single", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, {
    callId: "call_w4r6_error_single",
    details: { mode: "spawn", status: "completed", task_id: "st_w4r6_error_single" },
    isError: true,
  });
  putHostTask(w, { taskId: "st_w4r6_error_single", prompt: `Review the work plan at ${w.planPath}` });
  addConfirmedDirectReviewer(w, "st_w4r6_confirmed_error_single");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("an errored batch result with a valid item is unresolved", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, {
    callId: "call_w4r6_error_batch",
    args: { tasks: [{ subagent_type: "plan-reviewer", prompt: w.prompt }] },
  });
  appendTaskResult(w, {
    callId: "call_w4r6_error_batch",
    details: {
      mode: "spawn",
      status: "running",
      task_id: "st_w4r6_error_batch",
      items: [{ task_id: "st_w4r6_error_batch", subagent_type: "plan-reviewer", status: "running" }],
    },
    isError: true,
  });
  putHostTask(w, { taskId: "st_w4r6_error_batch", prompt: `Review the work plan at ${w.planPath}` });
  addConfirmedDirectReviewer(w, "st_w4r6_confirmed_error_batch");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a mode-absent structured result is unresolved", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r6_no_mode", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, {
    callId: "call_w4r6_no_mode",
    details: { status: "completed", task_id: "st_w4r6_no_mode" },
  });
  putHostTask(w, { taskId: "st_w4r6_no_mode", prompt: `Review the work plan at ${w.planPath}` });
  addConfirmedDirectReviewer(w, "st_w4r6_confirmed_no_mode");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a batch result without structured details does not take legacy text", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, {
    callId: "call_w4r6_batch_text",
    args: { tasks: [{ subagent_type: "plan-reviewer", prompt: w.prompt }] },
  });
  appendTaskResult(w, {
    callId: "call_w4r6_batch_text",
    text: "Started task Reviewer (st_w4r6_batch_text, completed). Completion is automatically delivered. End your turn if no independent work remains.",
  });
  putHostTask(w, { taskId: "st_w4r6_batch_text", prompt: `Review the work plan at ${w.planPath}` });
  addConfirmedDirectReviewer(w, "st_w4r6_confirmed_batch_text");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a sole batch item with a different role does not link", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, {
    callId: "call_w4r6_sole_role",
    args: { tasks: [{ subagent_type: "plan-reviewer", prompt: w.prompt }] },
  });
  appendTaskResult(w, {
    callId: "call_w4r6_sole_role",
    details: {
      mode: "spawn",
      status: "running",
      task_id: "st_w4r6_sole_role",
      items: [{ task_id: "st_w4r6_sole_role", subagent_type: "omo-executor", status: "running" }],
    },
  });
  putHostTask(w, { taskId: "st_w4r6_sole_role", prompt: `Review the work plan at ${w.planPath}` });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_BATCH_ATTRIBUTION_UNCERTAIN");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a sole batch item with category metadata does not link", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, {
    callId: "call_w4r6_sole_category",
    args: { tasks: [{ subagent_type: "plan-reviewer", prompt: w.prompt }] },
  });
  appendTaskResult(w, {
    callId: "call_w4r6_sole_category",
    details: {
      mode: "spawn",
      status: "running",
      task_id: "st_w4r6_sole_category",
      items: [{ task_id: "st_w4r6_sole_category", category: "quick", status: "running" }],
    },
  });
  putHostTask(w, { taskId: "st_w4r6_sole_category", prompt: `Review the work plan at ${w.planPath}` });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_BATCH_ATTRIBUTION_UNCERTAIN");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("an uncertain batch-shaped pre-start denial is unresolved", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, {
    callId: "call_w4r6_batch_uncertain",
    args: {
      tasks: [
        { subagent_type: "plan-reviewer", prompt: w.prompt },
        { subagent_type: "plan-reviewer", prompt: w.prompt },
      ],
    },
  });
  appendTaskResult(w, {
    callId: "call_w4r6_batch_uncertain",
    details: { mode: "spawn", status: "denied", task_id: "" },
  });
  addConfirmedDirectReviewer(w, "st_w4r6_confirmed_batch_uncertain");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_DISPATCH_UNCERTAIN");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a batch result with fewer items than the call is unresolved", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, {
    callId: "call_w4r6_few_items",
    args: {
      tasks: [
        { subagent_type: "omo-executor", prompt: w.prompt },
        { subagent_type: "plan-reviewer", prompt: w.prompt },
      ],
    },
  });
  appendTaskResult(w, {
    callId: "call_w4r6_few_items",
    details: {
      mode: "spawn",
      status: "running",
      task_id: "st_w4r6_few",
      items: [{ task_id: "st_w4r6_few", subagent_type: "plan-reviewer", status: "running" }],
    },
  });
  putHostTask(w, { taskId: "st_w4r6_few", prompt: `Review the work plan at ${w.planPath}` });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_BATCH_ATTRIBUTION_UNCERTAIN");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a batch-shaped result on a single call is unresolved", (t) => {
  const w = world(t);
  runGate(w);
  appendTaskCall(w, { callId: "call_w4r6_single_items", args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
  appendTaskResult(w, {
    callId: "call_w4r6_single_items",
    details: { mode: "spawn", status: "denied", task_id: "", items: [] },
  });
  addConfirmedDirectReviewer(w, "st_w4r6_confirmed_single_items");
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("the result envelope distinguishes omitted, false, true and malformed isError values", (t) => {
  const cases = [
    { label: "omitted", omitIsError: true, value: undefined, accepted: true },
    { label: "false", omitIsError: false, value: false, accepted: true },
    { label: "true", omitIsError: false, value: true, accepted: false },
    { label: "string", omitIsError: false, value: "false", accepted: false },
    { label: "number", omitIsError: false, value: 0, accepted: false },
    { label: "null", omitIsError: false, value: null, accepted: false },
    { label: "object", omitIsError: false, value: {}, accepted: false },
  ];
  for (const [index, entry] of cases.entries()) {
    const w = world(t);
    runGate(w);
    const taskId = `st_w4r7_${index}`;
    const callId = `call_w4r7_${index}`;
    appendTaskCall(w, { callId, args: { subagent_type: "plan-reviewer", prompt: w.prompt } });
    appendTaskResult(w, {
      callId,
      details: { mode: "spawn", status: "completed", task_id: taskId },
      isError: entry.value,
      omitIsError: entry.omitIsError,
    });
    putHostTask(w, { taskId, prompt: `Review the work plan at ${w.planPath}` });
    const bound = resolve(w);
    assert.equal(bound.ok, entry.accepted, entry.label);
    if (entry.accepted) {
      assert.equal(bound.record.task_id, taskId, entry.label);
    } else {
      assert.equal(bound.reason, "LAUNCH_RESULT_INCOMPLETE", entry.label);
      assert.equal(readLatest(w).childReceiptId, null, entry.label);
    }
  }
});

test("a nonce-bound rejection reaches the handoff surface as unverified", (t) => {
  const w = world(t);
  const forced = runGate(w);
  putHostTask(w, { taskId: "st_w4_handoff", prompt: forced.prompt });
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  const handed = handoff({}, "omo-executor", { prompt: `execute plan .omo/plans/${w.planName} now` }, null);
  const text = typeof handed === "string" ? handed : handed?.prompt;
  assert.ok(String(text).includes("[PRC_HANDOFF UNVERIFIED"), String(text).slice(0, 300));
  assert.ok(String(text).includes("reason=NOT_APPROVED"), String(text).slice(0, 300));
  assert.ok(String(text).includes(`receipt=st_w4_handoff`), String(text).slice(0, 300));
});

// ---------------------------------------------------------------------------
// Pinned r5 pre-nonce writer: affirmative direct linkage only, nested stays unbound
// ---------------------------------------------------------------------------

test("the pinned r5 pre-nonce writer binds an affirmative direct task and opens R2", (t) => {
  const w = world(t);
  writePreNonceReservation(w);
  appendDirectTaskPair(w, { taskId: "st_w4r3_prenonce_direct" });
  putHostTask(w, { taskId: "st_w4r3_prenonce_direct", prompt: `Review the work plan at ${w.planPath}` });
  const bound = resolve(w);
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.record.task_id, "st_w4r3_prenonce_direct");
  assert.equal(readLatest(w).childReceiptId, "st_w4r3_prenonce_direct");

  fs.writeFileSync(w.planPath, "# Plan v2\n\nBODY-SENTINEL-w4r3\n");
  const r2 = runGate(w);
  assert.equal(r2?.kind, "force", r2?.message ?? "");
  assert.match(r2.prompt, /Round 2: Verify each fix/u);
  assert.ok(readLatest(w).launchNonce, "the r3 follow-up reservation must carry a nonce");
});

test("the pinned r5 pre-nonce writer leaves a same-path host record unbound", (t) => {
  const w = world(t);
  writePreNonceReservation(w);
  putHostTask(w, { taskId: "st_w4r3_weak", prompt: `Review the work plan at ${w.planPath}` });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_LINK_MISSING");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("the unresolved historical nested instance remains unbound", (t) => {
  const w = world(t);
  writePreNonceReservation(w);
  const basePlan = path.join(w.ws, ".omo", "plans", "base.md");
  fs.writeFileSync(basePlan, "# Base plan\n");
  putHostTask(w, { taskId: "st_w4r3_nested", prompt: `Review the work plan at ${basePlan}` });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_LINK_MISSING");
  assert.equal(readLatest(w).childReceiptId, null);
  const gated = runGate(w);
  assert.equal(gated?.kind, "deny", gated?.message ?? "");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("a pinned r5 pre-nonce reservation leaves a running direct record unbound", (t) => {
  const w = world(t);
  writePreNonceReservation(w);
  appendDirectTaskPair(w, { taskId: "st_w4r3_prenonce_running" });
  putHostTask(w, {
    taskId: "st_w4r3_prenonce_running",
    prompt: `Review the work plan at ${w.planPath}`,
    status: "running",
  });
  const bound = resolve(w);
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_TASK_NOT_TERMINAL");
  assert.equal(readLatest(w).childReceiptId, null);
});

test("an invalid cutoff on a pinned r5 pre-nonce reservation refuses before linkage", (t) => {
  const w = world(t);
  writePreNonceReservation(w);
  putHostTask(w, { taskId: "st_w4r3_bad_cutoff", prompt: `Review the work plan at ${w.planPath}` });
  rewriteLatestState(w, (state) => { state.reservedAt = "not-a-time"; });
  const bound = resolve(w, readLatest(w));
  assert.equal(bound.ok, false);
  assert.equal(bound.reason, "LAUNCH_CUTOFF_INVALID");
  assert.equal(readLatest(w).childReceiptId, null);
});

// ---------------------------------------------------------------------------
// Pure matcher: the token is exact, never a substring
// ---------------------------------------------------------------------------

test("matchLaunchNonce distinguishes exact, absent, filtered, unresolved and uncertain evidence", () => {
  const since = "2026-11-28T19:51:49.110Z";
  const base = {
    task_id: "st_pure",
    agent_type: "plan-reviewer",
    parent_session_id: "parent-1",
    child_session_id: "child-pure",
    status: "completed",
    created_at: "2026-11-28T19:51:49.163Z",
    terminal_at: "2026-11-28T19:54:09.236Z",
  };
  const nonce = "123e4567-e89b-12d3-a456-426614174000";
  const record = { ...base, spawn_spec: { prompt: `Review the work plan.\nPRC-LAUNCH: ${nonce}` } };
  assert.equal(matchLaunchNonce([record], { nonce, parentSessionId: "parent-1", since }).ok, true);
  assert.equal(matchLaunchNonce([record], { nonce: `${nonce}-copy`, parentSessionId: "parent-1", since }).reason, "LAUNCH_LINK_MISSING");
  assert.equal(matchLaunchNonce([record], { nonce, parentSessionId: "parent-2", since }).reason, "LAUNCH_PARENT_MISMATCH");
  assert.equal(matchLaunchNonce([{ ...record, agent_type: "plan-consultant" }], { nonce, parentSessionId: "parent-1", since }).reason, "LAUNCH_ROLE_MISMATCH");
  const badCutoff = matchLaunchNonce([record], { nonce, parentSessionId: "parent-1", since: "not-a-time" });
  assert.equal(badCutoff.ok, false);
  assert.equal(badCutoff.reason, "LAUNCH_CUTOFF_INVALID");
  assert.equal(badCutoff.classification, "unreadable");
  const running = matchLaunchNonce([{ ...record, status: "running" }], { nonce, parentSessionId: "parent-1", since });
  assert.equal(running.reason, "LAUNCH_TASK_NOT_TERMINAL");
  assert.equal(running.classification, "unresolved");
  const early = matchLaunchNonce([{ ...record, created_at: "2026-11-28T19:00:00.000Z" }], { nonce, parentSessionId: "parent-1", since });
  assert.equal(early.reason, "LAUNCH_TASK_BEFORE_RESERVATION");
  assert.equal(early.classification, "filtered");
  const badTime = matchLaunchNonce([{ ...record, created_at: undefined }], { nonce, parentSessionId: "parent-1", since });
  assert.equal(badTime.reason, "LAUNCH_TASK_TIME_INVALID");
  assert.equal(badTime.classification, "uncertain");
  const consultant = { ...record, task_id: "st_pure_consult", agent_type: "plan-consultant" };
  assert.equal(matchLaunchNonce([record, consultant], { nonce, parentSessionId: "parent-1", since }).record.task_id, "st_pure");
  const different = { ...record, task_id: "st_pure_other", spawn_spec: { prompt: `Review.\nPRC-LAUNCH: ${nonce}-other` } };
  assert.equal(matchLaunchNonce([record, different], { nonce, parentSessionId: "parent-1", since }).record.task_id, "st_pure");
  const mixedRunning = matchLaunchNonce([record, { ...record, task_id: "st_pure_running", status: "running" }], { nonce, parentSessionId: "parent-1", since });
  assert.equal(mixedRunning.ok, false);
  assert.equal(mixedRunning.reason, "LAUNCH_TASK_NOT_TERMINAL");
  const mixedEarly = matchLaunchNonce([record, { ...record, task_id: "st_pure_early", created_at: "2026-11-28T19:00:00.000Z" }], { nonce, parentSessionId: "parent-1", since });
  assert.equal(mixedEarly.ok, false);
  assert.equal(mixedEarly.reason, "LAUNCH_TASK_BEFORE_RESERVATION");
  const mixedParent = matchLaunchNonce([record, { ...record, task_id: "st_pure_parent", parent_session_id: "parent-2" }], { nonce, parentSessionId: "parent-1", since });
  assert.equal(mixedParent.ok, false);
  assert.equal(mixedParent.reason, "LAUNCH_PARENT_MISMATCH");
  const noRole = { ...record, task_id: "st_pure_no_role" };
  delete noRole.agent_type;
  const noRoleOutcome = matchLaunchNonce([noRole], { nonce, parentSessionId: "parent-1", since });
  assert.equal(noRoleOutcome.ok, false);
  assert.equal(noRoleOutcome.reason, "LAUNCH_ROLE_UNVERIFIED");
  assert.equal(noRoleOutcome.classification, "uncertain");
  const emptyRoleOutcome = matchLaunchNonce([{ ...record, task_id: "st_pure_empty_role", agent_type: "" }], { nonce, parentSessionId: "parent-1", since });
  assert.equal(emptyRoleOutcome.reason, "LAUNCH_ROLE_UNVERIFIED");
  const numericRoleOutcome = matchLaunchNonce([{ ...record, task_id: "st_pure_numeric_role", agent_type: 42 }], { nonce, parentSessionId: "parent-1", since });
  assert.equal(numericRoleOutcome.reason, "LAUNCH_ROLE_UNVERIFIED");
  const mixedNoRole = matchLaunchNonce([record, noRole], { nonce, parentSessionId: "parent-1", since });
  assert.equal(mixedNoRole.ok, false);
  assert.equal(mixedNoRole.reason, "LAUNCH_ROLE_UNVERIFIED");
  const paddedRole = matchLaunchNonce([{ ...record, task_id: "st_pure_padded", agent_type: " plan-reviewer " }], { nonce, parentSessionId: "parent-1", since });
  assert.equal(paddedRole.reason, "LAUNCH_ROLE_UNVERIFIED");
  const whitespaceRole = matchLaunchNonce([{ ...record, task_id: "st_pure_ws", agent_type: " " }], { nonce, parentSessionId: "parent-1", since });
  assert.equal(whitespaceRole.reason, "LAUNCH_ROLE_UNVERIFIED");
});

// ---------------------------------------------------------------------------
// Isolation
// ---------------------------------------------------------------------------

test("all launch-nonce workspaces are temp-scoped and live PRC state is untouched", (t) => {
  assert.equal(TEMP_ROOTS.size, 0, "a test workspace was not cleaned up");
  for (const root of ALL_ROOTS) {
    assert.ok(root.startsWith(os.tmpdir()), `temp root escaped os.tmpdir: ${root}`);
    const normalizedRoot = root.replaceAll("\\", "/").toLowerCase();
    const normalizedLive = LIVE_STATE.replaceAll("\\", "/").toLowerCase();
    assert.equal(normalizedRoot.startsWith(normalizedLive), false);
  }
  for (const key of ENV_KEYS) {
    assert.equal(process.env[key], BASELINE_ENV[key], `test leaked env ${key}`);
  }
  const after = liveInventory();
  assert.deepEqual(after.names, LIVE_BEFORE.names, "live PRC state gained or lost an entry during the run");
  t.diagnostic(`live PRC state mtime before=${LIVE_BEFORE.mtimeMs} after=${after.mtimeMs} entries=${after.names.length}`);
});
