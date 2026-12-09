import { readFile } from "node:fs/promises";
import { sha256, PatchError } from "./patch.mjs";

const qualification = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
const importAnchor = 'const HERE = path.dirname(fileURLToPath(import.meta.url));';
const normalizeAnchor = '      const normalized = [];\n';
const rowsAnchor = 'export function makeRows() {\n  return [\n';
const imports = 'import { classifyText as classifyF3PolicyText, transformText as transformF3PolicyText } from "./f3-process-policy-direct-wake/patch.mjs";\n\n';
const normalize = `      if (classifyF3PolicyText(text) === "patched") {
        text = transformF3PolicyText(text, "remove");
        normalized.push("f3-process-policy-direct-wake");
        const baseHash = sha256Buffer(Buffer.from(text));
        matched = expectedList.find((value) => value === baseHash) || null;
      }
`;
const row = `    {
      name: "f3-process-policy-direct-wake",
      kind: "candidate",
      hint: "local-commit",
      location: "custom-layer/f3-process-policy-direct-wake",
      repoPath: ORCH,
      sourcePaths: ["custom-layer/f3-process-policy-direct-wake"],
      sourceFiles: ["patch.mjs", "probe.mjs", "policy.mjs", "capsule.mjs", "observer-policy.mjs",
        "installer.mjs", "retirement.mjs", "candidate-gate.mjs", "qualification.json", "README.md"]
        .map((name) => \`\${HERE}/f3-process-policy-direct-wake/\${name}\`),
      installed: [],
      unverified: ["G1 candidate only; no installation or real observer acceptance"],
      manual: ["G2 through G5 require separate authorization; global incomplete is not candidate PASS"],
    },
`;
const ledgerRow = "| f3-process-policy-direct-wake | Candidate only, not installed or activated | `custom-layer/f3-process-policy-direct-wake/`; uncommitted G1 candidate | local-commit | Fixture-only exact apply/remove; G3 CLOSED | Strict candidate gate plus preserved full global verdict | No upstream publication or independent G2 review | Official no-delta source must pass full matrix and independent review |\n";
const updateRule = "\n## F3 process policy candidate (G1 only)\n\n`f3-process-policy-direct-wake` is not deployed. Preserve its exact inverse before older managed normalization; never change existing baseline constants. Keep candidate strict PASS separate from full global incomplete/exit3. New failures, changed neighbors or unknown evidence BLOCK. Reapply only exact qualified original; drift requires rederive. Retire only official source without our delta with the complete behavior/negative matrix and independent review. G2/G3/G4/G5 remain separately gated.\n";

function replaceOne(text, from, to) {
  if (text.split(from).length !== 2) throw new PatchError("management-anchor", "Management anchor is not unique");
  return text.replace(from, () => to);
}

export function managementDelta(name, text, direction = "apply") {
  const pin = qualification.management.files.find((file) => file.name === name);
  if (!pin || !["apply", "remove"].includes(direction)) throw new PatchError("management-input", "Unknown management delta");
  if (direction === "apply" && sha256(text) !== pin.sha256) {
    throw new PatchError("management-drift", "Existing dirty management bytes changed; never take them over");
  }
  let result = text;
  const applying = direction === "apply";
  switch (name) {
    case "check-patches.mjs":
      for (const [from, to] of [[importAnchor, imports + importAnchor],
        [normalizeAnchor, normalizeAnchor + normalize], [rowsAnchor, rowsAnchor + row]]) {
        result = replaceOne(result, applying ? from : to, applying ? to : from);
      }
      break;
    case "PATCHES.md": {
      const anchor = "| task-owned-work-reclaim-guard |";
      result = replaceOne(result, applying ? anchor : ledgerRow + anchor, applying ? ledgerRow + anchor : anchor);
      break;
    }
    case "UPDATE-RULES.ko.md":
      if (applying) result += updateRule;
      else if (result.endsWith(updateRule)) result = result.slice(0, -updateRule.length);
      else throw new PatchError("management-partial", "Exact update rule delta is absent");
      break;
    default:
      throw new PatchError("management-input", "Unknown management file");
  }
  if (!applying && sha256(result) !== pin.sha256) throw new PatchError("management-inverse", "Foreign changes prevent exact removal");
  return result;
}
