import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const OVERLAY_CLI = fileURLToPath(new URL("../overlay.mjs", import.meta.url))
const OVERLAY_ROOT = fileURLToPath(new URL("..", import.meta.url))
const PURE_LOC_LIMIT = 250

const NEW_SCRIPTS = [
  "deltas/ulw-plan/scripts/ambiguity.mjs",
  "deltas/ulw-plan/scripts/seed-ac.mjs",
  "deltas/ulw-plan/scripts/seed-approval.mjs",
  "deltas/ulw-plan/scripts/seed-contract.mjs",
  "deltas/ulw-plan/scripts/seed-draft.mjs",
  "deltas/ulw-plan/scripts/seed-files.mjs",
  "deltas/ulw-plan/scripts/seed-json.mjs",
  "deltas/ulw-plan/scripts/seed-schema.mjs",
  "deltas/ulw-plan/scripts/seed-state.mjs",
  "deltas/ulw-plan/scripts/seed-yaml.mjs",
  "deltas/ulw-plan/scripts/seed.mjs",
  "retire-jsonc.mjs",
  "retire-legacy-ouroboros.mjs",
]

// Canonical raw bytes of P (piomo-primary-agents) src/core, as pinned by rubric-and-validator.test.mjs.
const EXPECTED_PARITY_SHA256 = {
  "execution-plan.mjs": "0904ee127929db475f66733080b556a2c1b92d79375f2160022b94282e357e56",
  "plan-bundle.mjs": "4baac93082868e7999b4645a7263bed37e0b52ff46de4146a74c1c3081af92fe",
}

// Pure LOC = non-blank lines that are not comment-only (// line comments or /* ... */ blocks).
function stripCommentOnlyLines(source) {
  const kept = []
  let inBlock = false
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (inBlock) {
      if (trimmed.includes("*/")) inBlock = false
      continue
    }
    if (trimmed.startsWith("/*")) {
      const end = trimmed.indexOf("*/")
      if (end === -1) {
        inBlock = true
        continue
      }
      const rest = trimmed.slice(end + 2).trim()
      if (rest && !rest.startsWith("//")) kept.push(rest)
      continue
    }
    if (trimmed.length === 0 || trimmed.startsWith("//")) continue
    kept.push(line)
  }
  return kept.join("\n")
}

export function countPureLoc(source) {
  return stripCommentOnlyLines(source).split("\n").filter((line) => line.trim().length > 0).length
}

function importSpecifiers(source) {
  const code = stripCommentOnlyLines(source)
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /(?:^|\n)\s*import\s+["']([^"']+)["']/g,
  ]
  const specs = []
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) specs.push(match[1])
  }
  return specs
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

function runNode(scriptPath, args, cwd) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30000,
  })
}

function buildOverlay(t) {
  const sandbox = mkdtempSync(join(tmpdir(), "ulw-loc-parity-test-"))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const outDir = join(sandbox, "built")
  const build = runNode(OVERLAY_CLI, ["--build", outDir, "--json"])
  assert.equal(build.status, 0, build.stderr)
  return outDir
}

test("all 13 new scripts stay within 250 pure LOC and use only node: or local imports", () => {
  assert.equal(NEW_SCRIPTS.length, 13)
  for (const rel of NEW_SCRIPTS) {
    const source = readFileSync(join(OVERLAY_ROOT, rel), "utf8")
    const loc = countPureLoc(source)
    assert.ok(loc <= PURE_LOC_LIMIT, `${rel}: ${loc} pure LOC exceeds ${PURE_LOC_LIMIT}`)
    for (const spec of importSpecifiers(source)) {
      assert.match(
        spec,
        /^(?:node:|\.{1,2}\/|\/|file:)/,
        `${rel}: external import "${spec}" is not allowed`,
      )
    }
  }
})

test("pure LOC guard counts code lines and rejects a 251-line fixture while accepting 250", (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "ulw-loc-fixture-"))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const comments = "// leading comment\n\n/* block\ncomment */\n"
  const codeLines = (count) => Array.from({ length: count }, (_, i) => `export const v${i} = ${i}`).join("\n") + "\n"

  assert.equal(countPureLoc(comments), 0)
  const fixture250 = join(sandbox, "fixture-250.mjs")
  const fixture251 = join(sandbox, "fixture-251.mjs")
  writeFileSync(fixture250, comments + codeLines(250), "utf8")
  writeFileSync(fixture251, comments + codeLines(251), "utf8")

  const loc250 = countPureLoc(readFileSync(fixture250, "utf8"))
  assert.equal(loc250, 250)
  assert.ok(loc250 <= PURE_LOC_LIMIT, "250 pure LOC fixture must be accepted")
  const loc251 = countPureLoc(readFileSync(fixture251, "utf8"))
  assert.equal(loc251, 251)
  assert.ok(loc251 > PURE_LOC_LIMIT, "251 pure LOC fixture must be rejected")
})

test("built execution-plan.mjs and plan-bundle.mjs retain canonical P SHA-256 parity constants", (t) => {
  const scriptsDir = join(buildOverlay(t), "ulw-plan", "scripts")
  for (const [name, expected] of Object.entries(EXPECTED_PARITY_SHA256)) {
    const built = readFileSync(join(scriptsDir, name))
    assert.equal(sha256(built), expected, `${name} drifted from canonical P SHA-256`)
  }
})

test("built plan-size-guard.test.mjs passes under --test-isolation=none", (t) => {
  const builtTest = join(buildOverlay(t), "ulw-plan", "scripts", "plan-size-guard.test.mjs")
  const suite = spawnSync(process.execPath, ["--test", "--test-isolation=none", builtTest], {
    encoding: "utf8",
    timeout: 30000,
  })
  assert.equal(suite.status, 0, `${suite.stdout}\n${suite.stderr}`)
})
