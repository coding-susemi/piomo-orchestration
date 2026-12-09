import { readFile, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const modules = process.env.GATE_MODULES_ROOT || "C:/Users/USER/.bun/install/global/node_modules";
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));

// 5.1.81 gate. Two modes share one sealed manifest:
//   --expect-global=stock   pre-cutover: global omo-ai bytes equal beforeSha256
//   --expect-global=patched post-cutover: global bytes equal afterSha256 (default)
// The overlay always equals afterSha256; equal before/after rows are valid in both modes.
export async function verifyPayload(expectedManifestSha, {
  root = path.dirname(fileURLToPath(import.meta.url)),
  modulesRoot = modules,
  expectGlobal = "patched",
} = {}) {
  if (!["stock", "patched"].includes(expectGlobal)) throw new Error(`Unknown --expect-global mode: ${expectGlobal}`);
  const raw = await readFile(path.join(root, "manifest.json"));
  if (digest(raw) !== expectedManifestSha) throw new Error("Overlay manifest digest mismatch");
  const manifest = JSON.parse(raw);
  if (manifest.omo !== "5.1.81" || manifest.senpi !== "2026.11.19-5" || manifest.revision !== "memory-rollback-r1") {
    throw new Error("Unsupported overlay identity");
  }
  const omo = await readJson(`${modulesRoot}/omo-ai/package.json`);
  const senpi = await readJson(`${modulesRoot}/@code-yeongyu/senpi/package.json`);
  const stamp = (await readFile(`${modulesRoot}/@code-yeongyu/senpi/.omo-engine-prepared`, "utf8")).trim();
  if (omo.version !== manifest.omo || senpi.version !== manifest.senpi || stamp !== manifest.omo) {
    throw new Error("Installed version or engine preparation stamp drifted");
  }
  const globalExtensions = `${modulesRoot}/omo-ai/plugin/extensions`;
  for (const file of manifest.bundles) {
    const overlay = digest(await readFile(path.join(root, "package/plugin/extensions", file.name)));
    if (overlay !== file.afterSha256) throw new Error(`Overlay bytes drifted: ${file.name}`);
    const expected = expectGlobal === "stock" ? file.beforeSha256 : file.afterSha256;
    const installed = digest(await readFile(path.join(globalExtensions, file.name)));
    if (installed !== expected) {
      throw new Error(`Refused (${expectGlobal}): global ${file.name} does not match ${expected}`);
    }
  }
  for (const file of manifest.composed) {
    const expected = expectGlobal === "stock" ? file.beforeSha256 : file.afterSha256;
    const installed = digest(await readFile(path.join(globalExtensions, file.name)));
    if (installed !== expected) {
      throw new Error(`Refused (${expectGlobal}): global ${file.name} does not match ${expected}`);
    }
    const overlay = digest(await readFile(path.join(root, "package/plugin/extensions", file.name)));
    if (overlay !== file.afterSha256) throw new Error(`Overlay composed bytes drifted: ${file.name}`);
  }
  for (const file of manifest.entryFiles) {
    if (digest(await readFile(path.join(root, "package", file.path))) !== file.sha256) {
      throw new Error(`Overlay entry drifted: ${file.path}`);
    }
  }
  const junction = path.join(root, "package/node_modules");
  const installedModules = await realpath(modulesRoot);
  if (expectGlobal === "stock" && (await realpath(junction)).toLowerCase() !== installedModules.toLowerCase()) {
    throw new Error("Overlay dependency junction is not the pinned installed module tree");
  }
  if (expectGlobal === "patched" && (await realpath(junction)).toLowerCase() !== installedModules.toLowerCase()) {
    throw new Error("Live overlay dependencies must resolve to the pinned patched module tree");
  }
  return {
    revision: manifest.revision, omo: manifest.omo, senpi: manifest.senpi,
    expectGlobal, bundles: manifest.bundles.length, composed: manifest.composed.length,
    manifestSha256: expectedManifestSha,
  };
}

export async function main(argv = process.argv.slice(2)) {
  const expectedManifestSha = argv.find((arg) => !arg.startsWith("--"));
  const modeArg = argv.find((arg) => arg.startsWith("--expect-global="));
  const expectGlobal = modeArg ? modeArg.slice("--expect-global=".length) : "patched";
  const result = await verifyPayload(expectedManifestSha, { expectGlobal });
  console.log(JSON.stringify({ ok: true, ...result }));
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
