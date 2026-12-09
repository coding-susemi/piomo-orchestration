// allow: SIZE_OK - one companion integration harness for the Todo 8 gaps that the original
// 32-case receipt did not prove. The original test file is untouched and is run separately.
//
// Gap mapping (plan: .omo/plans/harness-review-opt-prometheus-v1-20261128.md, Todo 8 QA)
//   sixth default force with a progressed history .... "a sixth automatic review forces ..."
//   new validated fatal finding allows progress ..... "a fresh validated fatal finding ..."
//   pure/gate continue and stop agreement ........... "pure nextRoundProgress agrees ..."
//   ID-less legacy key closure into handoff ......... "an ID-less legacy structured key ..."
//   second distinct stop + one fresh resume ......... "a second distinct stop ..."
//   all-clear non-blocking-only verdict ............. "a non-blocking-only [OKAY] verdict ..."
//   pathless A(1)/B(3) first-request provenance ..... "pathless A and B requests keep ..."
//   pre-existing consultation credit accounting ..... "a pre-existing consultation credit ..."
//
// Isolation rules are the same as the original harness: mkdtemp workspaces, scoped and
// restored env, synthetic ordinary host records, no live state/transcripts, no network,
// no model calls, no credentials, no Git. No assertion accommodates a product defect.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { gate, handoff } from "../extension.mjs";
import {
  SCHEMA,
  closeConsultation,
  completeByKey,
  effectiveBudget,
  initialize,
  logicalKey,
  markStop,
  readState,
  reserve,
} from "../state.mjs";
import { loadConvergenceLedger, resolveReviewRound } from "../handoff.mjs";
import { nextRoundProgress } from "../convergence.mjs";

const PROMPT_PLAN = "sample.md";
const DEFAULT_PLAN = "# Sample plan\n\nBODY-SENTINEL-t8r2 paragraph.\n\n1. do the work\n";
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
const TMP_PREFIX = `prc-t8r2-${process.pid}-`;
const LIVE_STATE = "C:/Users/USER/.omo-stable-500/home/.omo/agent/plan-review-convergence/state";

const BASELINE_ENV = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const TEMP_ROOTS = new Set();
const ALL_ROOTS = [];

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function ownerRequestText(planName, limit) {
  const limitText = limit === undefined ? "" : ` review limit: ${limit}.`;
  return `<user-request>Review .omo/plans/${planName} for blockers.${limitText}</user-request>`;
}

function pathlessRequestText(tag, limit) {
  return `/skill:ulw-plan review ${tag}. review limit: ${limit}.`;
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

function world(t, {
  plans = { [PROMPT_PLAN]: DEFAULT_PLAN },
  users = [ownerRequestText(PROMPT_PLAN)],
  planName = PROMPT_PLAN,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  TEMP_ROOTS.add(root);
  ALL_ROOTS.push(root);
  const w = {
    root,
    agent: path.join(root, "agent"),
    ws: path.join(root, "ws"),
    state: path.join(root, "state"),
    sessionId: "owner-r2",
    planName,
  };
  w.sessionFile = path.join(w.agent, "sessions", `${w.sessionId}.jsonl`);
  w.planPath = path.join(w.ws, ".omo", "plans", planName);
  w.prompt = `Review the work plan at .omo/plans/${planName} for contradictions and blocking issues.`;
  fs.mkdirSync(path.dirname(w.sessionFile), { recursive: true });
  fs.mkdirSync(path.dirname(w.planPath), { recursive: true });
  for (const [name, text] of Object.entries(plans)) {
    fs.writeFileSync(path.join(w.ws, ".omo", "plans", name), text);
  }
  writeOwner(w, users);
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

function writeOwner(w, texts) {
  const rows = [{ type: "session", id: w.sessionId, cwd: w.ws }];
  for (const text of texts) {
    rows.push({ type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: text } });
  }
  fs.writeFileSync(w.sessionFile, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function appendSession(w, rows) {
  const parsed = fs.readFileSync(w.sessionFile, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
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
    if (files.length > 0) return JSON.parse(fs.readFileSync(path.join(dir, files.at(-1)), "utf8"));
  }
  return null;
}

function stateFileCount(w) {
  if (!fs.existsSync(w.state)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(w.state)) {
    const dir = path.join(w.state, entry);
    if (!fs.statSync(dir).isDirectory()) continue;
    count += fs.readdirSync(dir).filter((name) => /^state-\d+\.json$/u.test(name)).length;
  }
  return count;
}

function readHistory(w) {
  if (!fs.existsSync(w.state)) return [];
  const states = [];
  for (const entry of fs.readdirSync(w.state)) {
    const dir = path.join(w.state, entry);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir).filter((value) => /^state-\d+\.json$/u.test(value))) {
      states.push(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
    }
  }
  return states.sort((left, right) => left.revision - right.revision);
}

function stateForPlan(w, planName) {
  const absolute = path.join(w.ws, ".omo", "plans", planName);
  const { key } = logicalKey({ workspaceId: w.ws, workspaceRoot: w.ws, planPath: absolute });
  return readState(w.state, key);
}

function runGate(w, prompt = w.prompt) {
  try {
    return gate({}, "plan-reviewer", { prompt }, null);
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

function putTask(w, { taskId, planText, raw }) {
  const state = readLatest(w);
  const children = path.join(w.ws, ".omo", "senpi-task", "children");
  const tasks = path.join(w.ws, ".omo", "senpi-task", "tasks");
  fs.mkdirSync(children, { recursive: true });
  fs.mkdirSync(tasks, { recursive: true });
  const createdAt = new Date(Date.parse(state.reservedAt) + 1000).toISOString();
  const terminalAt = new Date(Date.parse(state.reservedAt) + 2000).toISOString();
  const rows = [
    { type: "session", id: `child-${taskId}`, cwd: w.ws, spawnedBy: { taskId, parentSessionId: w.sessionId } },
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
  fs.writeFileSync(path.join(tasks, `${taskId}.json`), `${JSON.stringify({
    task_id: taskId,
    parent_session_id: w.sessionId,
    child_session_id: `child-${taskId}`,
    agent_type: "plan-reviewer",
    execution_mode: "foreground",
    status: "completed",
    created_at: createdAt,
    started_at: createdAt,
    terminal_at: terminalAt,
    final_response: raw,
    spawn_spec: { prompt: `Review the work plan at ${w.planPath}` },
  })}\n`);
}

function resolveRoundOrFail(w, state) {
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
    assert.fail(`resolveReviewRound() threw instead of binding the receipt:\n${error?.stack ?? error}`);
  }
}

function bindRound(w, { taskId, planText, raw }) {
  const state = readLatest(w);
  const completed = completeByKey({
    root: w.state,
    key: state.W,
    launchKey: state.launchKey,
    childReceiptId: taskId,
  });
  assert.equal(completed.ok, true, `completeByKey failed: ${completed.reason}`);
  putTask(w, { taskId, planText, raw });
  return resolveRoundOrFail(w, readState(w.state, state.W));
}

function writeSyntheticLedger(w, overrides = {}) {
  const absolute = path.join(w.ws, ".omo", "plans", w.planName);
  const { key } = logicalKey({ workspaceId: w.ws, workspaceRoot: w.ws, planPath: absolute });
  const dir = path.join(w.state, createHash("sha256").update(key).digest("hex").slice(0, 16));
  fs.mkdirSync(dir, { recursive: true });
  const planText = fs.readFileSync(absolute);
  const state = {
    schema: SCHEMA,
    W: key,
    B: null,
    U: 0,
    autoUsed: 0,
    manualUsed: 0,
    revision: 0,
    status: "ready",
    stopReason: null,
    stopRevision: null,
    roundNo: null,
    planSha256: createHash("sha256").update(planText).digest("hex"),
    launchKey: null,
    childReceiptId: null,
    usedOwnerEventIds: [],
    firstRequestEventId: "synthetic-first-request",
    firstRequestPromptSha256: "a".repeat(64),
    firstRequestSource: "owner-session",
    firstRequestLimit: null,
    firstRequestLimitSource: "default",
    firstRequestLimitToken: null,
    firstRequestSessionFile: w.sessionFile,
    anchorPath: null,
    reservedAt: null,
    stoppedAt: null,
    reviewedBodySha256: null,
    reviewedSnapshotRef: null,
    manualForStop: null,
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, "state-0.json"), `${JSON.stringify(state)}\n`);
  return { key, dir, state };
}

function gateLogEvents(w) {
  try {
    return fs.readFileSync(path.join(w.root, "gate.log"), "utf8")
      .split(/\r?\n/u)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function questionFrame(result) {
  const match = /\[PRC_QUESTION (q_[0-9a-f]+)\] sha256=([0-9a-f]{64})/u.exec(String(result.message));
  assert.ok(match, `question frame missing from: ${String(result.message).slice(0, 300)}`);
  return { id: match[1], sha: match[2] };
}

// ---------------------------------------------------------------------------
// Sixth default force over a real, progressed five-round history
// ---------------------------------------------------------------------------

test("a sixth automatic review forces under the default budget with a progressed history", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN)] });
  for (let round = 1; round <= 5; round += 1) {
    const body = `# plan v${round}\nbody ${round}\n`;
    fs.writeFileSync(w.planPath, body);
    const decision = runGate(w);
    assert.equal(decision?.kind, "force", `round ${round}: ${decision?.message ?? ""}`);
    const bound = bindRound(w, {
      taskId: `st_six_r${round}_01a22506`,
      planText: body,
      raw: `[REJECT]\n## Blocking Issues\n1. [B${round}] blocker ${round}\n`,
    });
    assert.equal(bound.ok, true, bound.reason);
  }
  const state = readLatest(w);
  assert.equal(state.autoUsed, 5);
  assert.equal(state.B, null);
  assert.equal(effectiveBudget(state), null);
  const sixth = runGate(w);
  assert.equal(sixth?.kind, "force", sixth?.message ?? "");
  assert.match(sixth.prompt, /Round 6:/u);
  assert.equal(readLatest(w).autoUsed, 6);
  assert.equal(readLatest(w).B, null);
});

// ---------------------------------------------------------------------------
// A new validated fatal finding allows the next round
// ---------------------------------------------------------------------------

test("a fresh validated fatal finding allows progress to the next round", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  bindRound(w, { taskId: "st_fatal_r1_01a22506", planText: v1, raw: "[REJECT]\n## Blocking Issues\n1. [B1] A\n" });
  fs.writeFileSync(w.planPath, v2);
  assert.equal(runGate(w)?.kind, "force");
  const bound = bindRound(w, {
    taskId: "st_fatal_r2_01a22506",
    planText: v2,
    raw: "[REJECT]\n## Blocking Issues\n1. [B2] B\n",
  });
  assert.equal(bound.ok, true, bound.reason);
  const third = runGate(w);
  assert.equal(third?.kind, "force", third?.message ?? "");
  assert.match(third.prompt, /Round 3:/u);
  assert.ok(
    gateLogEvents(w).some((event) => event.event === "progress" && event.reason === "NEW_FATAL_BLOCKER"),
    "the gate did not record NEW_FATAL_BLOCKER progress",
  );
});

// ---------------------------------------------------------------------------
// Pure function and real gate agree on continue and stop
// ---------------------------------------------------------------------------

test("pure nextRoundProgress agrees with the gate on continue and stop", (t) => {
  const continueWorld = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const cv1 = "# plan v1\nbody one\n";
  const cv2 = "# plan v2\nbody two\n";
  fs.writeFileSync(continueWorld.planPath, cv1);
  assert.equal(runGate(continueWorld)?.kind, "force");
  bindRound(continueWorld, { taskId: "st_agree_r1_01a22506", planText: cv1, raw: "[REJECT]\n## Blocking Issues\n1. [B1] A\n" });
  fs.writeFileSync(continueWorld.planPath, cv2);
  assert.equal(runGate(continueWorld)?.kind, "force");
  const bound2 = bindRound(continueWorld, {
    taskId: "st_agree_r2_01a22506",
    planText: cv2,
    raw: "[REJECT]\n## Blocking Issues\n1. [B2] B\n",
  });
  const contState = readLatest(continueWorld);
  const contLedger = loadConvergenceLedger({ stateRoot: continueWorld.state, W: contState.W });
  const contReserved = contLedger.rounds.at(-2);
  const contPure = nextRoundProgress({
    reserved: {
      status: "CHANGES_REQUESTED",
      verdict: "REJECT",
      W: contState.W,
      findings: contReserved.findings,
    },
    next: bound2.receipt,
    W: contState.W,
    history: contLedger.rounds.slice(0, -1),
  });
  assert.equal(contPure.allow, true);
  assert.equal(contPure.reason, "NEW_FATAL_BLOCKER");
  const contGate = runGate(continueWorld);
  assert.equal(contGate?.kind, "force", contGate?.message ?? "");
  assert.match(contGate.prompt, /Round 3:/u);

  const stopWorld = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const sv1 = "# plan v1\nbody one\n";
  const sv2 = "# plan v2\nbody two\n";
  const sv3 = "# plan v3\nbody three\n";
  fs.writeFileSync(stopWorld.planPath, sv1);
  assert.equal(runGate(stopWorld)?.kind, "force");
  bindRound(stopWorld, { taskId: "st_stopagree_r1_01a22506", planText: sv1, raw: "[REJECT]\n## Blocking Issues\n1. [B1] A\n" });
  fs.writeFileSync(stopWorld.planPath, sv2);
  assert.equal(runGate(stopWorld)?.kind, "force");
  bindRound(stopWorld, { taskId: "st_stopagree_r2_01a22506", planText: sv2, raw: "[REJECT]\n## Blocking Issues\n1. [B2] B\n" });
  fs.writeFileSync(stopWorld.planPath, sv3);
  assert.equal(runGate(stopWorld)?.kind, "force");
  const bound3 = bindRound(stopWorld, {
    taskId: "st_stopagree_r3_01a22506",
    planText: sv3,
    raw: "[REJECT]\n## Blocking Issues\n1. [B1] A\n",
  });
  const stopState = readLatest(stopWorld);
  const stopLedger = loadConvergenceLedger({ stateRoot: stopWorld.state, W: stopState.W });
  const stopReserved = stopLedger.rounds.at(-2);
  const stopPure = nextRoundProgress({
    reserved: {
      status: "CHANGES_REQUESTED",
      verdict: "REJECT",
      W: stopState.W,
      findings: stopReserved.findings,
    },
    next: bound3.receipt,
    W: stopState.W,
    history: stopLedger.rounds.slice(0, -1),
  });
  assert.equal(stopPure.allow, false);
  assert.equal(stopPure.reason, "OSCILLATION");
  assertDeny(runGate(stopWorld), "PRC_NO_PROGRESS_OSCILLATION");
});

// ---------------------------------------------------------------------------
// ID-less legacy structured key closure into ordinary handoff approval
// ---------------------------------------------------------------------------

function structuredRejection(note, planLine) {
  const finding = {
    severity: "blocker",
    requirementId: "IS-1",
    predicateId: "gateway-access-order",
    boundaryId: "gateway",
    failureClass: "regression",
    note,
    responseSpan: [0, 0],
    spanTokens: [note],
    evidenceRefs: [{ startLine: 1, endLine: 1, sha256: sha256Text(planLine) }],
  };
  const document = { verdict: "REJECT", findings: [finding] };
  let raw = JSON.stringify(document);
  const start = raw.indexOf(note);
  assert.ok(start >= 0, "structured note missing from the JSON response");
  document.findings[0].responseSpan = [start, start + Buffer.byteLength(note, "utf8")];
  raw = JSON.stringify(document);
  return raw;
}

test("an ID-less legacy structured key closes through its display ID into handoff approval", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  const first = bindRound(w, {
    taskId: "st_legacy_r1_01a22506",
    planText: v1,
    raw: structuredRejection("LEGACY-STRUCTURED-BLOCKER", "# plan v1"),
  });
  assert.equal(first.ok, true, first.reason);
  assert.deepEqual(first.ledger.openKeys(), ["IS-1|gateway-access-order|gateway|regression"]);
  assert.equal(first.ledger.openKeys().some((key) => key.startsWith("md:")), false);

  fs.writeFileSync(w.planPath, v2);
  const second = runGate(w);
  assert.equal(second?.kind, "force", second?.message ?? "");
  assert.ok(
    second.prompt.split("\n").includes("[B1] — LEGACY-STRUCTURED-BLOCKER"),
    `display ID missing from R2 prompt: ${second.prompt.split("\n").slice(0, 20).join(" | ")}`,
  );
  const closed = bindRound(w, {
    taskId: "st_legacy_r2_01a22506",
    planText: v2,
    raw: "[OKAY]\n## Non-blocking Notes\n- fine\nResolved: [B1]\n",
  });
  assert.equal(closed.receipt.status, "APPROVED");
  assert.deepEqual(closed.ledger.openKeys(), []);
  assert.equal(closed.ledger.toJSON().closed.includes("IS-1|gateway-access-order|gateway|regression"), true);

  assertDeny(runGate(w), "PRC_ALREADY_APPROVED");
  const handed = handoff({}, "omo-executor", { prompt: `execute plan .omo/plans/${w.planName} now` }, null);
  const text = typeof handed === "string" ? handed : handed?.prompt;
  assert.ok(String(text).includes("[PRC_HANDOFF APPROVED"), String(text).slice(0, 300));
});

// ---------------------------------------------------------------------------
// Second distinct stop and one fresh resume; the old answer is not reused
// ---------------------------------------------------------------------------

test("a second distinct stop gets one fresh resume and cannot reuse the old answer", (t) => {
  const w = world(t);
  const planSha = sha256File(w.planPath);
  writeSyntheticLedger(w, {
    status: "stopped",
    stopReason: "REJECT",
    stopRevision: 0,
    roundNo: 0,
    reviewedBodySha256: planSha,
  });

  const firstQuestion = runGate(w);
  assertDeny(firstQuestion, "PRC_STOPPED_OWNER_QUESTION_");
  const q1 = questionFrame(firstQuestion);
  appendSession(w, [
    {
      type: "message",
      timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: `[PRC_QUESTION ${q1.id}] sha256=${q1.sha}` }] },
    },
    {
      type: "message",
      timestamp: new Date(Date.now() + 1000).toISOString(),
      message: { role: "user", content: `[PRC_ANSWER ${q1.id} ${q1.sha}] yes` },
    },
  ]);
  const firstResume = runGate(w);
  assert.equal(firstResume?.kind, "force", firstResume?.message ?? "");
  assert.equal(readLatest(w).manualUsed, 1);

  const stoppedAgain = markStop({
    root: w.state,
    workspaceId: w.ws,
    workspaceRoot: w.ws,
    planPath: w.planPath,
    reason: "REJECT",
  });
  assert.equal(stoppedAgain.ok, true, stoppedAgain.reason);
  assert.equal(stoppedAgain.state.stopRevision, 2);

  const secondQuestion = runGate(w);
  assertDeny(secondQuestion, "PRC_STOPPED_OWNER_QUESTION_");
  const q2 = questionFrame(secondQuestion);
  assert.notEqual(q2.id, q1.id);
  appendSession(w, [{
    type: "message",
    timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [{ type: "text", text: `[PRC_QUESTION ${q2.id}] sha256=${q2.sha}` }] },
  }]);

  assertDeny(runGate(w), "PRC_STOPPED_OWNER_ANSWER_");

  appendSession(w, [{
    type: "message",
    timestamp: new Date(Date.now() + 1000).toISOString(),
    message: { role: "user", content: `[PRC_ANSWER ${q2.id} ${q2.sha}] yes` },
  }]);
  const secondResume = runGate(w);
  assert.equal(secondResume?.kind, "force", secondResume?.message ?? "");
  assert.match(secondResume.prompt, /Round 2:/u);
  const state = readLatest(w);
  assert.equal(state.manualUsed, 2);
  assert.equal(state.manualForStop, 2);
  assert.equal(state.revision, 3);
  const q1File = JSON.parse(fs.readFileSync(path.join(w.state, "resume-questions", `${q1.id}.json`), "utf8"));
  assert.equal(q1File.status, "consumed");
});

// ---------------------------------------------------------------------------
// All-clear non-blocking-only verdict creates no new reservation
// ---------------------------------------------------------------------------

test("a non-blocking-only [OKAY] verdict creates no new reservation", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const v1 = "# plan v1\nbody one\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  const bound = bindRound(w, {
    taskId: "st_clear_r1_01a22506",
    planText: v1,
    raw: "[OKAY]\n## Non-blocking Notes\n- naming nit\n",
  });
  assert.equal(bound.receipt.status, "APPROVED");
  assert.deepEqual(bound.ledger.openKeys(), []);
  const filesBefore = stateFileCount(w);
  const revisionBefore = readLatest(w).revision;
  assertDeny(runGate(w), "PRC_ALREADY_APPROVED");
  assert.equal(readLatest(w).autoUsed, 1);
  assert.equal(readLatest(w).revision, revisionBefore);
  assert.equal(stateFileCount(w), filesBefore);
  const handed = handoff({}, "omo-executor", { prompt: `execute plan .omo/plans/${w.planName} now` }, null);
  const text = typeof handed === "string" ? handed : handed?.prompt;
  assert.ok(String(text).includes("[PRC_HANDOFF APPROVED"), String(text).slice(0, 300));
});

// ---------------------------------------------------------------------------
// First-request provenance: pathless A(1) and B(3) keep their own limits
// ---------------------------------------------------------------------------

test("pathless A and B requests keep their own first-request limits", (t) => {
  const w = world(t, {
    plans: { [PROMPT_PLAN]: DEFAULT_PLAN, "second.md": "# Second plan\n\nother body\n" },
    users: [pathlessRequestText("alpha", 1)],
  });
  assert.equal(runGate(w)?.kind, "force");
  const firstState = stateForPlan(w, PROMPT_PLAN);
  assert.equal(firstState.B, 1);
  assert.equal(firstState.firstRequestLimitSource, "owner-request");

  appendSession(w, [{
    type: "message",
    timestamp: new Date().toISOString(),
    message: { role: "user", content: pathlessRequestText("beta", 3) },
  }]);
  const secondDecision = runGate(w, "Review the work plan at .omo/plans/second.md for contradictions.");
  assert.equal(secondDecision?.kind, "force", secondDecision?.message ?? "");
  const secondState = stateForPlan(w, "second.md");
  assert.equal(secondState.B, 3);
  assert.equal(secondState.firstRequestLimitSource, "owner-request");
  assert.equal(stateForPlan(w, PROMPT_PLAN).B, 1);
});

// ---------------------------------------------------------------------------
// Pre-existing consultation credit is excluded from the review budget
// ---------------------------------------------------------------------------

test("a pre-existing consultation credit does not consume the explicit review limit", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 1)] });
  const absolute = w.planPath;
  const planSha = sha256File(absolute);
  const initialized = initialize({
    root: w.state,
    workspaceId: w.ws,
    workspaceRoot: w.ws,
    planPath: absolute,
    planSha256: planSha,
    explicitLimit: 1,
    firstRequest: {
      eventId: "synthetic-preexisting-consult",
      promptSha256: "a".repeat(64),
      source: "owner-session",
      limit: { explicit: 1, source: "owner-request", values: [{ value: 1, token: "review limit: 1" }] },
    },
    anchorRoot: path.join(w.ws, ".omo", "plan-review-convergence"),
  });
  assert.equal(initialized.ok, true, initialized.reason);
  const reserved = reserve({
    root: w.state,
    workspaceId: w.ws,
    workspaceRoot: w.ws,
    planPath: absolute,
    planSha256: planSha,
    roundNo: 1,
    launchKey: `${w.sessionId}:0:${planSha}`,
    kind: "auto",
  });
  assert.equal(reserved.ok, true, reserved.reason);
  const closed = closeConsultation({
    root: w.state,
    key: reserved.state.W,
    launchKey: reserved.state.launchKey,
    consultTaskId: "st_consult_pre_r2",
    expectedRevision: reserved.state.revision,
  });
  assert.equal(closed.ok, true, closed.reason);
  assert.equal(closed.state.consultAutoCredits, 1);

  const first = runGate(w);
  assert.equal(first?.kind, "force", first?.message ?? "");
  assert.match(first.prompt, /Round 1:/u);
  const state = readLatest(w);
  assert.equal(state.roundNo, 1);
  assert.equal(state.autoUsed, 1);
  assert.ok(readHistory(w).some((entry) => entry.status === "consult-closed" && entry.consultRoundCredits === 1));
  assertDeny(runGate(w), "PRC_BUDGET_EXHAUSTED");
  assert.equal(readLatest(w).autoUsed, 1);
});

// ---------------------------------------------------------------------------
// Isolation
// ---------------------------------------------------------------------------

test("all r2 workspaces are temp-scoped and live PRC state is untouched", (t) => {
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
