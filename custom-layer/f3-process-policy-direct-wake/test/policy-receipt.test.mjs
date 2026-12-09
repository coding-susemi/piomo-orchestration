import test from "node:test";
import assert from "node:assert/strict";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { FILE, transformText } from "../patch.mjs";
import { preparePolicy, REQUIRED_TOOLS } from "../policy.mjs";
import { OLD_SESSION } from "../capsule.mjs";
import { makeFixture, qaSpec } from "./support.mjs";
import { bindPolicy, cgFixture } from "./cg-fixture.mjs";

test("actual candidate CG obtains the handler's effective policy before delivering its first prompt", async (t) => {
  const root = await makeFixture(t, { patched: true });
  const spec = await qaSpec(root, [...REQUIRED_TOOLS, "edit"]);
  const source = await readFile(join(root, FILE), "utf8");
  const driver = cgFixture(source);
  await driver.runner.start(spec);
  assert.equal(driver.delivered[0].receiver, spec.task_id);
  assert.equal(driver.delivered[0].text, spec.prompt);
  assert.equal(driver.binding.ctx.sessionManager.getSessionId() === OLD_SESSION, false);
  assert.equal(process.env.F3_TASK_POLICY_PATH, undefined);
});

for (const scenario of [
  { name: "missing handler", absent: true },
  { name: "five second receipt deadline", timeout: true },
  { name: "wrong role", receipt: (value) => ({ ...value, role: "other-role" }) },
  { name: "wrong digest", receipt: (value) => ({ ...value, policySha: "0".repeat(64) }) },
  { name: "old task", receipt: (value) => ({ ...value, taskId: "st_01a1ca43" }) },
  { name: "old UUID", receipt: (value) => ({ ...value, sessionId: OLD_SESSION }) },
  { name: "model drift", receipt: (value) => ({ ...value, model: "other/model" }) },
  { name: "tool ceiling expansion", receipt: (value) => ({ ...value, allTools: [...value.allTools, "edit"] }) },
  { name: "metadata without role instructions", binding: { context: { getSystemPrompt: () => "metadata alone" } } },
  { name: "output escape", receipt: (value) => ({ ...value, sessionDir: "C:/shared" }) },
]) {
  test(`actual CG refuses ${scenario.name} before any prompt and settles its owned transport`, async (t) => {
    const root = await makeFixture(t, { patched: true });
    const spec = await qaSpec(root, [...REQUIRED_TOOLS, "edit"]);
    const source = await readFile(join(root, FILE), "utf8");
    const driver = cgFixture(source, scenario);
    await assert.rejects(() => driver.runner.start(spec));
    assert.deepEqual(driver.delivered, []);
    assert.equal(driver.childClosed, true);
  });
}

test("unreadable role file is a policy failure, never a path-string prompt fallback", async (t) => {
  const root = await makeFixture(t);
  const spec = await qaSpec(root, [...REQUIRED_TOOLS, "edit"]);
  const prepared = await preparePolicy(spec);
  const binding = await bindPolicy(prepared.f3Policy);
  await unlink(prepared.f3Policy.policy.rolePath);
  await assert.rejects(() => binding.requests.get("omo.task_policy")({
    taskId: spec.task_id, trialId: prepared.f3Policy.policy.trialId, policySha: prepared.f3Policy.policySha,
  }), (error) => error.code === "ENOENT");
});

test("observer blocks effects by returned decision and only accepts native own ids", async (t) => {
  const root = await makeFixture(t);
  const spec = await qaSpec(root, [...REQUIRED_TOOLS, "edit"]);
  const prepared = await preparePolicy(spec);
  const binding = await bindPolicy(prepared.f3Policy);
  const guard = binding.handlers.get("tool_call");
  const challenge = prepared.f3Policy.policy.owned.challengePath;
  const input = { description: "owned", path: challenge, event: "create", persistent: false, timeout_ms: 120000 };
  for (const event of [
    { toolName: "bash", input: { command: "must not execute" } },
    { toolName: "monitor", input: { ...input, path: challenge + ".foreign" } },
    { toolName: "monitor", input: { ...input, command: "forbidden" } },
    { toolName: "kill_bash", input: { all: true } },
    { toolName: "kill_bash", input: { bash_id: "foreign" } },
  ]) {
    assert.equal((await guard(event, binding.ctx)).block, true);
  }
  assert.equal(await guard({ toolName: "monitor", input }, binding.ctx), undefined);
  const monitorId = `mon_fixture_${randomUUID()}`;
  const runtimeId = `fixture_${randomUUID()}`;
  binding.handlers.get("tool_result")({
    toolName: "monitor", isError: false, details: { monitor_id: monitorId, bash_id: runtimeId },
  });
  assert.equal((await guard({ toolName: "monitor", input }, binding.ctx)).block, true);
  assert.equal(await guard({ toolName: "kill_bash", input: { bash_id: monitorId } }, binding.ctx), undefined);
  binding.events.get("terminal_monitor_ended")({ id: runtimeId, reason: "completed" });
  assert.equal((await guard({ toolName: "kill_bash", input: { bash_id: monitorId } }, binding.ctx)).block, true);
});

test("receipt regression test distinguishes removal of the actual CG verify call", async (t) => {
  const root = await makeFixture(t);
  const spec = await qaSpec(root, [...REQUIRED_TOOLS, "edit"]);
  const { ORIGINAL } = await import("./support.mjs");
  const candidate = transformText(ORIGINAL);
  const mutant = candidate.replace("await __f3Verify(o,t),", "");
  const driver = cgFixture(mutant, { receipt: (value) => ({ ...value, role: "wrong" }) });
  await driver.runner.start(spec);
  assert.equal(driver.delivered.length, 1);
});
