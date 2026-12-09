import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformText, FILE } from "../patch.mjs";

export const Q = fileURLToPath(new URL("../", import.meta.url));
export const qualification = JSON.parse(await readFile(new URL("../qualification.json", import.meta.url), "utf8"));
export const B = qualification.paths.B;
export const E = qualification.paths.E;
export const ORIGINAL = await readFile(join(qualification.paths.P, FILE), "utf8");

const networkAttempts = [];
if (process.env.G1_BLOCK_NETWORK === "1") {
  const blocked = (kind) => {
    networkAttempts.push({ kind, at: new Date().toISOString() });
    throw new Error(`G1 isolated process refused network: ${kind}`);
  };
  globalThis.fetch = () => blocked("fetch");
  const { Socket } = await import("node:net");
  Socket.prototype.connect = function () { return blocked("socket-connect"); };
}

if (process.env.G1_OWNERSHIP_DIR) {
  const owned = {
    pid: process.pid, parentPid: process.ppid,
    birthTimeOriginMs: performance.timeOrigin,
    ownerNonce: process.env.G1_OWNERSHIP_NONCE,
    argv: process.argv,
  };
  await writeFile(join(process.env.G1_OWNERSHIP_DIR, `${process.pid}.birth.json`),
    JSON.stringify(owned) + "\n", { flag: "wx" });
  process.once("exit", (code) => {
    writeFileSync(join(process.env.G1_OWNERSHIP_DIR, `${process.pid}.exit.json`),
      JSON.stringify({ ...owned, exitCode: code, exitedAt: new Date().toISOString(),
        networkBlockedByPolicy: process.env.G1_BLOCK_NETWORK === "1", networkAttempts }) + "\n", { flag: "wx" });
  });
}

export async function makeFixture(t, options = {}) {
  await mkdir(B, { recursive: true });
  const root = await mkdtemp(join(B, "fixture-"));
  t.after(() => rm(root, { recursive: true }));
  await mkdir(join(root, "plugin/extensions"), { recursive: true });
  await writeFile(join(root, ".f3-disposable.json"), JSON.stringify({ schema: "f3-disposable/1", disposable: true }), { flag: "wx" });
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module", version: options.version ?? qualification.version }), { flag: "wx" });
  const text = options.text ?? (options.patched ? transformText(ORIGINAL) : ORIGINAL);
  await writeFile(join(root, FILE), text, { flag: "wx" });
  return root;
}

export async function stageRuntime(root) {
  const target = join(root, "plugin/extensions");
  await writeFile(join(target, "omo-task-runtime.mjs"), await readFile(join(Q, "policy.mjs")), { flag: "wx" });
  await writeFile(join(target, "capsule.mjs"), await readFile(join(Q, "capsule.mjs")), { flag: "wx" });
  const extension = await readFile(join(Q, "observer-policy.mjs"), "utf8");
  await writeFile(join(target, "omo-task-policy.js"),
    extension.replace('"./policy.mjs"', '"./omo-task-runtime.mjs"'), { flag: "wx" });
  return import(pathToFileURL(join(target, "omo-task-runtime.mjs")).href);
}

export async function qaSpec(root, inventory) {
  const { randomUUID } = await import("node:crypto");
  const runRoot = join(root, "isolated-run");
  const taskId = `st_fixture_${randomUUID()}`;
  const stateDir = join(runRoot, "task-state/children", taskId);
  await mkdir(stateDir, { recursive: true });
  await mkdir(join(runRoot, "task-state/tasks"), { recursive: true });
  await writeFile(join(runRoot, "task-state/tasks", `${taskId}.json`),
    JSON.stringify({ task_id: taskId, fixtureOnly: true, owner: { kind: "standalone" } }), { flag: "wx" });
  const oldTask = JSON.parse(await readFile("C:/Users/USER/orca/projects/기타 작업/.omo/senpi-task/tasks/st_01a1ca43.json", "utf8"));
  return {
    taskId, task_id: taskId, cwd: root, stateDir, state_dir: stateDir,
    parentSessionId: "fixture-parent", parent_session_id: "fixture-parent",
    rootSessionId: "fixture-root", root_session_id: "fixture-root",
    prompt: "Isolated candidate qualification. No tool call or observation is requested.",
    agentType: "omo-native-qa-executor",
    instructions: oldTask.spawn_spec.instructions,
    toolAllowlist: [...oldTask.tool_allow, "monitor", "kill_bash"],
    toolDenylist: ["edit", "lsp_rename"],
    model: "local/g1-fake", variant: "off",
    memberEnv: {
      F3_RUN_ROOT: runRoot, F3_TRIAL_ID: randomUUID(), F3_EXPECTED_MODEL: "local/g1-fake",
      F3_TOOL_INVENTORY: JSON.stringify(inventory),
    },
  };
}

export async function prepareBaseline() {
  const root = join(B, "package");
  await mkdir(join(root, "plugin/extensions"), { recursive: true });
  await writeFile(join(root, ".f3-disposable.json"), JSON.stringify({ schema: "f3-disposable/1", disposable: true }), { flag: "wx" });
  await writeFile(join(root, "package.json"), await readFile(join(qualification.paths.P, "package.json")), { flag: "wx" });
  await writeFile(join(root, FILE), ORIGINAL, { flag: "wx" });
  return root;
}
