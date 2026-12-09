#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { hash, PolicyError } from "./capsule.mjs";
import { judgeRun } from "./oracle.mjs";
import { qualifyCandidate } from "./candidate-gate.mjs";

export async function verifyEvidence(manifest) {
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
    throw new PolicyError("evidence", "Nonempty artifact references are required");
  }
  for (const artifact of manifest.artifacts) {
    const bytes = await readFile(artifact.path);
    if (bytes.length === 0 || hash(bytes) !== artifact.sha256) {
      throw new PolicyError("digest", `Missing, empty or changed artifact: ${artifact.path}`);
    }
  }
  if (manifest.check === "real-surface") {
    if (manifest.fixtureOnly || !manifest.G4Approved) {
      throw new PolicyError("not-live", "Fixture-only policy proof cannot become actual observer success");
    }
    const verdict = judgeRun(manifest.run);
    if (verdict.verdict !== "PASS") throw new PolicyError("oracle", verdict.reason);
  } else {
    switch (manifest.check) {
      case "code": {
        const candidate = await qualifyCandidate(manifest.qualification ?? manifest);
        if (candidate.decision !== "PASS") throw new PolicyError("candidate-block", candidate.reasons.join("; "));
        break;
      }
      case "scope":
        if (manifest.scope !== "G1" || manifest.sdkCalls !== 0 || manifest.realObserverTrials !== 0 ||
            !["G2", "G3", "G4", "G5"].every((gate) => manifest.gates?.[gate] === "CLOSED")) {
          throw new PolicyError("scope", "G1 scope or separate closed gates are not evidenced");
        }
        break;
      case "ideal-state":
        if (!manifest.G4Approved || manifest.fixtureOnly ||
            !Array.isArray(manifest.idealState) || manifest.idealState.length !== 7 ||
            manifest.idealState.some((row, index) => row.id !== `IS-${index + 1}` || row.proved !== true)) {
          throw new PolicyError("ideal-state", "Candidate-only proof cannot close all seven live ideal states");
        }
        if (judgeRun(manifest.run).verdict !== "PASS") throw new PolicyError("oracle", "Live ideal-state proof failed");
        break;
      default:
        throw new PolicyError("argument", "Unknown evidence check");
    }
  }
  if (manifest.originalPlan !== "2/8" || manifest.originalOverallGoal !== "UNMET") {
    throw new PolicyError("original-state", "Candidate evidence cannot rewrite the original objective");
  }
  return { verdict: "PASS", check: manifest.check, artifactCount: manifest.artifacts.length,
    independentCodeReview: false, observationPassed: false };
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "--help") {
    console.log("Usage: verify-evidence.mjs --manifest <json> OR --qualification <json> --run-root <root> --check code|scope|real-surface|ideal-state; never grants G2-G5.");
    return;
  }
  let manifest;
  if (argv.length === 2 && argv[0] === "--manifest") {
    manifest = JSON.parse(await readFile(resolve(argv[1]), "utf8"));
  } else {
    const options = {};
    for (let index = 0; index < argv.length; index += 2) {
      if (!["--qualification", "--run-root", "--check"].includes(argv[index]) || !argv[index + 1]) {
        throw new PolicyError("argument", "Unknown or missing evidence CLI argument");
      }
      options[argv[index]] = argv[index + 1];
    }
    if (!options["--qualification"] || !options["--check"]) throw new PolicyError("argument", "Qualification and check required");
    const qualification = JSON.parse(await readFile(resolve(options["--qualification"]), "utf8"));
    manifest = options["--check"] === "code" ? { ...qualification, qualification } :
      JSON.parse(await readFile(join(resolve(options["--run-root"]), "control/evidence.json"), "utf8"));
    manifest.check = options["--check"];
  }
  const result = await verifyEvidence(manifest);
  console.log(JSON.stringify(result));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error); process.exitCode = 2; });
}
