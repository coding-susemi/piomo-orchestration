// Regression: an INCONCLUSIVE review round must not deadlock the plan.
//
// The reviewer at extension.mjs:687 can return no single verdict token (for
// example a prose preamble followed by [REJECT] on the second line).  That is
// not approval, but it must still reach tryOwnerResume so the owner can
// authorize one more review; skipping it used to make explicit [PRC_ANSWER]
// approval impossible forever.  The fail-closed denial code stays unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { gate } from "../extension.mjs";
import { completeByKey } from "../state.mjs";

const PROMPT_PLAN = "sample.md";
const DEFAULT_PLAN = "# Sample plan\n\nBODY-SENTINEL-inc-5a3d paragraph.\n\n1. do the work\n";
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
const TMP_PREFIX = `prc-inc-${process.pid}-`;
// A prose line first, [REJECT] second: classifyVerdict() returns
// INCONCLUSIVE/NO_SINGLE_TOKEN exactly like the live Round 4 receipt.
const INCONCLUSIVE_RAW = "이전 차단 사유는 계획에서 해소됐습니다.\n[REJECT]\n\n**차단 사항**\n\n1. [B1] Still blocked\n";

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  const w = {
    root,
    agent: path.join(root, "agent"),
    ws: path.join(root, "ws"),
    state: path.join(root, "state"),
    sessionId: "owner-session-inc",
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

/** Reserve R1 automatically, then bind an INCONCLUSIVE child receipt to it. */
function bindInconclusiveRound(w) {
  const first = runGate(w);
  assert.equal(first?.kind, "force", JSON.stringify(first)?.slice(0, 300));
  const reserved = readLatest(w);
  assert.ok(reserved, "R1 reservation state missing");
  const planText = fs.readFileSync(w.planPath, "utf8");
  const taskId = "st_inc_regression";
  putTask(w, {
    taskId,
    childSessionId: "child-inc-regression",
    planText,
    raw: INCONCLUSIVE_RAW,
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

test("an INCONCLUSIVE round still denies fail-closed and publishes the owner question", (t) => {
  const w = world(t);
  bindInconclusiveRound(w);

  const denied = runGate(w);
  assertDeny(denied, "PRC_NO_APPROVAL_NO_SINGLE_TOKEN");
  const frame = questionFrame(denied.message);
  assert.match(
    String(denied.message),
    new RegExp(`\\[PRC_ANSWER ${frame.questionId} ${frame.bodySha256}\\] yes`, "u"),
    "the deny notice must carry the exact owner-answer frame",
  );
  const question = JSON.parse(fs.readFileSync(
    path.join(w.state, "resume-questions", `${frame.questionId}.json`),
    "utf8",
  ));
  assert.equal(question.remainingReason, "INCONCLUSIVE");
  assert.equal(question.hashBound, true);
  assert.equal(readLatest(w).status, "completed");
});

test("a bound owner [PRC_ANSWER] resumes an INCONCLUSIVE round on the same bytes", (t) => {
  const w = world(t);
  bindInconclusiveRound(w);

  const denied = runGate(w);
  assertDeny(denied, "PRC_NO_APPROVAL_NO_SINGLE_TOKEN");
  const frame = questionFrame(denied.message);
  const before = readLatest(w);
  const planBefore = fs.readFileSync(w.planPath);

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

  const resumed = runGate(w);
  assert.equal(resumed?.kind, "force", JSON.stringify(resumed)?.slice(0, 400));
  assert.match(resumed.prompt, /PRC-LAUNCH: [0-9a-f-]{36}/u, "a forced round prompt must carry a fresh launch id");
  assert.ok(resumed.prompt.includes(w.planName), "the resumed prompt must target the same plan");
  const state = readLatest(w);
  assert.equal(state.lastKind, "manual");
  assert.equal(state.manualUsed, 1);
  assert.ok(state.revision > before.revision, `revision did not advance: ${before.revision} -> ${state.revision}`);
  assert.deepEqual(fs.readFileSync(w.planPath), planBefore, "resume must not require changing the reviewed bytes");
  const question = JSON.parse(fs.readFileSync(
    path.join(w.state, "resume-questions", `${frame.questionId}.json`),
    "utf8",
  ));
  assert.equal(question.status, "consumed");
  assert.equal(question.remainingReason, "INCONCLUSIVE");
  assert.equal(question.reviewedSha, sha256File(w.planPath));
  assert.equal(question.currentSha, question.reviewedSha);
});
