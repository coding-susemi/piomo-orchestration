import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// The host decides its own plan-review admission first (5.1.107) and its own
// plan-review prompt contract second; the managed delta runs only after those
// decisions and before the spawn result leaves `Fw`.  The host's own deny is
// returned before either managed hook, so a stock denial never gets overwritten
// by a PRC force and never leaves a candidate reservation behind.
export const ANCHOR = 'return"deny"===a?.kind?{kind:"deny",message:a.message}:"prompt"===a?.kind?';
export const DENY_GUARD = "if('deny'===a?.kind)return{kind:'deny',message:a.message};";
export const WRAPPER = `${DENY_GUARD}let __prc=__prcGate(e,t,n,r);if(__prc)return __prc;let __prcH=__prcHandoff(e,t,n,r);if(__prcH)return{kind:\"force\",prompt:__prcH};`;

/** The deny guard is a defensive ordering invariant, not a comment. */
export function assertDenyPrecedence(patchedText) {
  const denyAt = patchedText.indexOf(DENY_GUARD);
  const gateAt = patchedText.indexOf("__prcGate(");
  if (denyAt < 0) throw new Error("DENY_GUARD_MISSING");
  if (gateAt < 0) throw new Error("PRC_GATE_MISSING");
  if (gateAt < denyAt) throw new Error("DENY_ORDER_INVALID");
  return true;
}

export function patchHost(hostText, extensionPath) {
  if (hostText.includes("__prcGate")) throw new Error("ALREADY_PATCHED");
  const anchorCount = hostText.split(ANCHOR).length - 1;
  if (anchorCount !== 1) throw new Error(`ANCHOR_COUNT ${anchorCount}`);
  const extensionUrl = pathToFileURL(resolve(extensionPath)).href;
  const importLine = `import{gate as __prcGate,handoff as __prcHandoff}from${JSON.stringify(extensionUrl)};`;
  const lines = hostText.split("\n");
  const shebang = lines[0]?.startsWith("#!") ? `${lines.shift()}\n` : "";
  const body = lines.join("\n").replace(ANCHOR, `${WRAPPER}${ANCHOR}`);
  const patched = `${shebang}${importLine}\n${body}`;
  assertDenyPrecedence(patched);
  return patched;
}

export function writePatchedHost({ hostPath, extensionPath, outPath }) {
  const patched = patchHost(readFileSync(hostPath, "utf8"), extensionPath);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, patched, "utf8");
  return { outPath, anchor: ANCHOR, wrapper: WRAPPER };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const value = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const hostPath = value("--host");
  const extensionPath = value("--extension");
  const outPath = value("--out");
  if (!hostPath || !extensionPath || !outPath) {
    console.error("Use --host <omo-task.js> --extension <extension.mjs> --out <patched.js>");
    process.exitCode = 2;
  } else {
    try {
      const result = writePatchedHost({ hostPath, extensionPath, outPath });
      console.log(JSON.stringify(result));
    } catch (error) {
      console.error(`PATCH_FAILED ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}
