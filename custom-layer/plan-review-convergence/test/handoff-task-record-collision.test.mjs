// allow: SIZE_OK - one focused regression file for cross-project task-id
// collisions in the launch-to-record link; synthetic temp roots only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { findLaunchedReviewer, findTaskRecord } from "../handoff.mjs";

const PARENT = "parent-collision-01";
const FOREIGN = "parent-collision-foreign";
const PLAN = "C:/repo/.omo/plans/sample.md";
const SINCE = "2026-12-07T16:56:15.468Z";
const T0 = Date.parse(SINCE) + 1000;
// Both projects minted the same short id from the launch time in the live
// incident (doriterm-susemi / game-tierlist-live, 2026-12-07).
const TASK_ID = "st_01a25234";

function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prc-task-collision-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  const sessionFile = path.join(agentDir, "sessions", "--demo--", `${PARENT}.jsonl`);
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: PARENT })}\n`);
  return { root, agentDir, sessionFile };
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

function putRecord(w, project, overrides = {}) {
  const tasks = path.join(w.agentDir, "projects", project, "senpi-task", "tasks");
  fs.mkdirSync(tasks, { recursive: true });
  const record = {
    task_id: TASK_ID,
    agent_type: "plan-reviewer",
    parent_session_id: PARENT,
    root_session_id: PARENT,
    child_session_id: "child-local",
    execution_mode: "in-process",
    status: "completed",
    created_at: new Date(T0).toISOString(),
    started_at: new Date(T0).toISOString(),
    terminal_at: new Date(T0 + 5000).toISOString(),
    ...overrides,
  };
  fs.writeFileSync(path.join(tasks, `${TASK_ID}.json`), `${JSON.stringify(record)}\n`);
}

function call(w) {
  return findLaunchedReviewer({
    agentDir: w.agentDir,
    sessionFile: w.sessionFile,
    parentSessionId: PARENT,
    planPath: PLAN,
    since: SINCE,
  });
}

test("a foreign project record with the same short task id is never bound", (t) => {
  const w = world(t);
  // The foreign record sorts first and predates the reservation, like the live
  // collision.  Parent identity, not directory order, must decide.
  putRecord(w, "aaa-foreign", {
    agent_type: null,
    parent_session_id: FOREIGN,
    root_session_id: FOREIGN,
    child_session_id: "child-foreign",
    created_at: new Date(T0 - 7000).toISOString(),
    started_at: new Date(T0 - 7000).toISOString(),
  });
  putRecord(w, "zzz-local");
  appendSession(w, [taskCall("call_one", T0), taskResult("call_one", TASK_ID, T0 + 9000)]);
  const out = call(w);
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.record.task_id, TASK_ID);
  assert.equal(out.record.parent_session_id, PARENT);
  assert.equal(out.record.child_session_id, "child-local");
});

test("a foreign-only same-id record fails closed instead of reporting a parent mismatch", (t) => {
  const w = world(t);
  putRecord(w, "aaa-foreign", {
    parent_session_id: FOREIGN,
    root_session_id: FOREIGN,
    child_session_id: "child-foreign",
    created_at: new Date(T0 - 7000).toISOString(),
    started_at: new Date(T0 - 7000).toISOString(),
  });
  appendSession(w, [taskCall("call_one", T0), taskResult("call_one", TASK_ID, T0 + 9000)]);
  const out = call(w);
  assert.equal(out.ok, false);
  assert.equal(out.reason, "LAUNCH_TASK_NOT_FOUND");
  assert.equal(out.classification, "unresolved");
  assert.equal(out.observed.recordFailures.foreign, 1);
  assert.equal(out.observed.recordFailures.parent, 0);
});

test("the record lookup selects by parent identity and refuses an ambiguous bare id", (t) => {
  const w = world(t);
  putRecord(w, "aaa-foreign", {
    parent_session_id: FOREIGN,
    root_session_id: FOREIGN,
    child_session_id: "child-foreign",
  });
  putRecord(w, "zzz-local");
  const bound = findTaskRecord(w.agentDir, TASK_ID, null, { parentSessionId: PARENT });
  assert.equal(bound?.parent_session_id, PARENT);
  assert.equal(bound?.child_session_id, "child-local");
  assert.equal(findTaskRecord(w.agentDir, TASK_ID), null);
  assert.equal(findTaskRecord(w.agentDir, TASK_ID, null, { parentSessionId: PARENT, rootSessionId: "other-root" }), null);
});
