import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const VERSION = "5.1.60";
export const FILE = "plugin/extensions/omo-task.js";
export const BASELINE_SHA256 = "f6deddc72924134b7ddbae9fafdd4912cc79faf151c2921357a1a2c19d640441";
export const PREFIX = 'import{preparePolicy as __f3Prepare,policyArgs as __f3Args,policyEnvironment as __f3Environment,verifyPolicy as __f3Verify}from"./omo-task-runtime.mjs";\n';
export const EDITS = Object.freeze([
  {
    name: "adapter-policy-fields",
    before: "prompt:t.prompt,...void 0!==t.model",
    after: "prompt:t.prompt,...void 0!==t.agentType?{agentType:t.agentType}:{},...void 0!==t.instructions?{instructions:t.instructions}:{},...void 0!==t.toolAllowlist?{toolAllowlist:t.toolAllowlist}:{},...void 0!==t.toolDenylist?{toolDenylist:t.toolDenylist}:{},...void 0!==t.model",
  },
  {
    name: "prepare-before-spawn",
    before: "await this.modelAdmission(t);let n,r=this.buildSpawn(t)",
    after: "t=await __f3Prepare(t);await this.modelAdmission(t);let n,r=this.buildSpawn(t)",
  },
  {
    name: "receipt-before-prompt",
    before: "await this.applyFallbackChain(o,t),n=",
    after: "await this.applyFallbackChain(o,t),await __f3Verify(o,t),n=",
  },
  {
    name: "existing-cli-policy",
    before: 'return void 0!==r&&t.push("--thinking",r),t}function nE',
    after: 'return void 0!==r&&t.push("--thinking",r),__f3Args(e,t)}function nE',
  },
  {
    name: "child-private-policy-environment",
    before: "return{env:n,spec:r===e.extensions?e:{...e,extensions:r}}}function oE",
    after: "return{env:__f3Environment(e,n),spec:r===e.extensions?e:{...e,extensions:r}}}function oE",
  },
]);

export class PatchError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "PatchError";
    this.kind = kind;
  }
}

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export function transformText(text, direction = "apply") {
  if (direction !== "apply" && direction !== "remove") {
    throw new PatchError("argument", "Expected apply or remove");
  }
  const applying = direction === "apply";
  let result = text;
  if (applying && sha256(text) !== BASELINE_SHA256) {
    throw new PatchError("source-drift", "Whole original source hash differs");
  }
  if (!applying) {
    if (!result.startsWith(PREFIX)) throw new PatchError("partial", "Policy import is absent");
    result = result.slice(PREFIX.length);
  }
  for (const edit of EDITS) {
    const from = applying ? edit.before : edit.after;
    const to = applying ? edit.after : edit.before;
    if (result.split(from).length !== 2 || result.replace(from, "").includes(to)) {
      throw new PatchError("anchor", `Nonunique or mixed anchor: ${edit.name}`);
    }
    result = result.replace(from, () => to);
  }
  if (!applying && sha256(result) !== BASELINE_SHA256) {
    throw new PatchError("inverse-drift", "Exact inverse does not restore the original bytes");
  }
  return applying ? PREFIX + result : result;
}

export function classifyText(text) {
  if (sha256(text) === BASELINE_SHA256) return "pristine";
  try {
    transformText(text, "remove");
    return "patched";
  } catch (error) {
    if (!(error instanceof PatchError)) throw error;
    return "needs-review";
  }
}

export async function checkTree(root) {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const source = await readFile(join(root, FILE), "utf8");
  return {
    root,
    version: manifest.version,
    sourceSha256: sha256(source),
    state: manifest.version === VERSION ? classifyText(source) : "needs-review",
  };
}
