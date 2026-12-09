import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { judgeRun, judgeCancellation } from "../oracle.mjs";
import { writeChallenge, settleProcess, inspectResidue } from "../controller.mjs";
import { verifyEvidence } from "../verify-evidence.mjs";
import { hash } from "../capsule.mjs";
import { oracleFixture } from "./oracle-fixture.mjs";
import { makeFixture } from "./support.mjs";

test("normal native CREATE auto-end before resume passes without a kill", () => {
  const result = judgeRun(oracleFixture());
  assert.equal(result.verdict, "PASS");
  assert.equal(result.endedWatchKillRequired, false);
  assert.equal(result.source, "fixture-only");
});

test("auto-end may occur after resume but before the direct read", () => {
  const input = oracleFixture();
  const ended = input.events.find((e) => e.kind === "watcher_ended");
  const resumed = input.events.find((e) => e.kind === "agent_start");
  ended.ns = "5500000000"; ended.seq = 4;
  resumed.seq = 3;
  input.events = input.events.filter((e) => e !== ended);
  input.events.splice(input.events.indexOf(resumed) + 1, 0, ended);
  input.events.find((e) => e.kind === "settlement").raw.content.endedSeq = 4;
  assert.equal(judgeRun(input).verdict, "PASS");
});

for (const [kind, seconds] of [["injection", 10], ["agent_start", 30], ["read_result", 45]]) {
  for (const over of [0n, 1n]) {
    test(`${kind} accepts its exact ${seconds}s deadline and rejects +1ns (${over})`, () => {
      const input = oracleFixture();
      const positions = { injection: 12, watcher_ended: 13, agent_start: 32, read_result: 47,
        state_inspection: 48, settlement: 49, cleanup: 50 };
      for (const event of input.events) if (positions[event.kind]) event.ns = String(BigInt(positions[event.kind]) * 1000000000n);
      input.events.find((e) => e.kind === kind).ns = String((2n + BigInt(seconds)) * 1000000000n + over);
      assert.equal(judgeRun(input).verdict, over === 0n ? "PASS" : "FAIL");
    });
  }
}

for (const scenario of [
  { name: "missing injection", change: (x) => { x.events = x.events.filter((e) => e.kind !== "injection"); } },
  { name: "missing read result", change: (x) => { x.events = x.events.filter((e) => e.kind !== "read_result"); } },
  { name: "parent relay", change: (x) => { x.parentRelayCount = 1; } },
  { name: "writer error", change: (x) => { x.events[2].kind = "writer_error"; } },
  { name: "wrong child", change: (x) => { x.events[6].sessionId = "foreign"; } },
  { name: "missing confirmation", change: (x) => { x.events = x.events.filter((e) => e.kind !== "state_inspection"); } },
  { name: "missing settlement record", change: (x) => { x.events = x.events.filter((e) => e.kind !== "settlement"); } },
  { name: "live registration disguised as ended", change: (x) => { x.events[7].raw.state.liveRegistration = true; } },
  { name: "foreign lease", change: (x) => { x.events[7].raw.state.lease.pid = 999; } },
  { name: "state residue", change: (x) => { x.events[7].raw.state.ownStateFile = true; } },
  { name: "missing existing manifest read", change: (x) => { x.events[7].raw.state.manifestExists = true; } },
  { name: "parent emergency cleanup", change: (x) => { x.events[9].raw.parentEmergencyRecovery = true; } },
  { name: "PID reused", change: (x) => { x.observedProcess.birthTimeOriginMs += 1; } },
  { name: "self-report source", change: (x) => { x.events[6].source = "self-report"; } },
  { name: "foreign clock", change: (x) => { x.events[3].clockId = "child-wall-clock"; } },
  { name: "forged read content", change: (x) => { x.events[6].raw.content = "parent supplied"; } },
]) {
  test(`oracle rejects ${scenario.name}`, () => {
    const input = oracleFixture();
    scenario.change(input);
    assert.equal(judgeRun(input).verdict, "FAIL");
  });
}

test("live own-watch failure cancellation is distinct from ended-watch success", () => {
  const fixture = oracleFixture();
  const input = { ownership: fixture.ownership, observedProcess: fixture.observedProcess,
    phase: "LIVE", request: { bash_id: "mon_own" }, monitorId: "mon_own", runtimeId: "runtime-own",
    nativeResult: { isError: false }, nativeEndedId: "runtime-own", ownedResidueCount: 0 };
  assert.equal(judgeCancellation(input).verdict, "PASS");
  assert.equal(judgeCancellation(input).directWakePassed, false);
  for (const change of [{ phase: "ENDED" }, { request: { all: true } }, { request: { bash_id: "foreign" } }]) {
    assert.equal(judgeCancellation({ ...input, ...change }).verdict, "FAIL");
  }
});

test("writer creates its unpredictable payload only after readiness and refuses existing input", async (t) => {
  const root = await makeFixture(t);
  await mkdir(join(root, "input"));
  const state = { runRoot: root, challengePath: join(root, "input/CREATE.json"),
    binding: { status: "bound-identity-only" }, initialCompleted: true, registrationReceipt: {}, policyReceipt: {} };
  const result = await writeChallenge(state);
  assert.equal(await readFile(state.challengePath, "utf8"), result.content);
  assert.equal(result.relayCount, 0);
  await assert.rejects(() => writeChallenge(state), (error) => error.code === "EEXIST");
});

test("controller settles only its actual child handle and preserves birth identity", async (t) => {
  const root = await makeFixture(t);
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    'import{performance}from"node:perf_hooks";console.log(JSON.stringify({pid:process.pid,birthTimeOriginMs:performance.timeOrigin,ownerNonce:process.env.G1_OWNERSHIP_NONCE}));process.stdin.resume();'],
  { cwd: root, env: process.env, stdio: ["pipe", "pipe", "pipe"], shell: false });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const owned = await new Promise((accept, reject) => {
    child.once("error", reject);
    child.stdout.once("data", (data) => accept(JSON.parse(String(data))));
  });
  const result = await settleProcess(child, { owned, observed: { ...owned } });
  assert.equal(result.pidGone, true);
  assert.equal(result.selfSettlement, false);
});

test("parent residue inspection reports actual owned files without claiming observer confirmation", async (t) => {
  const root = await makeFixture(t);
  const terminalBase = join(root, "terminal");
  const binding = { sessionId: "fixture-session", monitorId: "mon_fixture", paths: { terminalBase } };
  assert.equal((await inspectResidue(binding)).ownedResidueCount, 0);
  await mkdir(join(terminalBase, "state/mon_fixture"), { recursive: true });
  await writeFile(join(terminalBase, "fixture-session.lease"), "{}");
  const result = await inspectResidue(binding);
  assert.equal(result.ownedResidueCount, 2);
  assert.equal(result.parentInspectionOnly, true);
});

test("evidence verifier rejects fixture proof promoted to real observation and changed artifacts", async (t) => {
  const root = await makeFixture(t);
  const path = join(root, "evidence.json");
  await writeFile(path, "{}");
  const manifest = { artifacts: [{ path, sha256: hash("{}") }], originalPlan: "2/8", originalOverallGoal: "UNMET",
    check: "real-surface", fixtureOnly: true, G4Approved: false };
  await assert.rejects(() => verifyEvidence(manifest), { kind: "not-live" });
  await writeFile(path, "changed");
  await assert.rejects(() => verifyEvidence(manifest), { kind: "digest" });
});
