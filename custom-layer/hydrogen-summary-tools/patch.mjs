import { createHash } from "node:crypto";
import { readFile, readdir, writeFile, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MARKER = "/*piomo-hydrogen-summary-tools*/";
const GUARD = '!(options.snapshot.model.provider === "antigravity-ocx" && options.snapshot.model.id === "google-antigravity/gemini-4-hydrogen")';
const CORE = "options.snapshot.tools && options.snapshot.tools.length > 0 ? { tools: options.snapshot.tools } : {}";
const BUNDLE = "options.snapshot.tools&&options.snapshot.tools.length>0?{tools:options.snapshot.tools}:{}";
const NEW_CORE = `${MARKER} options.snapshot.tools && options.snapshot.tools.length > 0 && ${GUARD} ? { tools: options.snapshot.tools } : {}`;
const NEW_BUNDLE = `${MARKER}options.snapshot.tools&&options.snapshot.tools.length>0&&${GUARD.replaceAll(" ", "")}?{tools:options.snapshot.tools}:{}`;
export const sha256 = text => createHash("sha256").update(text).digest("hex");
const count = (text, needle) => text.split(needle).length - 1;

// Current generated function has no regex literals or template literals. Unknown
// syntax is refused rather than guessing a function boundary on a future build.
export function functionText(source, name) {
  const match = new RegExp(`(?:async )?function ${name}\\([^)]*\\)\\s*\\{`).exec(source);
  if (!match) throw new Error(`Function missing: ${name}`);
  const start = match.index;
  let depth = 1, quote = "", comment = "";
  for (let i = start + match[0].length; i < source.length; i++) {
    const ch = source[i], next = source[i + 1];
    if (comment === "//") { if (ch === "\n") comment = ""; continue; }
    if (comment === "/*") { if (ch === "*" && next === "/") { comment = ""; i++; } continue; }
    if (quote) { if (ch === "\\") i++; else if (ch === quote) quote = ""; continue; }
    if (ch === "`") throw new Error(`Unqualified template syntax: ${name}`);
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "/" && (next === "/" || next === "*")) { comment = ch + next; i++; continue; }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`Unclosed function: ${name}`);
}

export function transform(source, flavor, remove = false) {
  const old = flavor === "core" ? CORE : BUNDLE;
  const patched = flavor === "core" ? NEW_CORE : NEW_BUNDLE;
  const body = functionText(source, "generateSummaryMessage");
  if (count(source, MARKER) === 1 && count(body, patched) === 1) {
    return { state: remove ? "removed" : "patched", source: remove ? source.replace(patched, old) : source };
  }
  if (!source.includes(MARKER) && count(body, old) === 1 && count(source, old) === 1) {
    return { state: "candidate", source: remove ? source : source.replace(old, patched) };
  }
  throw new Error("Unqualified summary anchor; rederive or prove upstream retirement");
}

// One owner for the per-version selection: main() and the unit tests must agree on
// which baseline (and declared peer layering) a tree is qualified against.
export const pinsFor = (pins, version) => ({
  files: pins.versions?.[version]?.files ?? pins.files,
  layered: pins.versions?.[version]?.layered ?? {},
});

export async function discover(root) {
  const rels = ["dist/core/extensions/builtin/compaction/speculative-summary.js"];
  const chunks = join(root, "dist/bundle/chunks");
  for (const name of await readdir(chunks)) {
    if (name !== "session-worker.js" && !/^chunk-.*\.js$/.test(name)) continue;
    const rel = "dist/bundle/chunks/" + name;
    if ((await readFile(join(root, rel), "utf8")).includes("async function generateSummaryMessage")) rels.push(rel);
  }
  return Promise.all(rels.map(async rel => ({
    rel, path: join(root, rel), flavor: rel.includes("/core/") ? "core" : "bundle",
    source: await readFile(join(root, rel), "utf8")
  })));
}

export async function inspect(root, pins) {
  const pinned = pins.files ?? pins;
  const layered = pins.layered ?? {};
  const files = await discover(root);
  return Promise.all(files.map(async file => {
    let change, error;
    try { change = transform(file.source, file.flavor); } catch (e) { error = e.message; }
    const baseline = change?.state === "patched" ? transform(file.source, file.flavor, true).source : file.source;
    const baselineSha = sha256(baseline);
    // A peer managed delta (senpi-freeze-fix patches the same two bundle copies on
    // 2026.11.19-5) changes the bytes around ours. Each declared layered value is a
    // previously verified baseline with that peer set applied; an unlisted hash still rederives.
    const qualified = pinned[file.rel] === baselineSha || (layered[file.rel] ?? []).includes(baselineSha);
    return { ...file, change, qualified, error,
      state: error ? "needs-review" : !qualified ? "rederive" : change.state };
  }));
}

export async function main(args) {
  const rootAt = args.indexOf("--senpi-root");
  if (rootAt < 0 || !args[rootAt + 1]) throw new Error("--senpi-root <root> required");
  const root = resolve(args[rootAt + 1]);
  const version = JSON.parse(await readFile(join(root, "package.json"), "utf8")).version;
  const pins = JSON.parse(await readFile(new URL("./pins.json", import.meta.url), "utf8"));
  const { files: pinned, layered } = pinsFor(pins, version);
  const files = await inspect(root, { files: pinned, layered });
  const apply = args.includes("--apply"), remove = args.includes("--remove");
  if (apply && remove) throw new Error("Choose apply or remove");
  if (files.some(f => !f.qualified || f.error) || files.length !== Object.keys(pinned).length) {
    const { probeFiles } = await import("./probe.mjs");
    const upstream = !files.some(f => f.source.includes(MARKER)) && (await probeFiles(files)).passed;
    if (upstream) {
      console.log("CHECK " + JSON.stringify({ version, state: "upstream-fixed", action: "retire", written: false,
        files: Object.fromEntries(files.map(f => [f.rel, { state: "pristine", sha256: sha256(f.source) }])) }));
      return;
    }
    console.log("CHECK " + JSON.stringify({ version: "unsupported", state: "needs-review",
      files: Object.fromEntries(files.map(f => [f.rel, { state: f.state, error: f.error }])) }));
    process.exitCode = 3;
    return;
  }
  // Qualify every file before any write. Inverse removal preserves neighboring
  // managed changes; full backups are recovery evidence, never blindly restored.
  for (const file of files) {
    const next = remove ? transform(file.source, file.flavor, true).source : file.change.source;
    if ((apply || remove) && next !== file.source) {
      if (sha256(await readFile(file.path)) !== sha256(file.source)) throw new Error("Concurrent file change: " + file.rel);
      if (apply) {
        const backup = file.path + ".bak-hydrogen-summary-tools";
        try { await writeFile(backup, file.source, { flag: "wx" }); }
        catch (e) { if (e.code !== "EEXIST" || sha256(await readFile(backup)) !== sha256(file.source)) throw e; }
      }
      const temp = file.path + ".new-hydrogen-summary-tools";
      await writeFile(temp, next, { flag: "wx" });
      await rename(temp, file.path);
    }
  }
  console.log("CHECK " + JSON.stringify({
    version,
    state: remove ? "removed" : apply ? "applied-on-disk" : files.every(f => f.state === "patched") ? "patched" : "candidate",
    action: remove ? "removed" : files.every(f => f.state === "patched") ? "keep" : "reapply",
    liveLoadVerified: false,
    files: Object.fromEntries(files.map(f => [f.rel, {
      state: remove ? "pristine" : apply || f.state === "patched" ? "patched" : "pristine",
      before: sha256(f.source),
      after: sha256(remove ? transform(f.source, f.flavor, true).source : f.change.source)
    }]))
  }));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
