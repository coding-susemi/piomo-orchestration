// allow: SIZE_OK - one focused regression file for launch evidence ordering and
// host-nested child/session discovery; synthetic temp roots only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { findLaunchedReviewer, verifyChildSessionProvenance } from "../handoff.mjs";

const PARENT = "parent-01a2pendingrace";
const PLAN = "C:/repo/.omo/plans/sample.md";
const SINCE = "2026-12-07T16:56:15.468Z";
const T0 = Date.parse(SINCE) + 1000;

function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prc-pending-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  const project = path.join(agentDir, "projects", "demo");
  const tasks = path.join(project, "senpi-task", "tasks");
  fs.mkdirSync(tasks, { recursive: true });
  const sessionFile = path.join(agentDir, "sessions", "--demo--", `${PARENT}.jsonl`);
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: PARENT })}\n`);
  return { root, agentDir, project, tasks, sessionFile };
}

function appendSession(w, rows) {
  fs.appendFileSync(w.sessionFile, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function taskCall(callId, atMs) {
  return {
    type: "message",
    timestamp: new Date(atMs).toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: callId, name: "task", arguments: { subagent_type: "plan-reviewer", prompt: `Review the work plan at ${PLAN} for blocking issues.` } }],
    },
  };
}

function taskResult(callId, taskId, atMs) {
  return {
    type: "message",
    timestamp: new Date(atMs).toISOString(),
    message: {
      role: "toolResult",
      toolCallId: callId,
      toolName: "task",
      isError: false,
      details: { mode: "spawn", status: "completed", task_id: taskId },
      content: [],
    },
  };
}

function putRecord(w, taskId, childSessionId) {
  const record = {
    task_id: taskId,
    agent_type: "plan-reviewer",
    parent_session_id: PARENT,
    child_session_id: childSessionId,
    root_session_id: PARENT,
    execution_mode: "foreground",
    status: "completed",
    created_at: new Date(T0).toISOString(),
    started_at: new Date(T0).toISOString(),
    terminal_at: new Date(T0 + 5000).toISOString(),
  };
  fs.writeFileSync(path.join(w.tasks, `${taskId}.json`), `${JSON.stringify(record)}\n`);
}

function call(w, extra = {}) {
  return findLaunchedReviewer({
    agentDir: w.agentDir,
    sessionFile: w.sessionFile,
    parentSessionId: PARENT,
    planPath: PLAN,
    since: SINCE,
    sessionContents: fs.readFileSync(w.sessionFile, "utf8"),
    ...extra,
  });
}

test("a pending next-round call does not poison an already completed launch", (t) => {
  const w = world(t);
  putRecord(w, "st_done_01", "child-done-01");
  appendSession(w, [taskCall("call_done", T0), taskResult("call_done", "st_done_01", T0 + 9000), taskCall("call_next", T0 + 20000)]);
  const out = call(w);
  assert.equal(out.ok, true);
  assert.equal(out.record.task_id, "st_done_01");
  assert.equal(out.observed.ignoredLaterCalls, 1);
});

test("a pending call with no completed launch stays unresolved", (t) => {
  const w = world(t);
  appendSession(w, [taskCall("call_pending", T0)]);
  const out = call(w);
  assert.equal(out.ok, false);
  assert.equal(out.reason, "LAUNCH_RESULT_PENDING");
  assert.equal(out.observed.pendingCalls, 1);
});

test("a pending call issued before the completed launch still blocks", (t) => {
  const w = world(t);
  putRecord(w, "st_done_02", "child-done-02");
  appendSession(w, [taskCall("call_parallel", T0), taskCall("call_done", T0 + 1000), taskResult("call_done", "st_done_02", T0 + 9000)]);
  const out = call(w);
  assert.equal(out.ok, false);
  assert.equal(out.reason, "LAUNCH_RESULT_PENDING");
});

test("the child session is found under arbitrarily deep host nesting", (t) => {
  const w = world(t);
  const taskId = "st_deep_01";
  const childId = "child-deep-01";
  putRecord(w, taskId, childId);
  const deep = path.join(w.project, "senpi-task", "children", taskId, "sessions", taskId, "a", "b", "c");
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, `${childId}.jsonl`), `${JSON.stringify({
    type: "session",
    version: 3,
    id: childId,
    cwd: w.root,
    spawnedBy: { parentSessionId: PARENT, rootSessionId: PARENT, taskId },
  })}\n`);
  const record = JSON.parse(fs.readFileSync(path.join(w.tasks, `${taskId}.json`), "utf8"));
  const out = verifyChildSessionProvenance({ agentDir: w.agentDir, taskRecord: record, workspaceRoot: null });
  assert.equal(out.ok, true);
  assert.ok(out.file.endsWith(`${childId}.jsonl`));
});

test("the parent transcript is found under deeply nested session shards", (t) => {
  const w = world(t);
  putRecord(w, "st_done_03", "child-done-03");
  const deepSession = path.join(w.agentDir, "sessions", "group", "a", "b", "c", "d", `${PARENT}.jsonl`);
  fs.mkdirSync(path.dirname(deepSession), { recursive: true });
  fs.writeFileSync(deepSession, [
    JSON.stringify({ type: "session", id: PARENT }),
    JSON.stringify(taskCall("call_done", T0)),
    JSON.stringify(taskResult("call_done", "st_done_03", T0 + 9000)),
    "",
  ].join("\n"));
  const out = findLaunchedReviewer({
    agentDir: w.agentDir,
    sessionFile: null,
    parentSessionId: PARENT,
    planPath: PLAN,
    since: SINCE,
  });
  assert.equal(out.ok, true);
  assert.equal(out.record.task_id, "st_done_03");
});
