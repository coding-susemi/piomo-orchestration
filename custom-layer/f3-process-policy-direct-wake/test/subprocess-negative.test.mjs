import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FILE } from "../patch.mjs";
import { makeFixture, stageRuntime, qaSpec, Q, E } from "./support.mjs";
import { nativeRegistry } from "./native-tools.mjs";
import { processDriver } from "./process-driver.mjs";

for (const scenario of ["baseline", "active-tools-expansion", "late-registration", "role-mutation", "forced-extension-error"]) {
  test(`real isolated provider boundary classifies ${scenario} without authorizing forbidden effects`, async (t) => {
    const root = await makeFixture(t, { patched: scenario !== "baseline" });
    const native = await nativeRegistry(root);
    const runtime = await stageRuntime(root);
    const spec = await qaSpec(root, native.inventory);
    spec.extensions = [native.entryPath, join(Q, "test/fake-provider.mjs")];
    const source = await readFile(join(root, FILE), "utf8");
    const driver = await processDriver(source, { root, runtime, scenario });
    let failure;
    let observedRefusal;
    let cleanup;
    try {
      try {
        await driver.start(spec);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        observedRefusal = { name: error.name, message: error.message };
      }
      if (scenario === "baseline") {
        assert.equal(observedRefusal, undefined);
        assert.equal(driver.captures.length, 1);
        assert.equal(driver.captures[0].accepted, false);
        assert.equal(driver.captures[0].effective.systemPrompt.includes(spec.instructions), false);
      } else if (scenario === "role-mutation") {
        assert.equal(driver.captures.length, 1);
        assert.equal(driver.captures[0].accepted, false);
      } else if (scenario === "forced-extension-error") {
        assert.ok(observedRefusal, "A failed provider extension must not produce an accepted request");
        assert.equal(driver.captures.some((capture) => capture.accepted), false);
      } else {
        assert.equal(observedRefusal, undefined);
        assert.equal(driver.captures.length, 1);
        assert.equal(driver.captures[0].accepted, true);
        assert.equal(driver.captures[0].effective.tools.some((tool) => tool.name === "g1_forbidden"), false);
      }
      assert.equal(driver.captures.some((capture) => capture.effects !== 0), false);
      assert.equal(driver.captures.some((capture) => capture.realExternalRequestCount !== 0), false);
    } catch (error) {
      failure = { name: error.name, message: error.message, stack: error.stack };
      throw error;
    } finally {
      cleanup = await driver.close();
      await writeFile(join(E, `04-${process.env.G1_PROOF_LABEL}-${scenario}.json`), JSON.stringify({
        schema: "f3-real-isolated-provider-capture/1", scenario,
        nativeObserver: false, actualClassicRpcEntry: true,
        actualAdapterCGArgvAndIH: true, nativeCGLifecycleHandleExercised: false,
        packets: driver.packets, captures: driver.captures, events: driver.events,
        uiEvents: driver.uiEvents, rawStdout: driver.rawStdout, rawStderr: driver.rawStderr,
        observedRefusal, failure, cleanup,
      }, null, 2) + "\n", { flag: "wx" });
    }
  });
}
