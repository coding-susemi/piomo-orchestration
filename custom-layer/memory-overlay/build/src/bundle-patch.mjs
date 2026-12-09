import { createHash } from "node:crypto";

// Rebased memory-rollback-r1 delta for omo-ai 5.1.81 / senpi 2026.11.19-5.
// Source of the semantic delta: piomo-memory-rollback-5.1.60 (PR #10000 shape).
// Minified bindings re-derived from the pinned 5.1.81 bundle bytes:
//   FR=NoEffectiveChangesError, zR=DirtyRepoError, rF=StrandedGitLockError,
//   sq=MemorySecretError, EB=MemoryToolError, AB=undoBehindKeptLock.
export const UPSTREAM = Object.freeze({
  repository: "code-yeongyu/oh-my-openagent",
  pull: 10000,
  head: "4bec605458f7466eff0fae740db0d40c3486510c",
});
export const VERSION = Object.freeze({ omo: "5.1.81", senpi: "2026.11.19-5", revision: "memory-rollback-r1" });
export const PINS = Object.freeze({
  "omo.js": "4a685b45aea207760d9ee3e2ff668a3d39b3d29372ea76615ed4f5ae5d2305e5",
  "omo-memory-memfs.js": "cf5819257188edfff3c22d88721a7e89705b2fc48232871eab8af58035a9f8b4",
  "omo-memory-doctor.js": "5f999ee2ace4b4bb23c4803267e0f550b02ae9cbf2249bec2b18af6e005e801c",
});
export const COMPUTER_USE = "686d5b3e8343b4f6295b4b0249b730cf6e7368c8b54e258e5879d2c9b8d3bede";
export const TASK_BUNDLE = "20b052ca970054d4357c5923b087dcb8a0440cdf898945087201145958d0424a";

export class PatchRefused extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = "PatchRefused";
    this.code = code;
  }
}

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export function replaceOne(text, before, after, name) {
  const count = text.split(before).length - 1;
  if (count !== 1) throw new PatchRefused("anchor_mismatch", `${name} has ${count} matches`);
  return text.replace(before, () => after);
}

// Stock text, exactly as found in the 5.1.81 omo.js commitMemoryWrite catch.
export const STOCK_CATCH =
  'if(e instanceof FR)throw new EB(s??"made no effective changes",{cause:e});if(e instanceof sq)throw await t.restorePaths(d),new EB(e.message,{cause:e});if(e instanceof rF)return AB(t,d,e);throw e}';
export const PATCHED_CATCH =
  'if(e instanceof FR)throw new EB(s??"made no effective changes",{cause:e});if(e instanceof rF)return AB(t,d,e);if(e instanceof zR)throw e;await t.restorePaths(d);if(e instanceof sq)throw new EB(e.message,{cause:e});throw e}';

export function patchBundle(name, input) {
  const expected = PINS[name];
  if (!expected || sha256(input) !== expected) throw new PatchRefused("hash_mismatch", name);
  const source = input.toString("utf8");
  const newline = source.indexOf("\n");
  const header = /^\/\/ omo:([^:]+):([A-Za-z0-9_-]+)$/.exec(source.slice(0, newline));
  if (!header) throw new PatchRefused("header_mismatch", name);
  const originalBody = source.slice(newline + 1);
  if (createHash("sha256").update(originalBody).digest("base64url") !== header[2]) {
    throw new PatchRefused("body_digest_mismatch", name);
  }
  let body = originalBody;
  for (const prefix of [
    '["-c","core.quotePath=false","status","--porcelain","--untracked-files=all",',
    '["restore","--source=HEAD","--staged","--worktree","--",',
    '["rm","-q","--cached","--ignore-unmatch","--",',
    '["restore","--source=HEAD","--staged","--",',
    '["rm","-q","--cached","-f","--ignore-unmatch","--",',
    '["add","-A","--",',
  ]) {
    body = replaceOne(body, `this.git(${prefix}`, `this.git(["--literal-pathspecs",${prefix.slice(1)}`, `${name} ${prefix}`);
  }
  if (name === "omo.js") {
    body = replaceOne(body, STOCK_CATCH, PATCHED_CATCH, "commitMemoryWrite catch");
  }
  const notice = `// Locally modified: ${VERSION.revision} on omo-ai ${VERSION.omo}; managed update delta. See NOTICE.md.\n`;
  body = notice + body;
  const bodyHash = createHash("sha256").update(body).digest("base64url");
  const output = Buffer.from(`// omo:${header[1]}:${bodyHash}\n${body}`, "utf8");
  return Object.freeze({
    output,
    beforeSha256: expected,
    afterSha256: sha256(output),
    upstreamSourceFingerprint: header[1],
    bodyDigest: bodyHash,
  });
}
