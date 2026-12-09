// Regression: a second stop after a manual round must get its own approval.
//
// state.mjs used to fall back to the legacy global one-shot whenever
// state.stopRevision was null, even though the ledger already recorded
// manualForStop for earlier stops.  A rejected or inconclusive manual round
// leaves stopRevision null, so the next round was denied MANUAL_EXHAUSTED
// forever despite a fresh owner question and an explicit approval.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { gate } from "../extension.mjs";
import { completeByKey, logicalKey, reserve, SCHEMA } from "../state.mjs";

const PROMPT_PLAN = "sample.md";
const DEFAULT_PLAN = "# Sample plan\n\nBODY-SENTINEL-manual-stop paragraph.\n\n1. do the work\n";
const REJECT_RAW = "[REJECT]\n\n**차단 사항**\n\n1. [B12] The archive list still publishes unverified clips.\n";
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
const BASELINE_ENV = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const PLAN_SHA = "f".repeat(64);

function tempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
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

function reserveArgs(root, { planPath = "plans/a.md", launchKey = "manual-r6", ownerEventId = "evt-r6", kind = "manual" } = {}) {
  return {
    root,
    workspaceId: "ws-a",
    workspaceRoot: root,
    planPath,
    planSha256: PLAN_SHA,
    roundNo: 1,
    launchKey,
    kind,
    ownerEventId,
    allowStopped: true,
  };
}

test("stop-scoped ledger lets the next stop revision use a fresh manual approval", (t) => {
  const root = tempRoot(t, "prc-manual-stop-");
  const key = logicalKey({ workspaceId: "ws-a", workspaceRoot: root, planPath: "plans/a.md" }).key;
  // The live incident shape: revision 10 completed a manual round for stop 8;
  // stopRevision is null because no markStop() wrote a new explicit stop.
  writeStateFile(root, key, 0, { status: "ready" });
  writeStateFile(root, key, 8, { status: "stopped", stopRevision: 8 });
  writeStateFile(root, key, 9, {
    status: "reserved",
    lastKind: "manual",
    stopRevision: null,
    manualUsed: 1,
    manualForStop: 8,
    usedOwnerEventIds: ["evt-r5"],
  });
  writeStateFile(root, key, 10, {
    status: "completed",
    lastKind: "manual",
    stopRevision: null,
    manualUsed: 1,
    manualForStop: 8,
    usedOwnerEventIds: ["evt-r5"],
  });

  const allowed = reserve(reserveArgs(root));
  assert.equal(allowed.ok, true, allowed.reason);
  assert.equal(allowed.state.revision, 11);
  assert.equal(allowed.state.manualUsed, 2);
  assert.equal(allowed.state.manualForStop, 10, "the new stop revision is the revision being reviewed");
  assert.equal(allowed.state.lastKind, "manual");
});

test("the same explicit stop revision still allows only one manual round", (t) => {
  const root = tempRoot(t, "prc-manual-same-");
  const key = logicalKey({ workspaceId: "ws-a", workspaceRoot: root, planPath: "plans/a.md" }).key;
  writeStateFile(root, key, 0, { status: "ready" });
  writeStateFile(root, key, 1, { status: "stopped", stopRevision: 1 });
  writeStateFile(root, key, 2, {
    status: "completed",
    lastKind: "manual",
    stopRevision: 1,
    manualUsed: 1,
    manualForStop: 1,
    usedOwnerEventIds: ["evt-r5"],
  });

  const denied = reserve(reserveArgs(root, { launchKey: "manual-second", ownerEventId: "evt-new" }));
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "MANUAL_EXHAUSTED");
});

test("a legacy ledger without stop-scoped fields keeps the global one-shot", (t) => {
  const root = tempRoot(t, "prc-manual-legacy-");
  const key = logicalKey({ workspaceId: "ws-a", workspaceRoot: root, planPath: "plans/a.md" }).key;
  writeStateFile(root, key, 0, { status: "ready" });
  writeStateFile(root, key, 1, {
    status: "completed",
    stopRevision: null,
    manualUsed: 1,
    manualForStop: null,
    usedOwnerEventIds: ["evt-old"],
  });

  const denied = reserve(reserveArgs(root, { ownerEventId: "evt-new" }));
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "MANUAL_EXHAUSTED");
});

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function ownerRequestText(planName) {
  return `<user-request>Review .omo/plans/${planName} for blockers.</user-request>`;
}

function restoreBaselineEnv() {
  for (const key of ENV_KEYS) {
    const value = BASELINE_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `prc-manual-e2e-${process.pid}-`));
  const w = {
    root,
    agent: path.join(root, "agent"),
    ws: path.join(root, "ws"),
    state: path.join(root, "state"),
    sessionId: "owner-session-manual",
    planName: PROMPT_PLAN,
  };
  w.sessionFile = path.join(w.agent, "sessions", `${w.sessionId}.jsonl`);
  w.planPath = path.join(w.ws, ".omo", "plans", w.planName);
  w.prompt = `Review the work plan at .omo/plans/${w.planName} for contradictions and blocking issues.`;
  fs.mkdirSync(path.dirname(w.sessionFile), { recursive: true });
  fs.mkdirSync(path.dirname(w.planPath), { recursive: true });
  fs.writeFileSync(w.planPath, DEFAULT_PLAN);
  writeOwner(w);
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
  });
  return w;
}

function writeOwner(w) {
  const rows = [
    { type: "session", id: w.sessionId, cwd: w.ws },
    { type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: ownerRequestText(w.planName) } },
  ];
  fs.writeFileSync(w.sessionFile, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function appendSession(w, rows) {
  const lines = fs.readFileSync(w.sessionFile, "utf8").split(/\r?\n/u).filter((line) => line.trim().length > 0);
  const parsed = lines.map((line) => JSON.parse(line));
  fs.writeFileSync(w.sessionFile, `${[...parsed, ...rows].map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function readLatest(w) {
  if (!fs.existsSync(w.state)) return null;
  for (const entry of fs.readdirSync(w.state)) {
    const dir = path.join(w.state, entry);
    if (!fs.statSync(dir).isDirectory()) continue;
    const files = fs.readdirSync(dir)
      .filter((name) => /^state-\d+\.json$/u.test(name))
      .sort((left, right) => Number(left.match(/\d+/u)[0]) - Number(right.match(/\d+/u)[0]));
    if (files.length === 0) continue;
    return JSON.parse(fs.readFileSync(path.join(dir, files.at(-1)), "utf8"));
  }
  return null;
}

function runGate(w) {
  try {
    return gate({}, "plan-reviewer", { prompt: w.prompt }, null);
  } catch (error) {
    assert.fail(`gate() threw instead of returning a decision:\n${error?.stack ?? error}`);
  }
}

function assertDeny(result, prefix) {
  assert.equal(result?.kind, "deny", `expected a deny, got ${JSON.stringify(result)?.slice(0, 300)}`);
  assert.ok(
    String(result.message).startsWith(prefix),
    `expected message prefix ${prefix}, got ${String(result.message).slice(0, 300)}`,
  );
}

function putTask(w, {
  taskId,
  childSessionId,
  planText,
  raw,
  createdAt,
  terminalAt,
}) {
  const children = path.join(w.ws, ".omo", "senpi-task", "children");
  const tasks = path.join(w.ws, ".omo", "senpi-task", "tasks");
  fs.mkdirSync(children, { recursive: true });
  fs.mkdirSync(tasks, { recursive: true });
  const rows = [
    { type: "session", id: childSessionId, cwd: w.ws, spawnedBy: { taskId, parentSessionId: w.sessionId } },
    {
      type: "message",
      timestamp: createdAt,
      message: { role: "assistant", content: [{ type: "toolCall", id: `read-${taskId}`, name: "read", arguments: { path: w.planPath } }] },
    },
    {
      type: "message",
      timestamp: createdAt,
      message: {
        role: "toolResult",
        toolCallId: `read-${taskId}`,
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: planText }],
      },
    },
    { type: "message", timestamp: terminalAt, message: { role: "assistant", content: [{ type: "text", text: raw }] } },
  ];
  fs.writeFileSync(path.join(children, `${taskId}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const record = {
    task_id: taskId,
    parent_session_id: w.sessionId,
    child_session_id: childSessionId,
    agent_type: "plan-reviewer",
    execution_mode: "foreground",
    status: "completed",
    created_at: createdAt,
    started_at: createdAt,
    terminal_at: terminalAt,
    final_response: raw,
    spawn_spec: { prompt: `Review the work plan at ${w.planPath}` },
  };
  fs.writeFileSync(path.join(tasks, `${taskId}.json`), `${JSON.stringify(record)}\n`);
  return record;
}

function bindRound(w, { taskId, raw }) {
  const reserved = readLatest(w);
  assert.ok(reserved, "reservation state missing");
  assert.equal(reserved.status, "reserved");
  putTask(w, {
    taskId,
    childSessionId: `child-${taskId}`,
    planText: fs.readFileSync(w.planPath, "utf8"),
    raw,
    createdAt: new Date(Date.parse(reserved.reservedAt) + 1000).toISOString(),
    terminalAt: new Date(Date.parse(reserved.reservedAt) + 2000).toISOString(),
  });
  const completed = completeByKey({
    root: w.state,
    key: reserved.W,
    launchKey: reserved.launchKey,
    childReceiptId: taskId,
  });
  assert.equal(completed.ok, true, `completeByKey failed: ${completed.reason}`);
  return reserved;
}

function questionFrame(message) {
  const match = /\[PRC_QUESTION (q_[0-9a-f]+)\] sha256=([0-9a-f]{64})/u.exec(String(message));
  assert.ok(match, `question frame missing from: ${String(message).slice(0, 400)}`);
  return { questionId: match[1], bodySha256: match[2] };
}

function answerQuestion(w, frame) {
  appendSession(w, [
    {
      type: "message",
      timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: `[PRC_QUESTION ${frame.questionId}] sha256=${frame.bodySha256}` }] },
    },
    {
      type: "message",
      timestamp: new Date(Date.now() + 1000).toISOString(),
      message: { role: "user", content: `[PRC_ANSWER ${frame.questionId} ${frame.bodySha256}] yes` },
    },
  ]);
}

test("a rejected manual round opens a fresh approval instead of MANUAL_EXHAUSTED", (t) => {
  const w = world(t);
  // R1 automatic round is inconclusive (prose first, [REJECT] second).
  const first = runGate(w);
  assert.equal(first?.kind, "force", JSON.stringify(first)?.slice(0, 300));
  bindRound(w, { taskId: "st_manual_r1", raw: "이전 차단 사유는 계획에서 해소됐습니다.\n[REJECT]\n\n**차단 사항**\n\n1. [B1] Still blocked\n" });

  const denied1 = runGate(w);
  assertDeny(denied1, "PRC_NO_APPROVAL_NO_SINGLE_TOKEN");
  const firstQuestion = questionFrame(denied1.message);
  answerQuestion(w, firstQuestion);

  const resumed1 = runGate(w);
  assert.equal(resumed1?.kind, "force", JSON.stringify(resumed1)?.slice(0, 400));
  const manualState = readLatest(w);
  assert.equal(manualState.lastKind, "manual");
  assert.equal(manualState.manualUsed, 1);

  // The owner-authorized manual round rejects.  This is a new stop revision.
  bindRound(w, { taskId: "st_manual_r2", raw: REJECT_RAW });
  const afterManual = readLatest(w);
  assert.equal(afterManual.status, "completed");
  assert.equal(afterManual.stopRevision, null);
  assert.equal(afterManual.manualForStop, manualState.manualForStop);
  assert.equal(afterManual.manualUsed, 1);

  const denied2 = runGate(w);
  assertDeny(denied2, "PRC_MANUAL_REJECTED_AUTO_BLOCKED");
  assert.ok(
    !String(denied2.message).includes("MANUAL_EXHAUSTED"),
    `the new stop revision must not fall back to the global one-shot: ${String(denied2.message).slice(0, 300)}`,
  );
  const secondQuestion = questionFrame(denied2.message);
  assert.notEqual(secondQuestion.questionId, firstQuestion.questionId, "a new stop revision needs a new question");
  const questionFile = JSON.parse(fs.readFileSync(
    path.join(w.state, "resume-questions", `${secondQuestion.questionId}.json`),
    "utf8",
  ));
  assert.equal(questionFile.stoppedRevision, afterManual.revision);
  assert.equal(questionFile.remainingReason, "REJECT");

  answerQuestion(w, secondQuestion);
  const resumed2 = runGate(w);
  assert.equal(
    resumed2?.kind,
    "force",
    `the second manual round must open after an explicit approval: ${JSON.stringify(resumed2)?.slice(0, 400)}`,
  );
  const finalState = readLatest(w);
  assert.equal(finalState.lastKind, "manual");
  assert.equal(finalState.manualUsed, 2);
  assert.equal(finalState.manualForStop, afterManual.revision);
  assert.ok(finalState.revision > afterManual.revision, "the second manual reservation must advance the ledger");
  assert.equal(sha256File(w.planPath), afterManual.planSha256, "no plan edit is required for the second manual round");
});
