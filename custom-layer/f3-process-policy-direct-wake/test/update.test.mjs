import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { installFixture } from "../installer.mjs";
import { retirementVerdict } from "../retirement.mjs";
import { candidateDecision, REQUIRED_CHECKS, qualifyCandidate } from "../candidate-gate.mjs";
import { BASELINE_SHA256, FILE, sha256, transformText } from "../patch.mjs";
import { makeFixture, ORIGINAL, qualification } from "./support.mjs";
import { managementDelta } from "../management-delta.mjs";

test("fixture-only installer is idempotent and removes only its exact delta and sidecars", async (t) => {
  const root = await makeFixture(t);
  const first = await installFixture(root);
  assert.equal(first.changed, true);
  assert.equal((await installFixture(root)).changed, false);
  const candidate = await readFile(join(root, FILE), "utf8");
  assert.equal(transformText(candidate, "remove"), ORIGINAL);
  await installFixture(root, "remove");
  assert.equal(sha256(await readFile(join(root, FILE))), BASELINE_SHA256);
  assert.equal((await readdir(join(root, "plugin/extensions"))).includes("omo-task-policy.js"), false);
  assert.equal((await installFixture(root, "remove")).changed, false);
});

for (const item of [
  { name: "source drift", file: FILE, content: ORIGINAL + "\n" },
  { name: "half patch", file: FILE, content: ORIGINAL.replace("prompt:t.prompt,", "prompt:t.prompt,agentType:t.agentType,") },
  { name: "foreign backup", file: `${FILE}.f3-policy.bak`, content: "foreign owner" },
  { name: "foreign runtime", file: "plugin/extensions/omo-task-runtime.mjs", content: "foreign owner" },
]) {
  test(`installer refuses ${item.name} without changing the foreign bytes`, async (t) => {
    const root = await makeFixture(t);
    await writeFile(join(root, item.file), item.content);
    await assert.rejects(() => installFixture(root));
    assert.equal(await readFile(join(root, item.file), "utf8"), item.content);
  });
}

test("installer refuses the real installation root before any write", async () => {
  await assert.rejects(() => installFixture(qualification.paths.P));
});

test("removal preserves a concurrent runtime modification", async (t) => {
  const root = await makeFixture(t);
  await installFixture(root);
  const runtime = join(root, "plugin/extensions/capsule.mjs");
  await writeFile(runtime, "foreign edit");
  await assert.rejects(() => installFixture(root, "remove"), { kind: "runtime-drift" });
  assert.equal(await readFile(runtime, "utf8"), "foreign edit");
});

test("retirement distinguishes exact reapply, verified keep, drift, partial and independently reviewed official fix", () => {
  const baseline = { source: ORIGINAL, version: "5.1.60",
    behavior: { sourceSha256: sha256(ORIGINAL), verdict: "defect-present" } };
  assert.equal(retirementVerdict(baseline).disposition, "reapply");
  const candidate = transformText(ORIGINAL);
  assert.equal(retirementVerdict({ source: candidate, version: "5.1.60", fullMatrixPassed: true,
    behavior: { sourceSha256: sha256(candidate), verdict: "defect-absent" } }).disposition, "keep");
  const drift = ORIGINAL + "\n";
  assert.equal(retirementVerdict({ ...baseline, source: drift,
    behavior: { sourceSha256: sha256(drift), verdict: "defect-present" } }).disposition, "rederive");
  assert.equal(retirementVerdict({ ...baseline, source: drift }).disposition, "needs-review");
  const official = "fixture official implementation without our managed delta";
  const evidence = { source: official, version: "future-fixture", behavior: { sourceSha256: sha256(official), verdict: "defect-absent" },
    officialSourceWithoutOurDelta: true, fullMatrixPassed: true, negativeRegressionsPassed: true,
    independentReview: { verdict: "APPROVE", sourceSha256: sha256(official), rawPath: "fixture-review-only" } };
  assert.equal(retirementVerdict(evidence).disposition, "retire");
  assert.equal(retirementVerdict({ ...evidence, independentReview: undefined }).disposition, "needs-review");
  assert.equal(retirementVerdict({ ...evidence, fullMatrixPassed: false }).disposition, "needs-review");
});

function gateFixture() {
  const data = { schema: "omo-check-patches/1", options: { strict: true, only: null },
    rows: [{ name: "neighbor", state: "local-commit", sourceCheck: "ok", installed: [], repo: { dirty: true },
      unverified: ["original incomplete reason"], manual: [], extras: [] }],
    ledger: { missingFromChecker: [], missingFromLedger: [] }, discovery: { entries: [], errors: [] },
    verdict: { verdict: "incomplete", exitCode: 3, failures: [], unverified: ["neighbor: original incomplete reason"], warnings: [] },
    summary: { count: 1 } };
  const after = structuredClone(data);
  after.rows.push({ name: "f3-process-policy-direct-wake", state: "local-commit", sourceCheck: "ok" });
  after.summary.count = 2;
  return { checks: REQUIRED_CHECKS.map((name) => ({ name, passed: true, skipped: 0, currentHashesMatched: true, rawVerified: true })),
    integration: { status: "APPLIED_TO_AUTHORIZED_MANAGEMENT_FILES", expectedAfter: structuredClone(after) },
    globalBefore: { data, exitCode: 3, rawVerified: true }, globalAfter: { data: after, exitCode: 3, rawVerified: true },
    neighborHashesBefore: { neighbor: "pinned" }, neighborHashesAfter: { neighbor: "pinned" } };
}

test("strict candidate PASS never relabels unchanged global incomplete exit3", () => {
  const result = candidateDecision(gateFixture());
  assert.equal(result.decision, "PASS");
  assert.equal(result.globalVerdict, "incomplete");
  assert.equal(result.globalExitCode, 3);
  assert.equal(result.installationAuthorized, false);
});

for (const item of [
  { name: "candidate assertion failure", change: (x) => { x.checks[0].passed = false; } },
  { name: "missing candidate test", change: (x) => { x.checks.pop(); } },
  { name: "stale candidate hashes", change: (x) => { x.checks[0].currentHashesMatched = false; } },
  { name: "skipped case", change: (x) => { x.checks[0].skipped = 1; } },
  { name: "changed neighbor reason", change: (x) => { x.globalAfter.data.rows[0].unverified = ["better"]; } },
  { name: "changed neighbor digest", change: (x) => { x.neighborHashesAfter.neighbor = "changed"; } },
  { name: "new failure", change: (x) => { x.globalAfter.data.verdict.failures.push("new failure"); } },
  { name: "new neighbor", change: (x) => { x.globalAfter.data.rows.push({ name: "new" }); } },
  { name: "partial only run", change: (x) => { x.globalAfter.data.options.only = "candidate"; } },
  { name: "global3 relabeled zero", change: (x) => { x.globalAfter.exitCode = 0; } },
  { name: "unknown result", change: (x) => { delete x.globalAfter.data.verdict; } },
  { name: "unapproved summary delta", change: (x) => { x.globalAfter.data.summary.count = 3; } },
  { name: "unverified management writer", change: (x) => { x.integration.status = "HOLD"; } },
]) {
  test(`candidate gate blocks ${item.name}`, () => {
    const input = gateFixture();
    item.change(input);
    assert.equal(candidateDecision(input).decision, "BLOCK");
  });
}

test("evidence loader blocks missing capture instead of treating absence as success", async () => {
  const result = await qualifyCandidate({ checks: [{ name: "baseline", status: { path: "missing-qualified-capture.json", sha256: "bad" } }] });
  assert.equal(result.decision, "BLOCK");
});

test("applied management delta preserves every existing dirty byte through its exact inverse", async () => {
  for (const file of qualification.management.files) {
    const applied = await readFile(file.path, "utf8");
    const original = managementDelta(file.name, applied, "remove");
    assert.equal(sha256(original), file.sha256);
    assert.equal(Buffer.byteLength(original), file.bytes);
    assert.equal(managementDelta(file.name, original), applied);
    assert.throws(() => managementDelta(file.name, original + "\n"), { kind: "management-drift" });
    assert.throws(() => managementDelta(file.name, applied), { kind: "management-drift" });
    assert.throws(() => managementDelta(file.name, "foreign\n" + applied, "remove"), { kind: "management-inverse" });
    assert.equal(await readFile(file.path, "utf8"), applied);
  }
});
