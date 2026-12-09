import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkTree, FILE, transformText, sha256, PatchError } from "../patch.mjs";
import { makeFixture, ORIGINAL } from "./support.mjs";

for (const fixture of [
  { name: "wrong version", version: "5.1.61" },
  { name: "adjacent byte changed", text: ORIGINAL + "\n" },
  { name: "partial policy anchor", text: ORIGINAL.replace("prompt:t.prompt,...void 0!==t.model", "prompt:t.prompt,agentType:t.agentType,...void 0!==t.model") },
]) {
  test(`qualification preserves bytes and requests review for ${fixture.name}`, async (t) => {
    const root = await makeFixture(t, fixture);
    const before = await readFile(join(root, FILE));
    const result = await checkTree(root);
    assert.equal(result.state, "needs-review");
    assert.equal(sha256(await readFile(join(root, FILE))), sha256(before));
  });
}

test("exact policy delta restores every original byte", () => {
  const candidate = transformText(ORIGINAL);
  assert.equal(transformText(candidate, "remove"), ORIGINAL);
});

test("inverse refuses adjacent foreign edits rather than erasing them", () => {
  assert.throws(() => transformText(transformText(ORIGINAL) + "\n", "remove"),
    (error) => error instanceof PatchError && error.kind === "inverse-drift");
});
