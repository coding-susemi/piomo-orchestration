#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hash } from "./capsule.mjs";

const CANDIDATE = "f3-process-policy-direct-wake";
export const REQUIRED_CHECKS = Object.freeze([
  "baseline", "qualification", "process-policy", "policy-receipt", "subprocess-policy",
  "subprocess-negative", "identity-output", "oracle-cleanup", "update", "syntax",
]);
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function candidateDecision(input) {
  const reasons = [];
  const checks = input.checks ?? [];
  for (const name of REQUIRED_CHECKS) {
    const rows = checks.filter((check) => check.name === name);
    if (rows.length !== 1 || rows[0].passed !== true || rows[0].skipped !== 0 ||
        rows[0].currentHashesMatched !== true || rows[0].rawVerified !== true) reasons.push(`candidate:${name}`);
  }
  if (input.integration?.status !== "APPLIED_TO_AUTHORIZED_MANAGEMENT_FILES") reasons.push("management-integration-not-authorized-or-not-applied");
  const before = input.globalBefore;
  const after = input.globalAfter;
  for (const [name, capture] of [["before", before], ["after", after]]) {
    const data = capture?.data;
    if (capture?.rawVerified !== true || capture.exitCode !== 3 || data?.schema !== "omo-check-patches/1" ||
        data.options?.strict !== true || data.options?.only !== null ||
        data.verdict?.exitCode !== 3 || data.verdict?.verdict !== "incomplete" ||
        !Array.isArray(data.verdict.failures) || data.verdict.failures.length !== 0 ||
        !Array.isArray(data.rows) || !data.ledger || !data.discovery) reasons.push(`global-${name}-not-full-unchanged-incomplete`);
  }
  if (before?.data && after?.data) {
    const originalNeighbors = before.data.rows?.filter((row) => row.name !== CANDIDATE);
    const afterNeighbors = after.data.rows?.filter((row) => row.name !== CANDIDATE);
    if (!equal(originalNeighbors, afterNeighbors)) reasons.push("neighbor-row-changed");
    const expected = input.integration?.expectedAfter;
    if (!expected) reasons.push("missing-predeclared-integration-delta");
    else {
      const actual = structuredClone(after.data);
      delete actual.checkedAt;
      if (!equal(actual, expected)) reasons.push("unexpected-global-delta");
    }
    if (!equal(input.neighborHashesBefore, input.neighborHashesAfter) ||
        !input.neighborHashesBefore || Object.keys(input.neighborHashesBefore).length === 0) reasons.push("neighbor-hashes-changed-or-unknown");
  }
  return {
    decision: reasons.length ? "BLOCK" : "PASS", candidateChecks: checks,
    globalVerdict: after?.data?.verdict?.verdict ?? "UNKNOWN",
    globalExitCode: after?.exitCode ?? null, unchangedNeighborEvidence: !reasons.some((reason) => reason.startsWith("neighbor")),
    reasons, globalPassClaimed: false, installationAuthorized: false,
  };
}

async function verifiedJson(reference) {
  const raw = await readFile(reference.path);
  if (raw.length === 0 || hash(raw) !== reference.sha256) throw new Error(`Evidence digest mismatch: ${reference.path}`);
  return JSON.parse(raw.toString("utf8"));
}

export async function qualifyCandidate(manifest) {
  try {
    const checks = [];
    for (const check of manifest.checks ?? []) {
      const status = await verifiedJson(check.status);
      const stdout = await readFile(status.stdout.path);
      const stderr = await readFile(status.stderr.path);
      const rawVerified = hash(stdout) === status.stdout.sha256 && hash(stderr) === status.stderr.sha256;
      let currentHashesMatched = true;
      for (const file of status.sourceFiles ?? []) {
        if (hash(await readFile(file.path)) !== file.sha256) currentHashesMatched = false;
      }
      if (!status.sourceFiles?.length) currentHashesMatched = false;
      const tap = stdout.toString("utf8");
      let observation = false;
      if (check.kind === "tap") {
        observation = /# fail 0(?:\r?\n|$)/.test(tap) &&
          status.command.some((part) => part.replaceAll("\\", "/").endsWith(`/test/${check.name}.test.mjs`));
      }
      else if (check.kind === "baseline") {
        const result = JSON.parse(tap);
        observation = result.verdict === "defect-present" && result.fourFieldsMissing === true &&
          result.actualAdapterExecuted === true && result.actualArgvBuilderExecuted === true &&
          result.importOrParseErrorUsedAsDefect === false;
      } else if (check.kind === "syntax") {
        const rows = tap.trim().split(/\r?\n/).map((line) => JSON.parse(line));
        observation = rows.length > 0 && rows.every((row) => row.exitCode === 0 && row.signal === null) &&
          status.sourceFiles.every((file) => rows.some((row) =>
            resolve(status.cwd, row.path) === resolve(file.path)));
      }
      const passed = status.exitCode === 0 && !status.timedOut && status.ownedProcessesSettled === true && observation;
      const skipped = check.kind === "tap" ? Number(/# skipped (\d+)/.exec(tap)?.[1] ?? NaN) : 0;
      checks.push({ name: check.name, passed, skipped, currentHashesMatched, rawVerified });
    }
    const globals = {};
    for (const [key, reference] of [["globalBefore", manifest.globalBefore], ["globalAfter", manifest.globalAfter]]) {
      if (!reference) continue;
      const status = await verifiedJson(reference.status);
      const raw = await readFile(status.stdout.path);
      if (hash(raw) !== status.stdout.sha256) throw new Error(`Global stdout digest mismatch: ${key}`);
      globals[key] = { data: JSON.parse(raw.toString("utf8")), exitCode: status.exitCode, rawVerified: true };
    }
    return candidateDecision({ ...manifest, checks, ...globals });
  } catch (error) {
    return { decision: "BLOCK", reasons: [error instanceof Error ? error.message : "Unknown evidence failure"],
      globalVerdict: "UNKNOWN", globalExitCode: null, installationAuthorized: false };
  }
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "--help") {
    console.log("Usage: candidate-gate.mjs --qualification <json> [--out <new-json>]; no global checker scope option is used");
    return;
  }
  if ((argv.length !== 2 && argv.length !== 4) || argv[0] !== "--qualification" ||
      (argv.length === 4 && argv[2] !== "--out")) throw new Error("Use --qualification <json> [--out <new-json>]");
  const result = await qualifyCandidate(JSON.parse(await readFile(resolve(argv[1]), "utf8")));
  if (argv[3]) await writeFile(resolve(argv[3]), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify(result));
  process.exitCode = result.decision === "PASS" ? 0 : 2;
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error); process.exitCode = 2; });
}
