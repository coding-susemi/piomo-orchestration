import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FILE } from "../patch.mjs";
import { REQUIRED_TOOLS } from "../policy.mjs";
import { makeFixture, stageRuntime, qaSpec, Q, E } from "./support.mjs";
import { nativeRegistry } from "./native-tools.mjs";
import { processDriver } from "./process-driver.mjs";

test("real classic RPC subprocess sends the original QA instructions and twelve real schemas only to a local fake provider", async (t) => {
  const root = await makeFixture(t, { patched: true });
  const native = await nativeRegistry(root);
  const runtime = await stageRuntime(root);
  const spec = await qaSpec(root, native.inventory);
  spec.extensions = [native.entryPath, join(Q, "test/fake-provider.mjs")];
  const source = await readFile(join(root, FILE), "utf8");
  const driver = await processDriver(source, { root, runtime, scenario: "happy" });
  let snapshot;
  let denied;
  let failure;
  try {
    await driver.start(spec);
    assert.equal(driver.captures.length, 1);
    assert.deepEqual(driver.malformed, []);
    const capture = driver.captures[0];
    assert.equal(capture.accepted, true);
    assert.equal(capture.effective.systemPrompt.includes(spec.instructions), true);
    assert.deepEqual(capture.effective.tools.map((tool) => tool.name).sort(), [...REQUIRED_TOOLS].sort());
    assert.equal(capture.realExternalRequestCount, 0);
    const state = await driver.client.send({ type: "extension_request", name: "g1.snapshot", data: {} });
    assert.equal(state.success, true);
    snapshot = state.data;
    assert.equal(snapshot.policyEnvironmentRemoved, true);
    assert.equal(snapshot.effects, 0);
    const result = await driver.client.send({ type: "extension_request", name: "g1.negative_effects", data: {} });
    assert.equal(result.success, true);
    denied = result.data;
    const expected = ["Shell effects are outside", "one exact owned CREATE", "still-live own watch", "observer evidence allowlist"];
    for (let i = 0; i < expected.length; i += 1) {
      assert.equal(denied.results[i].refused, true);
      assert.equal(denied.results[i].error.includes(expected[i]), true,
        `Native tool pipeline did not preserve policy denial: ${denied.results[i].name}`);
    }
    assert.equal(denied.effects, 0);
  } catch (error) {
    failure = { name: error.name, message: error.message, stack: error.stack };
    throw error;
  } finally {
    const stderr = driver.client?.stderrTail;
    const cleanup = await driver.close();
    const path = join(E, `04-${process.env.G1_PROOF_LABEL}-happy.json`);
    await writeFile(path, JSON.stringify({
      schema: "f3-real-isolated-provider-capture/1", scenario: "happy",
      nativeObserver: false, nativeTaskAllocatorExercised: false,
      actualClassicRpcEntry: true, actualAdapterCGArgvAndIH: true,
      nativeCGLifecycleHandleExercised: false,
      packets: driver.packets, events: driver.events, captures: driver.captures,
      uiEvents: driver.uiEvents, malformed: driver.malformed,
      rawStdout: driver.rawStdout, rawStderr: driver.rawStderr,
      snapshot, denied, cleanup, stderr, failure,
    }, null, 2) + "\n", { flag: "wx" });
  }
});
