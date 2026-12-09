// allow: SIZE_OK - one focused coverage-delta harness for two reviewer findings:
// the ID-less Markdown key identity/resolution path and the empty-open-cache recovery of
// three bound blockers. The prior 41 cases are untouched and are not run in this diagnostic.
//
// Reviewer finding 1: an unnumbered Markdown blocker has a hash-based key, but its prompt
// shows an auto-assigned [B<n>]. Re-reporting that shown number must resolve to the same
// original key (SAME_BLOCKER, no second key), and Resolved: [B<n>] on changed bytes must
// close that original key so ordinary handoff approval is possible. A mixed response must
// not renumber an actual numbered Markdown key.
// Reviewer finding 2: a legitimate ledger with three bound blockers but an empty open-key
// cache must recover all three at the real R2 gate, and a repeated report of the same three
// must keep their identities, yield SAME_BLOCKER, and add no duplicate round.
//
// Synthetic temp roots and supported fixture mechanisms only: real gate/task/receipt
// rounds, ConvergenceLedger.toJSON/fromJSON, saveConvergenceLedger. No bypass, no live
// record manipulation, no unauthorized approval, no product/test/fixture edits.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { gate, handoff } from "../extension.mjs";
import { completeByKey, readState } from "../state.mjs";
import { ConvergenceLedger } from "../convergence.mjs";
import { loadConvergenceLedger, resolveReviewRound, saveConvergenceLedger } from "../handoff.mjs";

const PROMPT_PLAN = "sample.md";
const DEFAULT_PLAN = "# Sample plan\n\nBODY-SENTINEL-t8r4 paragraph.\n\n1. do the work\n";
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
const TMP_PREFIX = `prc-t8r4-${process.pid}-`;
const LIVE_STATE = "C:/Users/USER/.omo-stable-500/home/.omo/agent/plan-review-convergence/state";

const BASELINE_ENV = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const TEMP_ROOTS = new Set();
const ALL_ROOTS = [];

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function ownerRequestText(planName, limit) {
  const limitText = limit === undefined ? "" : ` review limit: ${limit}.`;
  return `<user-request>Review .omo/plans/${planName} for blockers.${limitText}</user-request>`;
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

function world(t, { plans = { [PROMPT_PLAN]: DEFAULT_PLAN }, users = [ownerRequestText(PROMPT_PLAN, 5)] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  TEMP_ROOTS.add(root);
  ALL_ROOTS.push(root);
  const w = {
    root,
    agent: path.join(root, "agent"),
    ws: path.join(root, "ws"),
    state: path.join(root, "state"),
    sessionId: "owner-r4",
    planName: PROMPT_PLAN,
  };
  w.sessionFile = path.join(w.agent, "sessions", `${w.sessionId}.jsonl`);
  w.planPath = path.join(w.ws, ".omo", "plans", PROMPT_PLAN);
  w.prompt = `Review the work plan at .omo/plans/${PROMPT_PLAN} for contradictions and blocking issues.`;
  fs.mkdirSync(path.dirname(w.sessionFile), { recursive: true });
  fs.mkdirSync(path.dirname(w.planPath), { recursive: true });
  for (const [name, text] of Object.entries(plans)) {
    fs.writeFileSync(path.join(w.ws, ".omo", "plans", name), text);
  }
  const rows = [{ type: "session", id: w.sessionId, cwd: w.ws }];
  for (const text of users) {
    rows.push({ type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: text } });
  }
  fs.writeFileSync(w.sessionFile, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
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

function promptBlocks(prompt) {
  return String(prompt).split("\n").filter((line) => /^\[B\d+\] — /u.test(line));
}

function unnumberedMarkdownKey(ledger) {
  const key = (ledger.openKeys?.() ?? []).find((value) => value.startsWith("md:") && !value.startsWith("md:id:"));
  assert.ok(key, `no unnumbered Markdown key in ${JSON.stringify(ledger.openKeys?.() ?? [])}`);
  return key;
}

function seedEmptyOpenCache(w) {
  const state = readLatest(w);
  const ledger = loadConvergenceLedger({ stateRoot: w.state, W: state.W });
  assert.ok(ledger, "convergence ledger missing");
  const document = ledger.toJSON();
  document.open = [];
  const seeded = ConvergenceLedger.fromJSON(document);
  assert.ok(seeded, "ledger serialization did not round-trip");
  saveConvergenceLedger({ stateRoot: w.state, ledger: seeded });
  return { state, seeded };
}

// ---------------------------------------------------------------------------
// Finding 1a: an unnumbered Markdown blocker keeps its key when [B1] returns
// ---------------------------------------------------------------------------

test("an unnumbered Markdown blocker keeps its key when the shown number is re-reported", (t) => {
  const w = world(t);
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  const first = bindRound(w, {
    taskId: "st_r4_md_r1_01a22506",
    planText: v1,
    raw: "[REJECT]\n## Blocking Issues\n1. Missing guard\n",
  });
  assert.equal(first.ledger.openKeys().length, 1);
  const originalKey = unnumberedMarkdownKey(first.ledger);

  fs.writeFileSync(w.planPath, v2);
  const r2 = runGate(w);
  assert.equal(r2?.kind, "force", r2?.message ?? "");
  assert.ok(
    promptBlocks(r2.prompt).includes("[B1] — Missing guard"),
    `shown number missing from R2 prompt: ${promptBlocks(r2.prompt).join(" | ")}`,
  );
  const second = bindRound(w, {
    taskId: "st_r4_md_r2_01a22506",
    planText: v2,
    raw: "[REJECT]\n## Blocking Issues\n1. [B1] Missing guard\n",
  });
  assert.deepEqual(second.ledger.openKeys(), [originalKey]);
  assert.equal(second.ledger.openKeys().some((key) => key.startsWith("md:id:")), false);
  assertDeny(runGate(w), "PRC_NO_PROGRESS_SAME_BLOCKER");
  const ledger = loadConvergenceLedger({ stateRoot: w.state, W: readLatest(w).W });
  assert.equal(ledger.rounds.length, 2);
});

// ---------------------------------------------------------------------------
// Finding 1b: explicit resolution closes the original unnumbered key
// ---------------------------------------------------------------------------

test("an explicit resolution of an unnumbered Markdown blocker closes its original key", (t) => {
  const w = world(t);
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  const first = bindRound(w, {
    taskId: "st_r4_res_r1_01a22506",
    planText: v1,
    raw: "[REJECT]\n## Blocking Issues\n1. Missing guard\n",
  });
  const originalKey = unnumberedMarkdownKey(first.ledger);
  fs.writeFileSync(w.planPath, v2);
  assert.equal(runGate(w)?.kind, "force");
  const second = bindRound(w, {
    taskId: "st_r4_res_r2_01a22506",
    planText: v2,
    raw: "[OKAY]\n## Non-blocking Notes\n- fine\nResolved: [B1]\n",
  });
  assert.equal(second.receipt.status, "APPROVED");
  assert.deepEqual(second.ledger.openKeys(), []);
  assert.equal(second.ledger.toJSON().closed.includes(originalKey), true);
  assertDeny(runGate(w), "PRC_ALREADY_APPROVED");
  const handed = handoff({}, "omo-executor", { prompt: `execute plan .omo/plans/${w.planName} now` }, null);
  const text = typeof handed === "string" ? handed : handed?.prompt;
  assert.ok(String(text).includes("[PRC_HANDOFF APPROVED"), String(text).slice(0, 300));
});

// ---------------------------------------------------------------------------
// Finding 1c: actual numbered Markdown is not renumbered in a mixed response
// ---------------------------------------------------------------------------

test("a mixed response keeps an actual numbered Markdown key unchanged", (t) => {
  const w = world(t);
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  const first = bindRound(w, {
    taskId: "st_r4_mix_r1_01a22506",
    planText: v1,
    raw: "[REJECT]\n## Blocking Issues\n1. [B7] Stable numbered\n2. Unnumbered secondary\n",
  });
  const keys = first.ledger.openKeys();
  assert.equal(keys.includes("md:id:7"), true);
  assert.equal(keys.some((key) => key.startsWith("md:") && !key.startsWith("md:id:")), true);
  assert.equal(keys.length, 2);

  fs.writeFileSync(w.planPath, v2);
  const r2 = runGate(w);
  assert.equal(r2?.kind, "force", r2?.message ?? "");
  const blocks = promptBlocks(r2.prompt);
  assert.equal(blocks.filter((line) => line === "[B7] — [B7] Stable numbered").length, 1);
  assert.equal(blocks.some((line) => line.endsWith("— [B7] Stable numbered") && !line.startsWith("[B7] ")), false);
  assert.equal(blocks.some((line) => /^\[B\d+\] — Unnumbered secondary$/u.test(line)), true);
});

// ---------------------------------------------------------------------------
// Finding 2: empty open cache recovers three bound blockers
// ---------------------------------------------------------------------------

test("an empty open cache recovers three bound blockers and repeats as SAME_BLOCKER", (t) => {
  const w = world(t);
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  const rawThree = "[REJECT]\n## Blocking Issues\n1. [B1] One\n2. [B2] Two\n3. [B3] Three\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  const first = bindRound(w, {
    taskId: "st_r4_three_r1_01a22506",
    planText: v1,
    raw: rawThree,
  });
  assert.deepEqual(first.ledger.openKeys(), ["md:id:1", "md:id:2", "md:id:3"]);
  const state = readLatest(w);
  const ledger = loadConvergenceLedger({ stateRoot: w.state, W: state.W });
  assert.equal(ledger.rounds.length, 1);
  assert.equal(ledger.rounds[0].openKeys.length, 3);
  assert.equal(
    ledger.rounds[0].findings.filter((finding) => finding.classification === "actual-blocker"
      && finding.receiptRef === "st_r4_three_r1_01a22506").length,
    3,
  );

  seedEmptyOpenCache(w);
  const before = loadConvergenceLedger({ stateRoot: w.state, W: state.W });
  assert.deepEqual(before.openKeys(), []);
  assert.equal(before.rounds.length, 1);
  assert.equal(before.rounds[0].openKeys.length, 3);

  fs.writeFileSync(w.planPath, v2);
  const r2 = runGate(w);
  assert.equal(r2?.kind, "force", r2?.message ?? "");
  assert.deepEqual(promptBlocks(r2.prompt), ["[B1] — [B1] One", "[B2] — [B2] Two", "[B3] — [B3] Three"]);

  const second = bindRound(w, {
    taskId: "st_r4_three_r2_01a22506",
    planText: v2,
    raw: rawThree,
  });
  assert.deepEqual(second.ledger.openKeys(), ["md:id:1", "md:id:2", "md:id:3"]);
  assertDeny(runGate(w), "PRC_NO_PROGRESS_SAME_BLOCKER");
  const after = loadConvergenceLedger({ stateRoot: w.state, W: readLatest(w).W });
  assert.equal(after.rounds.length, 2);
});

// ---------------------------------------------------------------------------
// Isolation
// ---------------------------------------------------------------------------

test("all r4 workspaces are temp-scoped and live PRC state is untouched", (t) => {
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
