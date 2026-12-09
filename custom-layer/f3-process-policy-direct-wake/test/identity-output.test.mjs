import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, symlink, rm, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { prepare, bindIdentity, sameProcess, main } from "../observer-harness.mjs";
import { ownedPath, OLD_SESSION, OLD_TASK } from "../capsule.mjs";
import { makeFixture, qualification, Q } from "./support.mjs";

async function fixture(t) {
  const root = await makeFixture(t);
  const outRoot = join(root, "runs");
  await mkdir(outRoot);
  const manifest = await prepare({
    outRoot, parentSessionId: "parent-control", rootSessionId: "root-control",
    expectedResolvedModel: "local/g1-fake", candidateExtension: join(root, "plugin/extensions/omo-task.js"),
  });
  const taskId = "st_fixture_native_record";
  const stateDir = join(manifest.runRoot, "task-state/children", taskId);
  const sessionDir = join(stateDir, "sessions", taskId);
  await mkdir(sessionDir, { recursive: true });
  const { SessionManager } = await import(pathToFileURL(join(qualification.paths.S, "dist/core/session-manager.js")).href);
  const manager = SessionManager.create(manifest.paths.workspace, sessionDir);
  const sessionId = manager.getSessionId();
  const terminalBase = join(sessionDir, "extensions/terminal");
  const ownership = { pid: process.pid, birthTimeOriginMs: performance.timeOrigin, ownerNonce: manifest.trialId };
  const evidence = {
    record: { task_id: taskId, child_session_id: sessionId, trial_id: manifest.trialId,
      agent_type: "omo-native-qa-executor", execution_mode: "process" },
    header: manager.getHeader(),
    receipt: { taskId, sessionId, trialId: manifest.trialId, pid: process.pid,
      role: "omo-native-qa-executor", model: "local/g1-fake" },
    ownership, observedProcess: { ...ownership },
    paths: {
      taskRecord: join(manifest.runRoot, "task-state/tasks", `${taskId}.json`),
      eventLog: join(manifest.runRoot, "task-state/logs", `${taskId}.jsonl`),
      stateDir, sessionDir, sessionFile: manager.getSessionFile(),
      terminalBase, manifest: join(terminalBase, `${encodeURIComponent(sessionId)}.json`),
      lease: join(terminalBase, `${encodeURIComponent(sessionId)}.lease`),
    },
  };
  return { root, manifest, evidence };
}

test("prepare remains unallocated and binds a real SessionManager header without claiming observation", async (t) => {
  const { manifest, evidence } = await fixture(t);
  assert.equal(manifest.actualTaskId, null);
  assert.equal(manifest.actualSessionId, null);
  assert.equal(manifest.observationPassed, false);
  const result = await bindIdentity(manifest, evidence);
  assert.equal(result.sessionId, evidence.header.id);
  assert.equal(result.observedWake, false);
});

for (const scenario of [
  { name: "old task", change: (data) => { data.record.task_id = OLD_TASK; } },
  { name: "old session", change: (data) => { data.header.id = OLD_SESSION; } },
  { name: "parent session reuse", change: (data) => { data.header.id = "parent-control"; } },
  { name: "foreign trial", change: (data) => { data.receipt.trialId = "another-trial"; } },
  { name: "header mismatch", change: (data) => { data.record.child_session_id = "other-header"; } },
  { name: "shared C output", change: (data) => { data.paths.eventLog = "C:/shared/foreign.jsonl"; } },
  { name: "PID reuse", change: (data) => { data.observedProcess.birthTimeOriginMs += 1; } },
]) {
  test(`binding refuses ${scenario.name} before any native launch`, async (t) => {
    const { manifest, evidence } = await fixture(t);
    scenario.change(evidence);
    await assert.rejects(() => bindIdentity(manifest, evidence));
  });
}

test("owned path rejects a real directory junction", async (t) => {
  // The D: fixture volume rejected junction creation. Use only this task's C: Q directory.
  const root = await mkdtemp(join(Q, "test", "junction-fixture-"));
  t.after(() => rm(root, { recursive: true }));
  const target = join(root, "target");
  const redirect = join(root, "redirect");
  await mkdir(target);
  await symlink(target, redirect, "junction");
  await assert.rejects(() => ownedPath(root, join(redirect, "result.json")), { kind: "junction" });
  await rm(redirect);
});

test("ownership requires birth and nonce, not just a reused PID", () => {
  assert.throws(() => sameProcess({ pid: 10, birthTimeOriginMs: 1, ownerNonce: "a" },
    { pid: 10, birthTimeOriginMs: 2, ownerNonce: "a" }), { kind: "pid-reuse" });
});

test("G1 CLI refuses run before touching an approval or creating any observer", async () => {
  await assert.rejects(() => main(["run", "--approval", "never-read.json"]), { kind: "G4-CLOSED" });
});
