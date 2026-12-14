// allow: SIZE_OK - one integration harness: gate admission, forced round prompt, budget provenance,
// receipt binding, convergence progress and handoff approval must be exercised against one real surface.
//
// Todo 8 acceptance mapping (plan: .omo/plans/harness-review-opt-prometheus-v1-20261128.md)
//   R1 force + no plan body ................ "R1 gate forces ...", "first reservation"
//   parseOwnerLimit ........................ "parseOwnerLimit reads the owner request section"
//   explicit first limit / default ........ "an explicit first-request limit ...", "first request provenance ..."
//   default vs owner budget in gate ....... "default provenance does not exhaust ..."
//   size 45000/45001 ...................... "45,000 bytes is admitted and 45,001 is refused"
//   backup / clone / duplicate / anchor ... "a backup path ...", "an identical-byte clone ...", "duplicate owner request ..."
//   owner request missing / invalid ...... "no host owner request ...", "an unresolved prompt path ...", "a missing plan ..."
//   rollback / backup history ............ "a restored ledger and anchor ...", "backup history blocks ..."
//   consult accounting ................... "a legacy consultation reservation ..."
//   stopped / resumed / unresolved ....... "a stopped review ...", "a published question ...", "a host-recorded owner answer ..."
//   receipt binding + R2 force ........... "the gate binds a completed reviewer receipt ..."
//   A+B -> B closure ..................... "A+B then B ..."
//   A -> B -> A oscillation .............. "A -> B -> A ..."
//   Resolved closure + R3 ................ "a changed body with Resolved ..."
//   three blockers / SAME_BLOCKER ........ "three blockers ..."
//   OKAY with an open blocker ............ "an [OKAY] round with an open blocker ..."
//   authorized closure ................... "Resolved [B1] closes ..."
//   exactly-once receipts ................ "one receipt per launch ..."
//   lead submission is display only ...... "a lead submission cannot add ..."
//   direct handoff without a gate ........ "a direct handoff without a gate ..."
//
// Every test builds its own mkdtemp workspace; no test reads or writes live PRC state,
// starts a model, touches the network, or uses credentials.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readPlanBundle } from "../plan-bundle.mjs";

import { gate, handoff, parseOwnerLimit } from "../extension.mjs";
import {
  SCHEMA,
  completeByKey,
  initialize,
  logicalKey,
  markStop,
  readState,
  reserve,
} from "../state.mjs";
import { loadConvergenceLedger, resolveReviewRound } from "../handoff.mjs";
import { reserveManual } from "../owner-resume.mjs";

const PROMPT_PLAN = "sample.md";
const DEFAULT_PLAN = "# Sample plan\n\nBODY-SENTINEL-t8-4f2c paragraph.\n\n1. do the work\n";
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
const TMP_PREFIX = `prc-t8-${process.pid}-`;
const LIVE_STATE = "C:/Users/USER/.omo-stable-500/home/.omo/agent/plan-review-convergence/state";

const BASELINE_ENV = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const TEMP_ROOTS = new Set();
const ALL_ROOTS = [];

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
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
    return {
      exists: true,
      mtimeMs: stat.mtimeMs,
      names: fs.readdirSync(LIVE_STATE).sort(),
    };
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
    sessionId: "owner-session-t8",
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

function ledgerCount(w) {
  if (!fs.existsSync(w.state)) return 0;
  return fs.readdirSync(w.state)
    .filter((entry) => fs.existsSync(path.join(w.state, entry, "state-0.json")))
    .length;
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

function runGate(w, prompt = w.prompt, role = "plan-reviewer") {
  try {
    return gate({}, role, { prompt }, null);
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
  role = "plan-reviewer",
  phaseReads = [],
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
  for (const [index, phase] of phaseReads.entries()) {
    const id = `read-${taskId}-phase-${index}`;
    rows.splice(-1, 0,
      { type: "message", timestamp: createdAt, message: { role: "assistant", content: [
        { type: "toolCall", id, name: "read", arguments: { path: phase.path } },
      ] } },
      { type: "message", timestamp: createdAt, message: {
        role: "toolResult", toolCallId: id, toolName: "read", isError: false,
        content: [{ type: "text", text: phase.text }],
      } },
    );
  }
  fs.writeFileSync(path.join(children, `${taskId}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const record = {
    task_id: taskId,
    parent_session_id: w.sessionId,
    child_session_id: childSessionId,
    agent_type: role,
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

function resolveRoundOrFail(w, state, currentSha = sha256File(w.planPath)) {
  try {
    return resolveReviewRound({
      agentDir: w.agent,
      stateRoot: w.state,
      state,
      planPath: w.planPath,
      currentSha,
      parentSessionId: w.sessionId,
      parentSessionFile: w.sessionFile,
      workspaceRoot: w.ws,
    });
  } catch (error) {
    assert.fail(`resolveReviewRound() threw instead of binding the receipt:\n${error?.stack ?? error}`);
  }
}

function sha256File(file) {
  return sha256Bytes(fs.readFileSync(file));
}

function bindRound(w, { taskId, planText, raw, role = "plan-reviewer" }) {
  const state = readLatest(w);
  const completed = completeByKey({
    root: w.state,
    key: state.W,
    launchKey: state.launchKey,
    childReceiptId: taskId,
  });
  assert.equal(completed.ok, true, `completeByKey failed: ${completed.reason}`);
  putTask(w, {
    taskId,
    childSessionId: `child-${taskId}`,
    planText,
    raw,
    createdAt: new Date(Date.parse(state.reservedAt) + 1000).toISOString(),
    terminalAt: new Date(Date.parse(state.reservedAt) + 2000).toISOString(),
    role,
  });
  return resolveRoundOrFail(w, readState(w.state, state.W));
}

for (const missingPhase of [false, true]) {
  test(`phase bundle ${missingPhase ? "cannot earn approval from a clone read" : "earns approval when all member reads match"}`, t => {
    const w = world(t, { plans: { [PROMPT_PLAN]:
      `# Sample\n\n## Scope\n\nIS-1\n\n## Todos\n\n- [ ] 1. First\n  ${"a".repeat(24000)}\n\n- [ ] 2. Second\n  ${"b".repeat(24000)}\n` } });
    const scripts = process.env.PRC_ULW_PLAN_SCRIPTS ?? fileURLToPath(new URL(
      "../../../../../staging/memory-rollback-5.1.81-prc-r2/package/plugin/skills/ulw-plan/scripts/",
      import.meta.url,
    ));
    execFileSync(process.execPath, [path.join(scripts, "plan-size-guard.mjs"), w.planPath, "--split"]);
    if (!missingPhase) {
      fs.writeFileSync(w.planPath, fs.readFileSync(w.planPath, "utf8").replace(/\r?\n/g, "\r\n"));
      assertDeny(runGate(w), "PRC_PLAN_BUNDLE_INVALID:PRESERVATION_FAIL");
      assert.equal(stateFileCount(w), 0);
      execFileSync(process.execPath, [path.join(scripts, "plan-size-guard.mjs"), w.planPath, "--reseal"]);
    }
    const bundle = readPlanBundle(w.planPath);
    const gated = runGate(w);
    assert.equal(gated.kind, "force");
    assert.ok(bundle.files.every(file => gated.prompt.includes(file.name)));
    const state = readLatest(w);
    const taskId = "st_bundle";
    const phaseReads = bundle.files.map(file => ({ path: file.path, text: fs.readFileSync(file.path, "utf8") }));
    if (missingPhase) phaseReads[1].path = path.join(w.ws, "unrelated.md");
    putTask(w, {
      taskId, childSessionId: "bundle-child", phaseReads, raw: "[OKAY]",
      planText: fs.readFileSync(w.planPath, "utf8"),
      createdAt: new Date(Date.parse(state.reservedAt) + 1000).toISOString(),
      terminalAt: new Date(Date.parse(state.reservedAt) + 2000).toISOString(),
    });
    const completed = completeByKey({ root: w.state, key: state.W, launchKey: state.launchKey, childReceiptId: taskId });
    assert.equal(completed.ok, true);
    const result = resolveRoundOrFail(w, readState(w.state, state.W), bundle.sha256);
    assert.equal(result.receipt?.status, missingPhase ? "INCONCLUSIVE" : "APPROVED");
    if (!missingPhase) {
      fs.appendFileSync(bundle.files[1].path, "\nchanged after review\n");
      assertDeny(runGate(w), "PRC_PLAN_BUNDLE_INVALID:MANIFEST_DRIFT");
      execFileSync(process.execPath, [path.join(scripts, "plan-size-guard.mjs"), w.planPath, "--reseal"]);
      assert.notEqual(readPlanBundle(w.planPath).sha256, bundle.sha256);
      assertDeny(runGate(w), "PRC_");
      assert.notEqual(gateLogEvents(w).at(-1)?.reason, "PRC_ALREADY_APPROVED");
    }
  });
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
    planSha256: sha256Bytes(planText),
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
  return { key, dir, state, planSha256: state.planSha256 };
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

// ---------------------------------------------------------------------------
// Owner-request limit parsing
// ---------------------------------------------------------------------------

test("parseOwnerLimit reads only the owner request section", () => {
  const owned = parseOwnerLimit("<user-request>review limit: 1</user-request>");
  assert.equal(owned.explicit, 1);
  assert.equal(owned.source, "owner-request");
  const skillOnly = parseOwnerLimit("<skill-instruction>review_round_limit: 4</skill-instruction><user-request>do it</user-request>");
  assert.equal(skillOnly.explicit, undefined);
  assert.equal(skillOnly.source, "default");
  const ambiguous = parseOwnerLimit("<user-request>review limit: 1 and review limit: 3</user-request>");
  assert.equal(ambiguous.source, "ambiguous");
  assert.equal(ambiguous.explicit, undefined);
});

// ---------------------------------------------------------------------------
// R1 forced prompt and ordinary first reservation
// ---------------------------------------------------------------------------

test("R1 gate forces the round-1 prompt without the plan body", (t) => {
  const w = world(t);
  const result = runGate(w);
  assert.equal(result?.kind, "force");
  assert.match(result.prompt, /Find execution blockers/u);
  assert.ok(result.prompt.includes("sample.md"));
  assert.ok(result.prompt.includes(w.planPath));
  assert.equal(result.prompt.includes("BODY-SENTINEL-t8-4f2c"), false);
  const events = gateLogEvents(w);
  assert.ok(events.some((event) => event.event === "round-prompt" && event.roundNo === 1));
  assert.ok(events.some((event) => event.event === "allow"));
});

test("the first reservation freezes the admitted plan digest", (t) => {
  const w = world(t);
  assert.equal(runGate(w)?.kind, "force");
  const state = readLatest(w);
  assert.equal(state.status, "reserved");
  assert.equal(state.autoUsed, 1);
  assert.equal(state.roundNo, 1);
  assert.equal(state.reviewedBodySha256, sha256File(w.planPath));
  assert.equal(typeof state.launchKey, "string");
  assert.ok(state.launchKey.length > 0);
});

// ---------------------------------------------------------------------------
// Ordinary absence / invalid-state denials
// ---------------------------------------------------------------------------

test("a prompt without a plan path is denied", (t) => {
  const w = world(t);
  assertDeny(runGate(w, "Review the plan for blockers."), "PRC_PLAN_PATH_UNRESOLVED");
});

test("a missing plan file is denied", (t) => {
  const w = world(t);
  assertDeny(
    runGate(w, "Review the work plan at .omo/plans/missing.md for contradictions."),
    "PRC_PLAN_UNREADABLE",
  );
});

test("no host owner request is denied without a ledger", (t) => {
  const w = world(t, { users: ["Review the work plan at .omo/plans/sample.md for blockers."] });
  writeOwner(w, ["unrelated owner message"]);
  assertDeny(runGate(w), "PRC_OWNER_REQUEST_MISSING");
  assert.equal(stateFileCount(w), 0);
});

test("an unconfigured state root is denied", (t) => {
  const w = world(t);
  delete process.env.PRC_STATE_ROOT;
  delete process.env.OMO_CODING_AGENT_DIR;
  assertDeny(runGate(w), "PRC_STATE_UNCONFIGURED");
});

test("an ambiguous first-request limit is denied before any ledger", (t) => {
  const w = world(t, {
    users: [`<user-request>Review .omo/plans/${PROMPT_PLAN} for blockers. review limit: 1 and review limit: 3.</user-request>`],
  });
  assertDeny(runGate(w), "PRC_BUDGET_AMBIGUOUS");
  assert.equal(stateFileCount(w), 0);
});

// ---------------------------------------------------------------------------
// Path guards and provenance guards
// ---------------------------------------------------------------------------

test("a backup path is denied before any snapshot or reservation", (t) => {
  const w = world(t);
  const backupName = "sample.md.bak-20260101";
  fs.writeFileSync(path.join(w.ws, ".omo", "plans", backupName), DEFAULT_PLAN);
  assertDeny(
    runGate(w, `Review the work plan at .omo/plans/${backupName} for contradictions.`),
    "PRC_PLAN_BACKUP_PATH",
  );
  assert.equal(stateFileCount(w), 0);
});

test("an identical-byte clone at another path is denied", (t) => {
  const w = world(t);
  assert.equal(runGate(w)?.kind, "force");
  fs.writeFileSync(path.join(w.ws, ".omo", "plans", "sample-copy.md"), DEFAULT_PLAN);
  assertDeny(
    runGate(w, "Review the work plan at .omo/plans/sample-copy.md for contradictions."),
    "PRC_PLAN_CLONE_DETECTED",
  );
});

test("duplicate owner request cannot fund a second plan", (t) => {
  const w = world(t, {
    plans: { [PROMPT_PLAN]: DEFAULT_PLAN, "second.md": "# Second plan\n\nother body\n" },
    users: ["/skill:ulw-plan review"],
  });
  assert.equal(runGate(w)?.kind, "force");
  assertDeny(
    runGate(w, "Review the work plan at .omo/plans/second.md for contradictions."),
    "PRC_DUPLICATE_REQUEST_PLAN",
  );
  assert.equal(ledgerCount(w), 1);
});

test("an original anchor alone refuses the same request for another slug", (t) => {
  const w = world(t, {
    plans: { [PROMPT_PLAN]: DEFAULT_PLAN, "second.md": "# Second plan\n\nother body\n" },
    users: ["/skill:ulw-plan review"],
  });
  assert.equal(runGate(w)?.kind, "force");
  fs.rmSync(w.state, { recursive: true, force: true });
  fs.mkdirSync(w.state, { recursive: true });
  assertDeny(
    runGate(w, "Review the work plan at .omo/plans/second.md for contradictions."),
    "PRC_DUPLICATE_REQUEST_PLAN",
  );
  assert.equal(stateFileCount(w), 0);
});

test("backup history blocks a fresh ledger but a valid ledger continues", (t) => {
  const blocked = world(t);
  fs.mkdirSync(path.join(blocked.state, "old"), { recursive: true });
  fs.writeFileSync(path.join(blocked.state, "old", "ledger.json.bak"), "{}\n");
  assertDeny(runGate(blocked), "PRC_LEDGER_BACKUP_HISTORY");
  assert.equal(stateFileCount(blocked), 0);

  const continued = world(t);
  assert.equal(runGate(continued)?.kind, "force");
  fs.writeFileSync(path.join(continued.state, "ledger.json.bak"), "{}\n");
  const second = runGate(continued);
  // The reservation is still unresolved, so the next decision is not a second
  // launch; the point is that the backup file did not turn it into a backup denial.
  assert.equal(String(second?.message ?? "").startsWith("PRC_LEDGER_BACKUP_HISTORY"), false);
  assert.equal(stateFileCount(continued), 2);
});

// ---------------------------------------------------------------------------
// Budget, first-request provenance and size boundary
// ---------------------------------------------------------------------------

test("an explicit first-request limit refuses the second automatic review", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 1)] });
  assert.equal(runGate(w)?.kind, "force");
  const denied = runGate(w);
  assertDeny(denied, "PRC_BUDGET_EXHAUSTED");
  const state = readLatest(w);
  assert.equal(state.autoUsed, 1);
  assert.equal(state.B, 1);
  assert.equal(state.firstRequestLimitSource, "owner-request");
});

test("a later owner message cannot raise the first-request limit", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 1)] });
  assert.equal(runGate(w)?.kind, "force");
  writeOwner(w, [ownerRequestText(PROMPT_PLAN, 1), ownerRequestText(PROMPT_PLAN, 3)]);
  assertDeny(runGate(w), "PRC_BUDGET_EXHAUSTED");
  const state = readLatest(w);
  assert.equal(state.B, 1);
  assert.equal(state.firstRequestLimit, 1);
  assert.equal(state.firstRequestLimitSource, "owner-request");
});

test("default provenance does not exhaust while owner-request provenance does", (t) => {
  const defaultWorld = world(t);
  writeSyntheticLedger(defaultWorld, { B: 5, autoUsed: 5, firstRequestLimitSource: "default" });
  const defaultDeny = runGate(defaultWorld);
  assert.equal(defaultDeny?.kind, "deny");
  assert.equal(String(defaultDeny.message).startsWith("PRC_BUDGET_EXHAUSTED"), false);
  assert.equal(readLatest(defaultWorld).autoUsed, 5);

  const ownerWorld = world(t);
  writeSyntheticLedger(ownerWorld, {
    B: 3,
    autoUsed: 5,
    firstRequestLimit: 3,
    firstRequestLimitSource: "owner-request",
  });
  assertDeny(runGate(ownerWorld), "PRC_BUDGET_EXHAUSTED");
  assert.equal(readLatest(ownerWorld).autoUsed, 5);
});

test("45,000 bytes is admitted and 45,001 is refused without a reservation", (t) => {
  const atLimit = world(t, { plans: { [PROMPT_PLAN]: "x".repeat(45000) } });
  const admitted = runGate(atLimit);
  assert.equal(admitted?.kind, "force");
  assert.equal(readLatest(atLimit).autoUsed, 1);

  const overLimit = world(t, { plans: { [PROMPT_PLAN]: "x".repeat(45001) } });
  assertDeny(runGate(overLimit), "PRC_PLAN_TOO_LARGE");
  assert.equal(stateFileCount(overLimit), 0);
});

test("oversized UTF-8 plans report the byte deficit and both remedies", (t) => {
  const w = world(t, { plans: { [PROMPT_PLAN]: "한".repeat(15001) } });
  const result = runGate(w);
  assertDeny(result, "PRC_PLAN_TOO_LARGE");
  assert.match(result.message, /currentBytes=45003.*PLAN_MAX_BYTES=45000.*excessBytes=3/);
  assert.match(result.message, /trim.*45,000 UTF-8 bytes/i);
  assert.match(result.message, /<!-- plan-phases:begin -->.*<stem>-phaseN\.md/);
  assert.equal(stateFileCount(w), 0);
});

// ---------------------------------------------------------------------------
// Legacy consultation accounting
// ---------------------------------------------------------------------------

test("a legacy consultation reservation is closed and does not consume the review budget", (t) => {
  const w = world(t);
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
      eventId: "synthetic-consult-request",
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

  const consultTaskId = "st_consult_01a22506";
  // The legacy consultation finished before the review reservation that follows
  // it: its record must not look like a reviewer launched after the reservation.
  const createdAt = new Date(Date.parse(reserved.state.reservedAt) + 1).toISOString();
  appendSession(w, [
    {
      type: "message",
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [{
          type: "toolCall",
          id: "call-consult-1",
          name: "task",
          arguments: { subagent_type: "plan-consultant", prompt: `Review the work plan at .omo/plans/${w.planName} for advice.` },
        }],
      },
    },
    {
      type: "message",
      timestamp: new Date().toISOString(),
      message: {
        role: "toolResult",
        toolCallId: "call-consult-1",
        toolName: "task",
        isError: false,
        details: { mode: "spawn", status: "completed", task_id: consultTaskId },
        content: [],
      },
    },
  ]);
  fs.mkdirSync(path.join(w.ws, ".omo", "senpi-task", "tasks"), { recursive: true });
  fs.writeFileSync(path.join(w.ws, ".omo", "senpi-task", "tasks", `${consultTaskId}.json`), `${JSON.stringify({
    task_id: consultTaskId,
    parent_session_id: w.sessionId,
    child_session_id: "child-consult-01a22506",
    agent_type: "plan-consultant",
    execution_mode: "foreground",
    status: "completed",
    created_at: createdAt,
    started_at: createdAt,
    terminal_at: new Date(Date.parse(createdAt) + 1).toISOString(),
    final_response: "advice",
    spawn_spec: { prompt: `Review the work plan at ${absolute}` },
  })}\n`);

  const first = runGate(w);
  assert.equal(first?.kind, "force", JSON.stringify(first)?.slice(0, 300));
  assert.match(first.prompt, /Find execution blockers/u);
  const state = readLatest(w);
  const closedConsult = readHistory(w).find((entry) => entry.status === "consult-closed");
  assert.ok(closedConsult, "consult-closed revision missing");
  assert.equal(closedConsult.consultation, true);
  assert.equal(closedConsult.consultAutoCredits, 1);
  assert.equal(state.roundNo, 1);
  assert.equal(state.autoUsed, 1);

  assertDeny(runGate(w), "PRC_BUDGET_EXHAUSTED");
  assert.equal(readLatest(w).autoUsed, 1);
});

// ---------------------------------------------------------------------------
// Stop / resume / unresolved approval
// ---------------------------------------------------------------------------

test("a stopped review refuses until the host publishes its question", (t) => {
  const w = world(t);
  writeSyntheticLedger(w, {
    status: "stopped",
    stopReason: "REJECT",
    stopRevision: 0,
    roundNo: 0,
    reviewedBodySha256: sha256File(w.planPath),
  });
  const denied = runGate(w);
  assertDeny(denied, "PRC_STOPPED_OWNER_QUESTION_");
  assert.equal(readLatest(w).status, "stopped");
  assert.equal(readLatest(w).revision, 0);
});

test("a published question without an owner answer stays unresolved", (t) => {
  const w = world(t);
  writeSyntheticLedger(w, {
    status: "stopped",
    stopReason: "REJECT",
    stopRevision: 0,
    roundNo: 0,
    reviewedBodySha256: sha256File(w.planPath),
  });
  const first = runGate(w);
  assertDeny(first, "PRC_STOPPED_OWNER_QUESTION_");
  const match = /\[PRC_QUESTION (q_[0-9a-f]+)\] sha256=([0-9a-f]{64})/u.exec(String(first.message));
  assert.ok(match, `question frame missing from: ${String(first.message).slice(0, 300)}`);
  appendSession(w, [{
    type: "message",
    timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [{ type: "text", text: `[PRC_QUESTION ${match[1]}] sha256=${match[2]}` }] },
  }]);
  assertDeny(runGate(w), "PRC_STOPPED_OWNER_ANSWER_");
  assert.equal(readLatest(w).status, "stopped");
});

test("a host-recorded owner answer authorizes exactly one resumed review", (t) => {
  const w = world(t);
  writeSyntheticLedger(w, {
    status: "stopped",
    stopReason: "REJECT",
    stopRevision: 0,
    roundNo: 0,
    reviewedBodySha256: sha256File(w.planPath),
  });
  const first = runGate(w);
  assertDeny(first, "PRC_STOPPED_OWNER_QUESTION_");
  const match = /\[PRC_QUESTION (q_[0-9a-f]+)\] sha256=([0-9a-f]{64})/u.exec(String(first.message));
  assert.ok(match);
  appendSession(w, [
    {
      type: "message",
      timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: `[PRC_QUESTION ${match[1]}] sha256=${match[2]}` }] },
    },
    {
      type: "message",
      timestamp: new Date(Date.now() + 1000).toISOString(),
      message: { role: "user", content: `[PRC_ANSWER ${match[1]} ${match[2]}] yes` },
    },
  ]);
  const resumed = runGate(w);
  assert.equal(resumed?.kind, "force", JSON.stringify(resumed)?.slice(0, 400));
  assert.match(resumed.prompt, /Find execution blockers/u);
  const state = readLatest(w);
  assert.equal(state.status, "reserved");
  assert.equal(state.lastKind, "manual");
  assert.equal(state.manualUsed, 1);
  assert.equal(state.manualForStop, 0);
  assertDeny(runGate(w), "PRC_UNRESOLVED_LAUNCH");

  const questionId = match[1];
  const question = JSON.parse(fs.readFileSync(path.join(w.state, "resume-questions", `${questionId}.json`), "utf8"));
  assert.equal(question.status, "consumed");
  const reused = reserveManual({
    root: w.state,
    questionId,
    eventId: question.answerEventId,
    workspaceId: w.ws,
    workspaceRoot: w.ws,
    planPath: w.planPath,
    planSha256: sha256File(w.planPath),
    roundNo: 1,
    launchKey: "reuse-attempt",
    expectedRevision: state.revision,
  });
  assert.equal(reused.ok, false);
  assert.equal(reused.reason, "ALREADY_CONSUMED");
});

test("a restored ledger and anchor after a newer revision are refused", (t) => {
  const w = world(t);
  assert.equal(runGate(w)?.kind, "force");
  const before = readLatest(w);
  const dir = fs.readdirSync(w.state)
    .map((entry) => path.join(w.state, entry))
    .find((entry) => fs.statSync(entry).isDirectory() && fs.existsSync(path.join(entry, "state-0.json")));
  assert.ok(dir, "ledger directory missing");
  const savedState = fs.readFileSync(path.join(dir, `state-${before.revision}.json`));
  const anchorRoot = path.join(w.ws, ".omo", "plan-review-convergence");
  const savedAnchors = fs.readdirSync(anchorRoot).map((name) => ({
    name,
    bytes: fs.readFileSync(path.join(anchorRoot, name)),
  }));

  const stopped = markStop({
    root: w.state,
    workspaceId: w.ws,
    workspaceRoot: w.ws,
    planPath: w.planPath,
    reason: "MANUAL_STOP",
  });
  assert.equal(stopped.ok, true, stopped.reason);
  assert.ok(stopped.state.revision > before.revision);

  for (const name of fs.readdirSync(dir).filter((entry) => /^state-\d+\.json$/u.test(entry))) {
    const revision = Number(name.match(/\d+/u)[0]);
    if (revision > before.revision) fs.rmSync(path.join(dir, name));
  }
  fs.writeFileSync(path.join(dir, `state-${before.revision}.json`), savedState);
  for (const anchor of savedAnchors) fs.writeFileSync(path.join(anchorRoot, anchor.name), anchor.bytes);

  assertDeny(runGate(w), "PRC_LEDGER_ROLLBACK");
  assert.equal(readLatest(w).revision, before.revision);
  assert.equal(readLatest(w).autoUsed, 1);
});

test("a direct handoff without a gate is unverified", (t) => {
  const w = world(t);
  const result = handoff({}, "omo-executor", { prompt: `execute plan .omo/plans/${w.planName} now` }, null);
  const text = typeof result === "string" ? result : result?.prompt;
  assert.ok(String(text).includes("[PRC_HANDOFF UNVERIFIED reason=NO_STATE"), String(text).slice(0, 300));
});

// ---------------------------------------------------------------------------
// Receipt binding and convergence (these fail on the candidate until
// handoff.mjs imports the completeByKeyLocked symbol it calls at line 954).
// ---------------------------------------------------------------------------

test("the gate binds a completed reviewer receipt and opens R2 for the fix", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  const bound = bindRound(w, {
    taskId: "st_r1_01a22506",
    planText: v1,
    raw: "[REJECT]\n## Blocking Issues\n1. [B1] Missing guard\n2. [B2] Stale anchor\n",
  });
  assert.equal(bound.ok, true, bound.reason);
  assert.equal(bound.receipt.status, "CHANGES_REQUESTED");
  assert.deepEqual(bound.ledger.openKeys(), ["md:id:1", "md:id:2"]);
  assert.equal(bound.ledger.rounds.length, 1);

  fs.writeFileSync(w.planPath, v2);
  const r2 = runGate(w);
  assert.equal(r2?.kind, "force");
  assert.match(r2.prompt, /Verify each fix and its immediate consequences/u);
  assert.ok(r2.prompt.includes("[B1] — "));
  assert.ok(r2.prompt.includes("[B2] — "));
  assert.equal(r2.prompt.includes("body one"), false);
});

test("A+B then B without a Resolved marker is CLOSURE_OMITTED and leaves both open", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  bindRound(w, {
    taskId: "st_cl_r1_01a22506",
    planText: v1,
    raw: "[REJECT]\n## Blocking Issues\n1. [B1] Missing guard\n2. [B2] Stale anchor\n",
  });
  fs.writeFileSync(w.planPath, v2);
  assert.equal(runGate(w)?.kind, "force");

  // The lead's own submission names only B; it must not add or replace a key.
  const beforeR2 = readLatest(w);
  fs.mkdirSync(path.join(w.ws, ".omo", "plan-review-convergence"), { recursive: true });
  fs.writeFileSync(path.join(w.ws, ".omo", "plan-review-convergence", "lead-submission.json"), `${JSON.stringify({
    schema: "plan-review-convergence/lead-submission/v1",
    W: beforeR2.W,
    launchKey: beforeR2.launchKey,
    taskId: "st_cl_r2_01a22506",
    receiptRef: "st_cl_r2_01a22506",
    reviewedSha: sha256Text(v2),
    responseSha256: sha256Text("[REJECT]\n## Blocking Issues\n1. [B2] Stale anchor\n"),
    findings: [{ severity: "blocker", note: "lead-only B", causeKey: "lead-only-key" }],
  })}\n`);
  const bound = bindRound(w, {
    taskId: "st_cl_r2_01a22506",
    planText: v2,
    raw: "[REJECT]\n## Blocking Issues\n1. [B2] Stale anchor\n",
  });
  assert.equal(bound.receipt.findingsVerified, true);
  assert.equal(bound.receipt.findings.some((finding) => finding.causeKey === "lead-only-key"), false);
  assert.deepEqual(bound.ledger.openKeys(), ["md:id:1", "md:id:2"]);

  assertDeny(runGate(w), "PRC_NO_PROGRESS_CLOSURE_OMITTED");
  const after = loadConvergenceLedger({ stateRoot: w.state, W: readLatest(w).W });
  assert.deepEqual(after.openKeys().sort(), ["md:id:1", "md:id:2"]);
  assert.equal(after.rounds.length, 2);
});

test("a changed body with Resolved [B1] verifies closure and opens R3", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  bindRound(w, {
    taskId: "st_cv_r1_01a22506",
    planText: v1,
    raw: "[REJECT]\n## Blocking Issues\n1. [B1] Missing guard\n2. [B2] Stale anchor\n",
  });
  fs.writeFileSync(w.planPath, v2);
  assert.equal(runGate(w)?.kind, "force");
  const bound = bindRound(w, {
    taskId: "st_cv_r2_01a22506",
    planText: v2,
    raw: "[REJECT]\n## Blocking Issues\n1. [B2] Stale anchor\nResolved: [B1]\n",
  });
  assert.deepEqual(bound.ledger.openKeys(), ["md:id:2"]);
  assert.equal(bound.ledger.toJSON().closed.includes("md:id:1"), true);
  const r3 = runGate(w);
  assert.equal(r3?.kind, "force");
  assert.match(r3.prompt, /Verify the earlier fixes first/u);
  assert.ok(r3.prompt.includes("[B1] — "));
});

test("A -> B -> A is OSCILLATION and adds no reservation", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  const v3 = "# plan v3\nbody three\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  bindRound(w, { taskId: "st_osc_r1_01a22506", planText: v1, raw: "[REJECT]\n## Blocking Issues\n1. [B1] A\n" });
  fs.writeFileSync(w.planPath, v2);
  assert.equal(runGate(w)?.kind, "force");
  bindRound(w, { taskId: "st_osc_r2_01a22506", planText: v2, raw: "[REJECT]\n## Blocking Issues\n1. [B2] B\n" });
  fs.writeFileSync(w.planPath, v3);
  assert.equal(runGate(w)?.kind, "force");
  const before = readLatest(w).autoUsed;
  bindRound(w, { taskId: "st_osc_r3_01a22506", planText: v3, raw: "[REJECT]\n## Blocking Issues\n1. [B1] A\n" });
  assertDeny(runGate(w), "PRC_NO_PROGRESS_OSCILLATION");
  assert.equal(readLatest(w).autoUsed, before);
  const ledger = loadConvergenceLedger({ stateRoot: w.state, W: readLatest(w).W });
  assert.equal(ledger.rounds.length, 3);
});

test("three blockers are shown in R2 and a repeated report is SAME_BLOCKER without a duplicate round", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  const raw = "[REJECT]\n## Blocking Issues\n1. [B1] A\n2. [B2] B\n3. [B3] C\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  bindRound(w, { taskId: "st_three_r1_01a22506", planText: v1, raw });
  fs.writeFileSync(w.planPath, v2);
  const r2 = runGate(w);
  assert.equal(r2?.kind, "force");
  const items = r2.prompt.split("\n").filter((line) => /^\[B\d+\] — /u.test(line));
  assert.equal(items.length, 3);
  bindRound(w, { taskId: "st_three_r2_01a22506", planText: v2, raw });
  assertDeny(runGate(w), "PRC_NO_PROGRESS_SAME_BLOCKER");
  assertDeny(runGate(w), "PRC_NO_PROGRESS_SAME_BLOCKER");
  const ledger = loadConvergenceLedger({ stateRoot: w.state, W: readLatest(w).W });
  assert.equal(ledger.rounds.length, 2);
});

test("an [OKAY] round with an open blocker is not approved by the gate or the handoff", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  bindRound(w, { taskId: "st_ok_r1_01a22506", planText: v1, raw: "[REJECT]\n## Blocking Issues\n1. [B1] A\n" });
  fs.writeFileSync(w.planPath, v2);
  assert.equal(runGate(w)?.kind, "force");
  const bound = bindRound(w, {
    taskId: "st_ok_r2_01a22506",
    planText: v2,
    raw: "[OKAY]\n## Non-blocking Notes\n- naming nit\n",
  });
  assert.equal(bound.receipt.status, "APPROVED");
  assert.deepEqual(bound.ledger.openKeys(), ["md:id:1"]);
  assertDeny(runGate(w), "PRC_NO_APPROVAL_OPEN_BLOCKERS");
  const handed = handoff({}, "omo-executor", { prompt: `execute plan .omo/plans/${w.planName} now` }, null);
  const text = typeof handed === "string" ? handed : handed?.prompt;
  assert.ok(String(text).includes("[PRC_HANDOFF UNVERIFIED reason=OPEN_BLOCKERS"), String(text).slice(0, 300));
});

test("Resolved [B1] closes the last blocker and both gate and handoff authorize", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const v1 = "# plan v1\nbody one\n";
  const v2 = "# plan v2\nbody two\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  bindRound(w, { taskId: "st_ap_r1_01a22506", planText: v1, raw: "[REJECT]\n## Blocking Issues\n1. [B1] A\n" });
  fs.writeFileSync(w.planPath, v2);
  assert.equal(runGate(w)?.kind, "force");
  const bound = bindRound(w, {
    taskId: "st_ap_r2_01a22506",
    planText: v2,
    raw: "[OKAY]\n## Non-blocking Notes\n- naming nit\nResolved: [B1]\n",
  });
  assert.equal(bound.receipt.status, "APPROVED");
  assert.deepEqual(bound.ledger.openKeys(), []);
  assertDeny(runGate(w), "PRC_ALREADY_APPROVED");
  const handed = handoff({}, "omo-executor", { prompt: `execute plan .omo/plans/${w.planName} now` }, null);
  const text = typeof handed === "string" ? handed : handed?.prompt;
  assert.ok(String(text).includes("[PRC_HANDOFF APPROVED"), String(text).slice(0, 300));
});

test("one receipt per launch and no duplicate ledger row on replay", (t) => {
  const w = world(t, { users: [ownerRequestText(PROMPT_PLAN, 5)] });
  const v1 = "# plan v1\nbody one\n";
  fs.writeFileSync(w.planPath, v1);
  assert.equal(runGate(w)?.kind, "force");
  const first = bindRound(w, { taskId: "st_once_r1_01a22506", planText: v1, raw: "[REJECT]\n## Blocking Issues\n1. [B1] A\n" });
  assert.equal(first.ok, true);
  assert.equal(first.ledger.rounds.length, 1);
  const state = readLatest(w);
  const receiptFiles = fs.readdirSync(path.join(w.state, "receipts"));
  assert.equal(receiptFiles.length, 1);

  const replay = resolveRoundOrFail(w, readState(w.state, state.W));
  assert.equal(replay.ok, true, replay.reason);
  assert.equal(replay.ledger.rounds.length, 1);
  assert.equal(fs.readdirSync(path.join(w.state, "receipts")).length, 1);

  const sameChild = completeByKey({
    root: w.state,
    key: state.W,
    launchKey: state.launchKey,
    childReceiptId: "st_once_r1_01a22506",
  });
  assert.equal(sameChild.ok, true);
  assert.equal(sameChild.duplicate, true);
  const otherChild = completeByKey({
    root: w.state,
    key: state.W,
    launchKey: state.launchKey,
    childReceiptId: "st_once_other_01a22506",
  });
  assert.equal(otherChild.ok, false);
  assert.equal(otherChild.reason, "CHILD_RECEIPT_CONFLICT");
});

// ---------------------------------------------------------------------------
// Isolation: every path used is a temp path, and the live state inventory is unchanged.
// ---------------------------------------------------------------------------

test("all workspaces are temp-scoped and live PRC state is untouched", (t) => {
  assert.equal(TEMP_ROOTS.size, 0, "a test workspace was not cleaned up");
  for (const root of ALL_ROOTS) {
    assert.ok(root.startsWith(os.tmpdir()), `temp root escaped os.tmpdir: ${root}`);
    const normalizedRoot = root.replaceAll("\\", "/").toLowerCase();
    const normalizedLive = LIVE_STATE.replaceAll("\\", "/").toLowerCase();
    assert.equal(normalizedRoot.startsWith(normalizedLive), false);
  }
  for (const key of ENV_KEYS) {
    const expected = BASELINE_ENV[key];
    assert.equal(process.env[key], expected, `test leaked env ${key}`);
  }
  const after = liveInventory();
  assert.deepEqual(after.names, LIVE_BEFORE.names, "live PRC state gained or lost an entry during the run");
  t.diagnostic(`live PRC state mtime before=${LIVE_BEFORE.mtimeMs} after=${after.mtimeMs} entries=${after.names.length}`);
});
