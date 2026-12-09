#!/usr/bin/env node
import { readFile, writeFile, rename, unlink, lstat } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkTree, FILE, BASELINE_SHA256, transformText, sha256, PatchError } from "./patch.mjs";
import { ownedPath } from "./capsule.mjs";

const config = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
const Q = fileURLToPath(new URL("./", import.meta.url));
const runtimeFiles = {
  "omo-task-runtime.mjs": "policy.mjs",
  "capsule.mjs": "capsule.mjs",
  "omo-task-policy.js": "observer-policy.mjs",
};

async function fixtureTarget(root) {
  await ownedPath(config.paths.B, root);
  const markerPath = join(root, ".f3-disposable.json");
  await ownedPath(config.paths.B, markerPath);
  const marker = JSON.parse(await readFile(markerPath, "utf8"));
  if (marker.schema !== "f3-disposable/1" || marker.disposable !== true) {
    throw new PatchError("fixture-only", "Explicit owned disposable marker is required");
  }
  await ownedPath(root, join(root, FILE));
  const check = await checkTree(root);
  if (check.state === "needs-review") throw new PatchError("drift", "Unknown version, source or partial patch");
  return check;
}

export async function installFixture(root, direction = "apply") {
  if (!["apply", "remove"].includes(direction)) throw new PatchError("argument", "Expected apply or remove");
  const check = await fixtureTarget(resolve(root));
  const target = join(root, FILE);
  const receiptPath = join(root, ".f3-install-receipt.json");
  const expectedState = direction === "apply" ? "pristine" : "patched";
  const existing = check.state !== expectedState;
  if (existing) {
    if (direction === "apply") {
      const prior = JSON.parse(await readFile(receiptPath, "utf8"));
      for (const file of prior.runtimeFiles) {
        if (sha256(await readFile(file.path)) !== file.sha256) throw new PatchError("runtime-drift", "Candidate runtime changed");
      }
    }
    return { changed: false, state: check.state, sourceSha256: check.sourceSha256, fixtureOnly: true };
  }
  const before = await readFile(target, "utf8");
  const after = transformText(before, direction);
  const backupPath = `${target}.f3-policy.bak`;
  const temporary = `${target}.f3-policy.new`;
  const pending = [];
  if (direction === "apply") {
    try {
      await lstat(receiptPath);
      throw new PatchError("receipt-collision", "An existing receipt has no matching installed candidate");
    } catch (error) {
      if (!(error instanceof Error) || error.code !== "ENOENT") throw error;
    }
    for (const [destination, source] of Object.entries(runtimeFiles)) {
      const path = join(dirname(target), destination);
      await ownedPath(root, path);
      try {
        await lstat(path);
        throw new PatchError("runtime-collision", `Existing runtime file is not owned: ${path}`);
      } catch (error) {
        if (!(error instanceof Error) || error.code !== "ENOENT") throw error;
      }
      let content = await readFile(join(Q, source), "utf8");
      if (source === "observer-policy.mjs") content = content.replace('"./policy.mjs"', '"./omo-task-runtime.mjs"');
      pending.push({ path, content, sha256: sha256(content) });
    }
    try {
      await writeFile(backupPath, before, { flag: "wx" });
    } catch (error) {
      if (!(error instanceof Error) || error.code !== "EEXIST") throw error;
      if ((await lstat(backupPath)).isSymbolicLink() || sha256(await readFile(backupPath)) !== BASELINE_SHA256) {
        throw new PatchError("backup-collision", "Foreign backup is preserved");
      }
    }
  } else {
    const prior = JSON.parse(await readFile(receiptPath, "utf8"));
    if (prior.afterSha256 !== check.sourceSha256) throw new PatchError("receipt", "Installed candidate differs from receipt");
    for (const file of prior.runtimeFiles) {
      await ownedPath(root, file.path);
      if (sha256(await readFile(file.path)) !== file.sha256) throw new PatchError("runtime-drift", "Foreign runtime modification preserved");
      pending.push(file);
    }
  }
  const created = [];
  let temporaryOwned = false;
  try {
    if (direction === "apply") for (const file of pending) {
      await writeFile(file.path, file.content, { flag: "wx" });
      created.push(file);
    }
    await writeFile(temporary, after, { flag: "wx" });
    temporaryOwned = true;
    if (sha256(await readFile(target)) !== check.sourceSha256) {
      throw new PatchError("concurrent-write", "Another writer changed the target");
    }
    await rename(temporary, target);
    temporaryOwned = false;
  } catch (error) {
    if (temporaryOwned && sha256(await readFile(temporary)) === sha256(after)) await unlink(temporary);
    for (const file of created) {
      if (sha256(await readFile(file.path)) === file.sha256) await unlink(file.path);
    }
    throw error;
  }
  if (direction === "remove") {
    for (const file of pending) await unlink(file.path);
    await unlink(receiptPath);
  } else {
    await writeFile(receiptPath, JSON.stringify({
      schema: "f3-install-receipt/1", fixtureOnly: true,
      originalSha256: BASELINE_SHA256, afterSha256: sha256(after),
      runtimeFiles: pending.map(({ path, sha256 }) => ({ path, sha256 })),
    }, null, 2) + "\n", { flag: "wx" });
  }
  return { changed: true, direction, beforeSha256: check.sourceSha256, sourceSha256: sha256(after),
    fixtureOnly: true, backupPath, receiptPath };
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "--help") {
    console.log("Usage: installer.mjs --fixture-root <owned B root> --apply|--remove; live installation is forbidden");
    return;
  }
  if (argv.length !== 3 || argv[0] !== "--fixture-root" || !["--apply", "--remove"].includes(argv[2])) {
    throw new PatchError("argument", "Use --fixture-root <owned B root> --apply|--remove");
  }
  const result = await installFixture(resolve(argv[1]), argv[2].slice(2));
  console.log(JSON.stringify(result));
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error); process.exitCode = 2; });
}
