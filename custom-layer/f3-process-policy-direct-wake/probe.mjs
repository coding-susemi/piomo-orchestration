#!/usr/bin/env node
import { readFile, writeFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { checkTree, FILE, PatchError } from "./patch.mjs";

export function extractAdapter(text) {
  const marker = "async start(t){let n={task_id:t.taskId,";
  const finish = "return rV(await e.start(n))}";
  const start = text.indexOf(marker);
  const end = text.indexOf(finish, start);
  if (start < 0 || end < 0 || text.indexOf(marker, start + 1) >= 0) {
    throw new PatchError("extract", "Cannot identify the exact process adapter");
  }
  return text.slice(start, end + finish.length);
}

export function extractArgv(text) {
  const start = text.indexOf("function tE(");
  const end = text.indexOf("function nE(", start);
  if (start < 0 || end < 0) throw new PatchError("extract", "CLI builder unavailable");
  return text.slice(start, end);
}

export async function evaluatePolicy(text, spec, runtime = {}) {
  let payload;
  const adapter = vm.runInNewContext(`({${extractAdapter(text)}}).start`, {
    e: { start: async (value) => { payload = value; return value; } },
    nX: dirname,
    JW: (model) => `${model.provider}/${model.model_id}${model.reasoning ? `:${model.reasoning}` : ""}`,
    rV: (value) => value,
  }, { timeout: 1000 });
  await adapter(spec);
  const builder = vm.runInNewContext(`(${extractArgv(text)})`, {
    Zx: basename, Vx: dirname, Kx: readFileSync, Yx: join,
    wx: (value) => value,
    __f3Args: runtime.policyArgs,
  }, { timeout: 1000 });
  const prepared = runtime.preparePolicy ? await runtime.preparePolicy(payload) : payload;
  const args = Array.from(builder(prepared));
  const fields = ["agentType", "instructions", "toolAllowlist", "toolDenylist"];
  const missing = fields.filter((name) => payload[name] === undefined);
  return { payload, prepared, args, missing, fourFieldsMissing: missing.length === fields.length };
}

export async function probeTree(root, options) {
  const qualification = await checkTree(root);
  if (qualification.state === "needs-review") return { ...qualification, verdict: "needs-review" };
  const source = await readFile(join(root, FILE), "utf8");
  const spec = {
    taskId: "st_qualification_control",
    cwd: root,
    stateDir: join(root, "qualification-state"),
    prompt: "qualification only",
    agentType: "omo-native-qa-executor",
    instructions: "Qualification role bytes, not a live observer.",
    toolAllowlist: ["read", "find", "grep", "ls", "bash", "write", "lsp_diagnostics",
      "lsp_goto_definition", "lsp_find_references", "lsp_symbols", "monitor", "kill_bash"],
    toolDenylist: ["task"],
    model: "local/g1-fake",
    parentSessionId: "qualification-parent",
    rootSessionId: "qualification-root",
  };
  let runtime = options?.runtime;
  let ownedState;
  if (qualification.state === "patched" && !runtime) {
    const marker = JSON.parse(await readFile(join(root, ".f3-disposable.json"), "utf8"));
    if (marker.disposable !== true) throw new PatchError("fixture-only", "Candidate probe requires a disposable root");
    ownedState = join(root, `probe-${randomUUID()}`);
    spec.stateDir = ownedState;
    spec.memberEnv = {
      F3_RUN_ROOT: root, F3_TRIAL_ID: randomUUID(), F3_EXPECTED_MODEL: spec.model,
      F3_TOOL_INVENTORY: JSON.stringify([...spec.toolAllowlist, "task"]),
    };
    runtime = await import(pathToFileURL(join(root, "plugin/extensions/omo-task-runtime.mjs")).href);
  }
  let result;
  try {
    result = await evaluatePolicy(source, spec, runtime);
  } finally {
    if (ownedState) await rm(ownedState, { recursive: true, force: true });
  }
  return {
    ...qualification,
    verdict: result.fourFieldsMissing ? "defect-present" : "defect-absent",
    fourFieldsMissing: result.fourFieldsMissing,
    missing: result.missing,
    argv: result.args,
    actualAdapterExecuted: true,
    actualArgvBuilderExecuted: true,
    importOrParseErrorUsedAsDefect: false,
    inventorySource: "declared probe fixture; actual runtime inventory is separately verified by task4",
  };
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 1 && argv[0] === "--help") {
    console.log("Usage: probe.mjs --package-root <root> --expect defect-present|defect-absent --out <new-json>");
    return;
  }
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!["--package-root", "--expect", "--out"].includes(argv[i]) || !argv[i + 1]) {
      throw new PatchError("argument", "Use --package-root <root> --expect <verdict> --out <file>");
    }
    options[argv[i]] = argv[i + 1];
  }
  if (!options["--package-root"]) throw new PatchError("argument", "Package root required");
  const result = await probeTree(resolve(options["--package-root"]));
  if (options["--out"]) await writeFile(resolve(options["--out"]), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify(result));
  if (result.verdict !== options["--expect"]) process.exitCode = 2;
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error); process.exitCode = 2; });
}
