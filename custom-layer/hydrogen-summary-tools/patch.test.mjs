import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SourceTextModule } from "node:vm";
import { discover, transform, MARKER, sha256, inspect, pinsFor } from "./patch.mjs";
import { capture, probeFiles } from "./probe.mjs";

// The active install is post-processed by omo-ai's postinstall (engine stamp), so the
// raw registry tree is not the pre-delta equivalent. Reconstruct the pre-delta bytes by
// inverse transform: that is exactly what a fresh install held before this delta.
const root =
  process.env.HYDROGEN_TEST_ROOT ??
  "C:/Users/USER/.bun/install/global/node_modules/@code-yeongyu/senpi";
const version = JSON.parse(await readFile(root + "/package.json", "utf8")).version;
const installed = await discover(root);
const files = installed.map(f => ({ ...f, source: transform(f.source, f.flavor, true).source }));
const sdk = files.find(f => f.flavor === "core").source;
const pins = JSON.parse(await readFile(new URL("./pins.json", import.meta.url), "utf8"));
const activePins = pinsFor(pins, version);

test("installed anchors match the pinned or declared layered baseline", async () => {
  const inspected = await inspect(root, activePins);
  assert.equal(inspected.length, 3);
  assert.ok(inspected.every(f => f.qualified && !f.error));
});

for (const file of files) {
  test(`${file.rel}: only the summary declaration expression changes; idempotent and reversible`, () => {
    const next = transform(file.source, file.flavor);
    assert.notEqual(next.source, file.source);
    assert.equal(transform(next.source, file.flavor).source, next.source);
    assert.equal(transform(next.source, file.flavor, true).source, file.source);
    assert.equal(next.source.split(MARKER).length - 1, 1);
    new SourceTextModule(file.source, { identifier: file.rel });
    new SourceTextModule(next.source, { identifier: file.rel + ".candidate" });
  });
  test(`${file.rel}: before29/after0; transcript and request policy preserved`, async () => {
    const tools = Array.from({ length: 29 }, (_, i) => ({ name: `fixture_${i}`, parameters: { type: "object" } }));
    const before = await capture(file.source, sdk, "antigravity-ocx", "google-antigravity/gemini-4-hydrogen", tools);
    const next = transform(file.source, file.flavor).source;
    const after = await capture(next, sdk, "antigravity-ocx", "google-antigravity/gemini-4-hydrogen", tools);
    assert.equal(before.request.tools.length, 29);
    assert.equal("tools" in after.request, false);
    assert.deepEqual(after.request.messages.slice(0, -1), before.request.messages.slice(0, -1));
    assert.equal(after.options.maxTokens, before.options.maxTokens);
    assert.equal(after.options.reasoningEffort, before.options.reasoningEffort);
    assert.deepEqual(after.options.headers, before.options.headers);
    assert.deepEqual(after.options.extraBody, before.options.extraBody);
    assert.equal(after.model.id, before.model.id);
    assert.equal(after.model.provider, before.model.provider);
  });
}

test("SDK plus both compiled copies pass selected-model, other-model and replay probes", async () => {
  const baseline = await probeFiles(files);
  assert.equal(baseline.passed, false);
  const patched = files.map(f => ({ ...f, source: transform(f.source, f.flavor).source }));
  assert.equal((await probeFiles(patched)).passed, true);
});

test("unmodified upstream-equivalent behavior is a retirement signal, not anchor absence", async () => {
  const fixed = files.map(f => ({ ...f, source: transform(f.source, f.flavor).source.replace(MARKER, "") }));
  assert.equal((await probeFiles(fixed)).state, "upstream-fixed");
  assert.equal((await probeFiles(files)).passed, false);
});

test("foreign or partial marker and drifted baseline cannot be admitted blindly", () => {
  for (const file of files) {
    assert.throws(() => transform(file.source + MARKER, file.flavor), /Unqualified/);
    assert.notEqual(sha256(file.source + "\n"), activePins.files[file.rel]);
  }
});
