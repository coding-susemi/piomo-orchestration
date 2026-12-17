import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const OVERLAY_CLI = fileURLToPath(new URL("../overlay.mjs", import.meta.url))
const P_WT_DEFAULT = "C:/Users/USER/orca/projects/piomo-primary-agents-wt/three-role-atlas"
const P_MAIN_FALLBACK = "C:/Users/USER/orca/projects/piomo-primary-agents"
const EXPECTED_EXECUTION_PLAN_SHA256 = "0904ee127929db475f66733080b556a2c1b92d79375f2160022b94282e357e56"
const EXPECTED_PLAN_BUNDLE_SHA256 = "4baac93082868e7999b4645a7263bed37e0b52ff46de4146a74c1c3081af92fe"

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const primaryRoot = () => process.env.PIOMO_PRIMARY_AGENTS_ROOT ?? (existsSync(P_WT_DEFAULT) ? P_WT_DEFAULT : P_MAIN_FALLBACK)
const runNode = (script, args, cwd) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", timeout: 20000 })

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "ulw-rubric-validator-test-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function buildSkills(sandbox) {
  const outDir = join(sandbox, "built")
  const build = runNode(OVERLAY_CLI, ["--build", outDir, "--json"])
  assert.equal(build.status, 0, build.stderr)
  const scriptsDir = join(outDir, "ulw-plan", "scripts")
  return {
    scriptsDir,
    validatorCli: join(scriptsDir, "validate-execution-lead.mjs"),
    guardCli: join(scriptsDir, "plan-size-guard.mjs"),
    templatesModPath: join(scriptsDir, "plan-templates.mjs"),
    bundleModPath: join(scriptsDir, "plan-bundle.mjs"),
  }
}

function makePlanText({ lead, rationale, extraTodos = "" }) {
  const headerLines = [
    lead === undefined ? null : `Execution lead: ${lead}`,
    rationale === undefined ? null : `Execution rationale: ${rationale}`,
  ].filter(Boolean)
  return [
    "# demo-plan - Work Plan",
    "",
    "## TL;DR (For humans)",
    "**What you'll get:** Sample deliverable.",
    "---",
    "> TL;DR (machine): Medium, Low risk, sample deliverables",
    ...headerLines,
    "",
    "## Scope",
    "- Sample item",
    "",
    "## Todos",
    "- [ ] 1. First task",
    "  References: sample.mjs:1",
    extraTodos,
    "## Final verification wave",
    "- [ ] F1. Plan compliance audit",
    "",
  ].join("\n")
}

function writeSplitPlan(plansDir, slug, opts) {
  const planPath = join(plansDir, `${slug}.md`)
  const extraTodos = `\n  ${"가".repeat(8500)}\n\n- [ ] 2. Second task\n  ${"나".repeat(8500)}\n`
  writeFileSync(planPath, makePlanText({ ...opts, extraTodos }), "utf8")
  const split = runNode(opts.guardCli, [planPath, "--split", "--json"])
  assert.equal(split.status, 0, split.stderr)
  return planPath
}

test("built execution-plan.mjs and plan-bundle.mjs match P_WT canonical raw bytes and SHA-256", (t) => {
  const { scriptsDir } = buildSkills(makeSandbox(t))
  const primaryCore = join(primaryRoot(), "src", "core")
  for (const [name, expected] of [
    ["execution-plan.mjs", EXPECTED_EXECUTION_PLAN_SHA256],
    ["plan-bundle.mjs", EXPECTED_PLAN_BUNDLE_SHA256],
  ]) {
    const built = readFileSync(join(scriptsDir, name))
    const canonical = readFileSync(join(primaryCore, name))
    assert.equal(built.equals(canonical), true, `${name} bytes differ from P_WT/src/core/`)
    assert.equal(sha256(built), expected)
    assert.equal(sha256(canonical), expected)
  }
})

test("validate-execution-lead.mjs accepts valid single and split plans for all three leads", (t) => {
  const sandbox = makeSandbox(t)
  const { validatorCli, guardCli } = buildSkills(sandbox)
  const plansDir = join(sandbox, "ws", ".omo", "plans")
  mkdirSync(plansDir, { recursive: true })

  for (const [lead, rationale] of [
    ["sisyphus", "Balanced multi-file delivery with standard orchestration."],
    ["hephaestus", "Deep low-level native debugging with coupled verification."],
    ["atlas", "XL multi-wave autonomous execution across independent repos."],
  ]) {
    const singlePath = join(plansDir, `single-${lead}.md`)
    writeFileSync(singlePath, makePlanText({ lead, rationale }), "utf8")
    const sGuard = JSON.parse(runNode(guardCli, [singlePath, "--check", "--json"]).stdout)
    const sRes = runNode(validatorCli, [singlePath, "--json"])
    assert.equal(sRes.status, 0, sRes.stderr || sRes.stdout)
    assert.deepEqual(JSON.parse(sRes.stdout), {
      ok: true,
      lead,
      rationale,
      sha256: sGuard.sha256,
      split: false,
      files: [`single-${lead}.md`],
      bytes: readFileSync(singlePath).length,
    })

    const splitPath = writeSplitPlan(plansDir, `split-${lead}`, { lead, rationale, guardCli })
    const pGuard = JSON.parse(runNode(guardCli, [splitPath, "--check", "--json"]).stdout)
    const pRes = runNode(validatorCli, [splitPath, "--json"])
    assert.equal(pRes.status, 0, pRes.stderr || pRes.stdout)
    const pJson = JSON.parse(pRes.stdout)
    assert.equal(pJson.ok, true)
    assert.equal(pJson.lead, lead)
    assert.equal(pJson.rationale, rationale)
    assert.equal(pJson.split, true)
    assert.equal(pJson.sha256, pGuard.sha256)
    assert.ok(pJson.files.length >= 3)
    assert.ok(pJson.bytes > 45000)
  }
})

test("validate-execution-lead.mjs rejects invalid leads, placeholders, phase members, oversize, drift, links, and index/source mismatch", async (t) => {
  const sandbox = makeSandbox(t)
  const { validatorCli, guardCli, templatesModPath, bundleModPath } = buildSkills(sandbox)
  const plansDir = join(sandbox, "ws", ".omo", "plans")
  mkdirSync(plansDir, { recursive: true })
  const expectFail = (args, expectedCode) => {
    const res = runNode(validatorCli, [...args, "--json"])
    assert.equal(res.status, 1, `expected exit 1 for ${args.join(" ")}`)
    const body = JSON.parse(res.stdout)
    assert.equal(body.ok, false)
    assert.equal(body.code, expectedCode)
  }

  expectFail([], "INVALID_ARGS")
  expectFail([join(plansDir, "does-not-exist.md")], "MISSING")

  for (const [name, lead, rationale, code] of [
    ["placeholder-angle", "atlas", "<fill>", "rationale-placeholder"],
    ["literal-role-atlas", "atlas", "atlas", "rationale-placeholder"],
    ["literal-role-union", "sisyphus", "sisyphus|hephaestus|atlas", "rationale-placeholder"],
    ["invalid-lead-prometheus", "prometheus", "Planner cannot execute", "lead-invalid"],
    ["missing-lead", undefined, undefined, "lead-missing"],
  ]) {
    const p = join(plansDir, `${name}.md`)
    writeFileSync(p, makePlanText({ lead, rationale }), "utf8")
    expectFail([p], code)
  }

  const splitRoot = writeSplitPlan(plansDir, "phase-reject", { lead: "atlas", rationale: "Valid rationale.", guardCli })
  const realPhase1 = join(plansDir, "phase-reject-phase1.md")
  const standalonePhase1 = join(plansDir, "standalone-phase1.md")
  writeFileSync(standalonePhase1, makePlanText({ lead: "atlas", rationale: "Valid rationale." }), "utf8")
  expectFail([realPhase1], "PHASE_NOT_ROOT")
  expectFail([standalonePhase1], "PHASE_NOT_ROOT")

  const oversizePath = join(plansDir, "oversize.md")
  const base = makePlanText({ lead: "hephaestus", rationale: "Oversized single plan test." })
  writeFileSync(oversizePath, base + "x".repeat(45001 - Buffer.byteLength(base)), "utf8")
  expectFail([oversizePath], "TOO_LARGE")

  const memberBytes = Buffer.from(readFileSync(realPhase1))
  memberBytes[memberBytes.length - 1] ^= 0x01
  writeFileSync(realPhase1, memberBytes)
  expectFail([splitRoot], "MANIFEST_DRIFT")

  const dirAsPlan = join(plansDir, "dir-plan.md")
  mkdirSync(dirAsPlan)
  expectFail([dirAsPlan], "NOT_REGULAR")

  const regularValid = join(plansDir, "valid-source.md")
  writeFileSync(regularValid, makePlanText({ lead: "sisyphus", rationale: "Regular file." }), "utf8")
  const hardlinkPath = join(plansDir, "hardlinked.md")
  linkSync(regularValid, hardlinkPath)
  expectFail([hardlinkPath], "NOT_REGULAR")

  const symlinkPath = join(plansDir, "symlinked.md")
  try {
    symlinkSync(regularValid, symlinkPath, "file")
  } catch (err) {
    if (err?.code === "EPERM") symlinkSync(dirAsPlan, symlinkPath, "junction")
    else throw err
  }
  expectFail([symlinkPath], "NOT_REGULAR")

  const { buildPhaseHeader, buildPhaseMapSection } = await import(pathToFileURL(templatesModPath).href)
  const { manifestPath } = await import(pathToFileURL(bundleModPath).href)
  const stem = "lead-mismatch"
  const mismatchRoot = join(plansDir, `${stem}.md`)
  const mismatchPhase1 = join(plansDir, `${stem}-phase1.md`)
  const prefixNoBlank =
    "# mismatch\n\n## TL;DR (For humans)\n> TL;DR (machine): test\nExecution lead: atlas\nExecution rationale: index-only\n"
  const phaseBody = " plus-phase-tail\n\n## Scope\n- item\n"
  const phaseBytes = Buffer.from(buildPhaseHeader(stem, 1, [`${stem}-phase1.md`]) + phaseBody, "utf8")
  const source = Buffer.concat([Buffer.from(prefixNoBlank.slice(0, -1), "utf8"), Buffer.from(phaseBody, "utf8")])
  writeFileSync(mismatchRoot, prefixNoBlank + buildPhaseMapSection([`${stem}-phase1.md`]), "utf8")
  writeFileSync(mismatchPhase1, phaseBytes)
  writeFileSync(
    manifestPath(mismatchRoot),
    JSON.stringify({
      version: 1,
      root: `${stem}.md`,
      sourceSha256: sha256(source),
      files: [{ path: `${stem}-phase1.md`, bytes: phaseBytes.length, sha256: sha256(phaseBytes) }],
    }),
    "utf8",
  )
  expectFail([mismatchRoot], "LEAD_MISMATCH")
})

test("plan-templates.mjs preserves bundle exports and renders lead placeholders that fail until filled", async (t) => {
  const sandbox = makeSandbox(t)
  const { validatorCli, templatesModPath } = buildSkills(sandbox)
  const templates = await import(pathToFileURL(templatesModPath).href)

  assert.match(templates.buildPhaseHeader("demo", 1, ["demo-phase1.md"]), /plan-bundle: demo phase 1 of 1/)
  assert.match(templates.buildPhaseMapSection(["demo-phase1.md"]), /plan-phases:begin/)

  const planPath = join(sandbox, "skeleton-plan.md")
  const skeleton = templates.buildPlanSkeleton("skeleton-plan", "clear")
  writeFileSync(planPath, skeleton, "utf8")
  assert.equal(JSON.parse(runNode(validatorCli, [planPath, "--json"]).stdout).code, "lead-invalid")

  const leadOnly = skeleton.replace("<sisyphus|hephaestus|atlas>", "atlas")
  writeFileSync(planPath, leadOnly, "utf8")
  assert.equal(JSON.parse(runNode(validatorCli, [planPath, "--json"]).stdout).code, "rationale-placeholder")

  const filled = leadOnly.replace("<one-line justification>", "Multi-wave autonomous rollout across independent repos.")
  writeFileSync(planPath, filled, "utf8")
  const validRes = runNode(validatorCli, [planPath, "--json"])
  assert.equal(validRes.status, 0, validRes.stderr || validRes.stdout)
  assert.equal(JSON.parse(validRes.stdout).lead, "atlas")
})
