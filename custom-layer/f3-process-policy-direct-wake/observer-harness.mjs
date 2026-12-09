#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PolicyError, ownedPath } from "./capsule.mjs";
import { REQUIRED_TOOLS } from "./policy.mjs";
export { bindIdentity, sameProcess } from "./identity.mjs";

export async function prepare(options) {
  if (!options.outRoot || !options.parentSessionId || !options.rootSessionId ||
      !options.expectedResolvedModel || !options.candidateExtension) {
    throw new PolicyError("prepare-input", "Output root, parent/root, resolved model and exact candidate extension are required");
  }
  const outRoot = resolve(options.outRoot);
  const trialId = randomUUID();
  const runRoot = join(outRoot, trialId);
  await ownedPath(outRoot, runRoot);
  await mkdir(runRoot, { recursive: false });
  const paths = Object.fromEntries(["workspace", "parent-sessions", "task-state", "input", "observer", "control", "tmp"]
    .map((name) => [name, join(runRoot, name)]));
  for (const path of Object.values(paths)) await mkdir(path);
  await mkdir(join(paths.workspace, ".omo"));
  const config = {
    "[native]": {
      task: { state_dir: paths["task-state"] },
      agents: {
        "omo-native-qa-executor": {
          model: options.modelAlias ?? "sol-61-fast", execution_mode: "process",
          tools: Object.fromEntries(REQUIRED_TOOLS.map((name) => [name, true])),
          disallowed_tools: options.deny ?? [],
        },
      },
    },
  };
  const manifest = {
    schema: "f3-observer-preparation/1", status: "prepared-only", trialId, runRoot, paths,
    parentSessionId: options.parentSessionId, rootSessionId: options.rootSessionId,
    expectedResolvedModel: options.expectedResolvedModel, candidateExtension: options.candidateExtension,
    actualTaskId: null, actualSessionId: null, actualPid: null, actualMonitorId: null,
    proposedEnvironment: {
      TMPDIR: paths.tmp, TMP: paths.tmp, TEMP: paths.tmp,
      NODE_COMPILE_CACHE: join(paths.tmp, "node-compile-cache"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(paths.tmp, "bun-transpiler"),
      SENPI_CODING_AGENT_SESSION_DIR: paths["parent-sessions"],
    },
    challengePath: join(paths.input, "CREATE.json"),
    bounds: { trials: 1, observers: 1, monitors: 1, writers: 1, controlSessions: 1, hardWallMs: 120000 },
    gates: { G2: "CLOSED", G3: "CLOSED", G4: "CLOSED", G5: "CLOSED" },
    observationPassed: false,
  };
  await writeFile(join(paths.workspace, ".omo/omo.json"), JSON.stringify(config, null, 2) + "\n", { flag: "wx" });
  await writeFile(join(paths.control, "prepare.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  try {
    await lstat(manifest.challengePath);
    throw new PolicyError("challenge", "Prepared challenge must not already exist");
  } catch (error) {
    if (!(error instanceof Error) || error.code !== "ENOENT") throw error;
  }
  return manifest;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "--help") {
    console.log("Usage: observer-harness.mjs prepare --options <json>; prepare never starts a native observer. G1 has no run authority.");
    return;
  }
  if (argv[0] === "run") {
    throw new PolicyError("G4-CLOSED", "G1 candidate cannot start a native observer; task8 requires separately approved execution");
  }
  if (argv.length !== 3 || argv[0] !== "prepare" || argv[1] !== "--options") {
    throw new PolicyError("argument", "Use prepare --options <json>");
  }
  const result = await prepare(JSON.parse(await readFile(resolve(argv[2]), "utf8")));
  console.log(JSON.stringify(result));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error); process.exitCode = 2; });
}
