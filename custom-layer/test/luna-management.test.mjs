import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeRows, checkInstalled } from "../check-patches.mjs";
import { baselineHash, hash, transform } from "../luna-native-fallback-20261116/patch.mjs";

const original = fs.readFileSync(fileURLToPath(new URL("../luna-native-fallback-20261116/original.js", import.meta.url)));

test("registered Luna and guard pins accept the installed delta and reject the old blanket block", () => {
  assert.equal(hash(original), baselineHash);
  // The 2026-11-16 Luna delta is frozen and must still reproduce its documented candidate.
  assert.equal(hash(transform(original)), "0d44f7d6a7ef6db3c8126983fa17d1a80c64f719d09d565a36e040952181ff99");
  const rows = makeRows();
  const guard = rows.find(row => row.name === "task-no-fallback-pkg");
  const luna = rows.find(row => row.name === "luna-native-fallback-20261116");
  assert.ok(guard);
  assert.ok(luna);
  // The canonical guard advanced past the Luna capture with the 2026-11-30 Sol/DeepSeek
  // allowlist and effort-restoration delta; registered pins follow that source, so compare
  // against the canonical file (normalized to the repository's LF blob convention).
  const canonical = Buffer.from(fs.readFileSync(fileURLToPath(new URL("../task-no-fallback-pkg/omo-task-no-fallback.js", import.meta.url))).toString("utf8").replace(/\r\n/g, "\n"));
  const source = guard.sourceBlobs.find(blob => blob.path.endsWith("/omo-task-no-fallback.js"));
  assert.equal(source.expected, hash(canonical));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "luna-management-"));
  try {
    const file = path.join(directory, "guard.js");
    for (const row of [guard, luna]) {
      const installed = row.installed.find(entry => entry.path.endsWith("/omo-task-no-fallback.js"));
      fs.writeFileSync(file, original);
      assert.equal(checkInstalled(file, installed.expected).status, "drift");
      fs.writeFileSync(file, canonical);
      assert.equal(checkInstalled(file, installed.expected).status, "ok");
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
