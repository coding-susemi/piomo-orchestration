// Regression: a complete multi-chunk child read must hash to the frozen
// snapshot even though the host appends a remaining-lines footer and each
// chunk keeps its trailing newline.
//
// handoff.mjs used to fold the footer into the chunk text and join chunks with
// an extra newline, so every two-chunk read became CHILD_READ_SHA_MISMATCH even
// though the reviewer read the whole file.  The live R5 round st_01a2547e hit
// this: it read 180 + 69 lines and the joined bytes differed by one blank line.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { readChildSessionRead } from "../handoff.mjs";

function tempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function sha256(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function world(t) {
  const root = tempRoot(t, "prc-child-read-");
  const ws = path.join(root, "ws");
  const agent = path.join(root, "agent");
  const planPath = path.join(ws, ".omo", "plans", "sample.md");
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  return { root, ws, agent, planPath };
}

function writeTask(w, { planText, reads, finalResponse = "[REJECT]\n" }) {
  const taskId = "st_read_regression";
  const childSessionId = "child-read-regression";
  const createdAt = "2026-12-08T07:12:05.497Z";
  const terminalAt = "2026-12-08T07:14:52.209Z";
  const tasks = path.join(w.ws, ".omo", "senpi-task", "tasks");
  const sessionDir = path.join(w.ws, ".omo", "senpi-task", "children", taskId, "sessions", childSessionId);
  fs.mkdirSync(tasks, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });

  const rows = [
    {
      type: "session",
      id: childSessionId,
      cwd: w.ws,
      spawnedBy: { taskId, parentSessionId: "parent-read-regression" },
    },
  ];
  reads.forEach((read, index) => {
    const callId = `call-${index + 1}`;
    rows.push({
      type: "message",
      timestamp: createdAt,
      message: {
        role: "assistant",
        content: [{
          type: "toolCall",
          id: callId,
          name: "read",
          arguments: { path: w.planPath, offset: read.offset, limit: read.limit },
        }],
      },
    });
    const content = [{ type: "text", text: read.text }];
    if (read.footer) content.push({ type: "text", text: read.footer, audience: "model" });
    rows.push({
      type: "message",
      timestamp: createdAt,
      message: {
        role: "toolResult",
        toolCallId: callId,
        toolName: "read",
        isError: false,
        content,
      },
    });
  });
  rows.push({
    type: "message",
    timestamp: terminalAt,
    message: { role: "assistant", content: [{ type: "text", text: finalResponse }] },
  });
  fs.writeFileSync(
    path.join(sessionDir, `2026-12-08T07-12-05-522Z_${childSessionId}.jsonl`),
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );

  const record = {
    task_id: taskId,
    parent_session_id: "parent-read-regression",
    child_session_id: childSessionId,
    agent_type: "plan-reviewer",
    execution_mode: "foreground",
    status: "completed",
    created_at: createdAt,
    started_at: createdAt,
    terminal_at: terminalAt,
    final_response: finalResponse,
    spawn_spec: { prompt: `Review the work plan at ${w.planPath}` },
  };
  fs.writeFileSync(path.join(tasks, `${taskId}.json`), `${JSON.stringify(record)}\n`);
  fs.writeFileSync(w.planPath, planText);
  return record;
}

function readBack(w, record, expectedSha) {
  return readChildSessionRead({
    agentDir: w.agent,
    taskRecord: record,
    planPath: w.planPath,
    expectedSha,
    workspaceRoot: w.ws,
  });
}

test("a two-chunk read with a host footer binds to its frozen snapshot", (t) => {
  const w = world(t);
  const lines = Array.from({ length: 200 }, (_, index) => `line ${index + 1}: BODY-SENTINEL-multichunk`);
  const planText = `${lines.join("\n")}\n`;
  const first = `${lines.slice(0, 120).join("\n")}\n`;
  const second = `${lines.slice(120).join("\n")}\n`;
  const record = writeTask(w, {
    planText,
    reads: [
      { offset: 1, limit: 120, text: first, footer: "[80 more lines in file. Use offset=121 to continue.]" },
      { offset: 121, limit: 120, text: second, footer: null },
    ],
  });

  const read = readBack(w, record, sha256(planText));
  assert.equal(read.ok, true, read.reason);
  assert.equal(read.sha256, sha256(planText));
  assert.equal(read.readChunks, 2);
  assert.equal(read.childSessionId, record.child_session_id);
  assert.equal(read.terminalEvent, record.terminal_at);
});

test("the same read cannot bind to different bytes", (t) => {
  const w = world(t);
  const lines = Array.from({ length: 200 }, (_, index) => `line ${index + 1}: BODY-SENTINEL-negative`);
  const planText = `${lines.join("\n")}\n`;
  const first = `${lines.slice(0, 120).join("\n")}\n`;
  const second = `${lines.slice(120).join("\n")}\n`;
  const record = writeTask(w, {
    planText,
    reads: [
      { offset: 1, limit: 120, text: first, footer: "[80 more lines in file. Use offset=121 to continue.]" },
      { offset: 121, limit: 120, text: second, footer: null },
    ],
  });

  const read = readBack(w, record, sha256(`${planText}different`));
  assert.equal(read.ok, false);
  assert.equal(read.reason, "CHILD_READ_SHA_MISMATCH");
});

test("a footer-shaped ending inside one content part stays file bytes", (t) => {
  const w = world(t);
  const planText = "alpha\n[9 more lines in file. Use offset=10 to continue.]\n";
  const record = writeTask(w, {
    planText,
    reads: [{ offset: 1, limit: 100, text: planText, footer: null }],
  });

  const read = readBack(w, record, sha256(planText));
  assert.equal(read.ok, true, read.reason);
  assert.equal(read.readChunks, 1);
});

function sliceLines(lines, from, to) {
  return `${lines.slice(from - 1, to).join("\n")}\n`;
}

test("two-chunk full read followed by overlapping spot-check rereads still binds", (t) => {
  const w = world(t);
  const lines = Array.from({ length: 305 }, (_, index) => `line ${index + 1}: BODY-SENTINEL-st01a28b55`);
  const planText = `${lines.join("\n")}\n`;
  const record = writeTask(w, {
    planText,
    reads: [
      { offset: 1, limit: 160, text: sliceLines(lines, 1, 160), footer: "[145 more lines in file. Use offset=161 to continue.]" },
      { offset: 161, limit: 160, text: sliceLines(lines, 161, 305), footer: null },
      { offset: 25, limit: 45, text: sliceLines(lines, 25, 69), footer: "[236 more lines in file. Use offset=70 to continue.]" },
      { offset: 144, limit: 45, text: sliceLines(lines, 144, 188), footer: "[117 more lines in file. Use offset=189 to continue.]" },
      { offset: 228, limit: 45, text: sliceLines(lines, 228, 272), footer: "[33 more lines in file. Use offset=273 to continue.]" },
      { offset: 285, limit: 45, text: sliceLines(lines, 285, 305), footer: null },
    ],
  });

  const read = readBack(w, record, sha256(planText));
  assert.equal(read.ok, true, read.reason);
  assert.equal(read.sha256, sha256(planText));
  assert.equal(read.readChunks, 2);
});

test("three-chunk full read with duplicate and overlapping rereads still binds", (t) => {
  const w = world(t);
  const lines = Array.from({ length: 305 }, (_, index) => `line ${index + 1}: BODY-SENTINEL-three-chunk`);
  const planText = `${lines.join("\n")}\n`;
  const record = writeTask(w, {
    planText,
    reads: [
      { offset: 1, limit: 100, text: sliceLines(lines, 1, 100), footer: "[205 more lines in file. Use offset=101 to continue.]" },
      { offset: 101, limit: 100, text: sliceLines(lines, 101, 200), footer: "[105 more lines in file. Use offset=201 to continue.]" },
      { offset: 201, limit: 120, text: sliceLines(lines, 201, 305), footer: null },
      { offset: 1, limit: 100, text: sliceLines(lines, 1, 100), footer: "[205 more lines in file. Use offset=101 to continue.]" },
      { offset: 50, limit: 90, text: sliceLines(lines, 50, 139), footer: "[166 more lines in file. Use offset=140 to continue.]" },
      { offset: 180, limit: 80, text: sliceLines(lines, 180, 259), footer: "[46 more lines in file. Use offset=260 to continue.]" },
      { offset: 280, limit: 40, text: sliceLines(lines, 280, 305), footer: null },
    ],
  });

  const read = readBack(w, record, sha256(planText));
  assert.equal(read.ok, true, read.reason);
  assert.equal(read.sha256, sha256(planText));
  assert.equal(read.readChunks, 3);
});

test("gapped read with non-bridging partial rereads is rejected", (t) => {
  const w = world(t);
  const lines = Array.from({ length: 305 }, (_, index) => `line ${index + 1}: BODY-SENTINEL-gapped`);
  const planText = `${lines.join("\n")}\n`;
  const record = writeTask(w, {
    planText,
    reads: [
      { offset: 1, limit: 150, text: sliceLines(lines, 1, 150), footer: "[155 more lines in file. Use offset=151 to continue.]" },
      { offset: 161, limit: 160, text: sliceLines(lines, 161, 305), footer: null },
      { offset: 25, limit: 45, text: sliceLines(lines, 25, 69), footer: "[236 more lines in file. Use offset=70 to continue.]" },
      { offset: 144, limit: 45, text: sliceLines(lines, 144, 188), footer: "[117 more lines in file. Use offset=189 to continue.]" },
      { offset: 285, limit: 45, text: sliceLines(lines, 285, 305), footer: null },
    ],
  });

  const read = readBack(w, record, sha256(planText));
  assert.equal(read.ok, false);
  assert.equal(read.reason, "CHILD_READ_SHA_MISMATCH");
});

test("truncated or mutated bytes in a multi-chunk read with rereads are rejected", (t) => {
  const lines = Array.from({ length: 305 }, (_, index) => `line ${index + 1}: BODY-SENTINEL-tampered`);
  const planText = `${lines.join("\n")}\n`;

  // Truncated chain: stops at line 250 with remaining lines still unread.
  const wTrunc = world(t);
  const truncRecord = writeTask(wTrunc, {
    planText,
    reads: [
      { offset: 1, limit: 160, text: sliceLines(lines, 1, 160), footer: "[145 more lines in file. Use offset=161 to continue.]" },
      { offset: 161, limit: 90, text: sliceLines(lines, 161, 250), footer: "[55 more lines in file. Use offset=251 to continue.]" },
      { offset: 25, limit: 45, text: sliceLines(lines, 25, 69), footer: "[236 more lines in file. Use offset=70 to continue.]" },
    ],
  });
  const truncRead = readBack(wTrunc, truncRecord, sha256(planText));
  assert.equal(truncRead.ok, false);
  assert.equal(truncRead.reason, "CHILD_READ_SHA_MISMATCH");

  // Mutated bytes: contiguous line 1..305 chain, but one byte differs from frozen snapshot.
  const wMut = world(t);
  const mutatedSecond = sliceLines(lines, 161, 305).replace("line 200:", "line 200!");
  const mutRecord = writeTask(wMut, {
    planText,
    reads: [
      { offset: 1, limit: 160, text: sliceLines(lines, 1, 160), footer: "[145 more lines in file. Use offset=161 to continue.]" },
      { offset: 161, limit: 160, text: mutatedSecond, footer: null },
      { offset: 25, limit: 45, text: sliceLines(lines, 25, 69), footer: "[236 more lines in file. Use offset=70 to continue.]" },
    ],
  });
  const mutRead = readBack(wMut, mutRecord, sha256(planText));
  assert.equal(mutRead.ok, false);
  assert.equal(mutRead.reason, "CHILD_READ_SHA_MISMATCH");
});
