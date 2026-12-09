import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parsePolicy, REQUIRED_TOOLS, PolicyError } from "../policy.mjs";
import { evaluatePolicy } from "../probe.mjs";
import { FILE } from "../patch.mjs";
import { makeFixture, stageRuntime, qaSpec, qualification, ORIGINAL } from "./support.mjs";
import { nativeRegistry } from "./native-tools.mjs";

test("actual adapter and CLI parser preserve QA role bytes and exact native tool ceiling", async (t) => {
  const root = await makeFixture(t, { patched: true });
  const native = await nativeRegistry(root);
  const spec = await qaSpec(root, native.inventory);
  const runtime = await stageRuntime(root);
  const source = await readFile(join(root, FILE), "utf8");
  const result = await evaluatePolicy(source, spec, runtime);
  const { parseArgs } = await import(pathToFileURL(join(qualification.paths.S, "dist/cli/args.js")).href);
  const parsed = parseArgs(result.args);
  assert.deepEqual(result.missing, []);
  assert.equal(result.payload.instructions, spec.instructions);
  assert.equal(parsed.model, spec.model);
  assert.deepEqual(parsed.tools, spec.toolAllowlist);
  assert.deepEqual(parsed.excludeTools, ["edit", "lsp_rename"].filter((name) => native.inventory.includes(name)));
  assert.equal(await readFile(parsed.appendSystemPrompt[0], "utf8"), result.prepared.f3Policy.roleText);
  const { buildToolRegistry } = await import(pathToFileURL(join(qualification.paths.S, "dist/core/runtime/bootstrap.js")).href);
  const configured = buildToolRegistry({
    allowedToolNames: new Set(parsed.tools), excludedToolNames: new Set(parsed.excludeTools),
    baseToolDefinitions: new Map(),
    runner: { getAllRegisteredTools: () => [...native.definitions.values()].map((entry) =>
      ({ definition: entry.definition, sourceInfo: entry.sourceInfo })) },
    createToolContext: () => ({ cwd: root }),
  });
  assert.deepEqual([...configured.definitions.keys()].sort(), [...REQUIRED_TOOLS].sort());
});

test("unchanged original still loses all four fields through the same adapter", async (t) => {
  const root = await makeFixture(t);
  const spec = await qaSpec(root, [...REQUIRED_TOOLS, "edit"]);
  const result = await evaluatePolicy(ORIGINAL, spec);
  assert.equal(result.fourFieldsMissing, true);
  assert.equal(result.args.includes("--tools"), false);
});

for (const scenario of [
  { name: "missing role", change: (spec) => { delete spec.agentType; } },
  { name: "missing instructions", change: (spec) => { delete spec.instructions; } },
  { name: "missing allow", change: (spec) => { delete spec.toolAllowlist; } },
  { name: "missing deny semantics", change: (spec) => { delete spec.toolDenylist; } },
  { name: "monitor only replacement", change: (spec) => { spec.toolAllowlist = ["monitor"]; } },
  { name: "wildcard allow", change: (spec) => { spec.toolAllowlist = ["*"]; } },
  { name: "comma tool injection", change: (spec) => { spec.toolAllowlist[0] = "read,bash"; } },
  { name: "NUL tool injection", change: (spec) => { spec.toolAllowlist[0] = "read\0bash"; } },
  { name: "unknown deny grammar", change: (spec) => { spec.toolDenylist = ["!(bash)"]; } },
  { name: "required tool denied", change: (spec) => { spec.toolDenylist = ["read"]; } },
  { name: "missing LSP inventory", change: (spec) => { spec.memberEnv.F3_TOOL_INVENTORY = JSON.stringify(["read"]); } },
]) {
  test(`QA policy rejects ${scenario.name} before capsule or child creation`, async (t) => {
    const root = await makeFixture(t);
    const spec = await qaSpec(root, [...REQUIRED_TOOLS, "edit"]);
    scenario.change(spec);
    assert.throws(() => parsePolicy(spec), (error) => error instanceof PolicyError);
  });
}

test("non-QA argv retains model thinking and inherited extensions byte-for-byte", async (t) => {
  const root = await makeFixture(t);
  const runtime = await stageRuntime(root);
  const spec = {
    taskId: "st_nonqa", cwd: root, stateDir: join(root, "nonqa-state"), prompt: "adjacent control",
    model: "chatgpt-subscription/gpt-6.1-sol", variant: "xhigh", extensions: ["extension-one.mjs"],
  };
  const before = await evaluatePolicy(ORIGINAL, spec);
  const { transformText } = await import("../patch.mjs");
  const after = await evaluatePolicy(transformText(ORIGINAL), spec, runtime);
  assert.deepEqual(after.args, before.args);
  assert.equal(after.payload.model, before.payload.model);
});
