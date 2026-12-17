import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const OVERLAY_CLI = fileURLToPath(new URL("../overlay.mjs", import.meta.url))
const MANIFEST = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"))
const S135 = MANIFEST.defaultSources[0]
const EXPECTED_PLAN_FILES = [
  "SKILL.md",
  "references/full-workflow.md",
  "references/intent-clear.md",
  "references/intent-unclear.md",
  "references/pre-convergence.md",
  "references/seed-contract.md",
  "references/stance-calibration.md",
  "scripts/ambiguity.mjs",
  "scripts/execution-plan.mjs",
  "scripts/plan-bundle.mjs",
  "scripts/plan-size-guard.mjs",
  "scripts/plan-size-guard.test.mjs",
  "scripts/plan-templates.mjs",
  "scripts/scaffold-plan.mjs",
  "scripts/seed-ac.mjs",
  "scripts/seed-approval.mjs",
  "scripts/seed-contract.mjs",
  "scripts/seed-draft.mjs",
  "scripts/seed-files.mjs",
  "scripts/seed-json.mjs",
  "scripts/seed-schema.mjs",
  "scripts/seed-state.mjs",
  "scripts/seed-yaml.mjs",
  "scripts/seed.mjs",
  "scripts/validate-execution-lead.mjs",
]
const EXPECTED_EXECUTE_FILES = ["SKILL.md"]

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "ulw-overlay-test-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function runNode(scriptPath, args, { cwd } = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 20000,
  })
}

function flipLastByte(filePath) {
  const bytes = Buffer.from(readFileSync(filePath))
  bytes[bytes.length - 1] ^= 0x01
  writeFileSync(filePath, bytes)
}

test("overlay --build produces working ulw-plan scripts and passes plan-size-guard suite", (t) => {
  const sandbox = makeSandbox(t)
  const outDir = join(sandbox, "built")
  const build = runNode(OVERLAY_CLI, ["--build", outDir, "--json"])
  assert.equal(build.status, 0, build.stderr)
  const summary = JSON.parse(build.stdout)
  assert.deepEqual(
    summary.skills.map((s) => s.skill),
    ["ulw-plan", "ulw-execute"],
  )
  assert.equal(summary.skills[0].fileCount, 25)
  assert.equal(summary.skills[1].fileCount, 1)
  assert.deepEqual(Object.keys(summary.skills[0].files).sort(), EXPECTED_PLAN_FILES)
  assert.deepEqual(Object.keys(summary.skills[1].files).sort(), EXPECTED_EXECUTE_FILES)

  const guardCli = join(outDir, "ulw-plan", "scripts", "plan-size-guard.mjs")
  const help = runNode(guardCli, ["--help"])
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /^Usage: plan-size-guard\.mjs/)

  const builtTest = join(outDir, "ulw-plan", "scripts", "plan-size-guard.test.mjs")
  const suite = spawnSync(process.execPath, ["--test", "--test-isolation=none", builtTest], {
    encoding: "utf8",
    timeout: 20000,
  })
  assert.equal(suite.status, 0, `${suite.stdout}\n${suite.stderr}`)

  // Exercise --split, --check, edit, drift detection, and --reseal end to end.
  const plansDir = join(sandbox, "ws", ".omo", "plans")
  mkdirSync(plansDir, { recursive: true })
  const planPath = join(plansDir, "reseal-demo.md")
  const original = Buffer.from(
    `# Plan\n\n## Scope\n\n## Todos\n\n- [ ] 1. First\n  ${"가".repeat(8500)}\n\n- [ ] 2. Second\n  ${"나".repeat(8500)}\n`,
  )
  writeFileSync(planPath, original)
  const split = runNode(guardCli, [planPath, "--split"])
  assert.equal(split.status, 0, split.stderr)
  const phase1 = join(plansDir, "reseal-demo-phase1.md")
  writeFileSync(phase1, readFileSync(phase1, "utf8").replace("- [ ] 1. First", "- [x] 1. First"))
  assert.equal(runNode(guardCli, [planPath, "--check"]).status, 1)
  const reseal = runNode(guardCli, [planPath, "--reseal"])
  assert.equal(reseal.status, 0, reseal.stderr)
  assert.equal(runNode(guardCli, [planPath, "--check"]).status, 0)
})

test("repaired scaffold-plan.mjs creates fresh plan, no-ops on split index, and refuses foreign file", async (t) => {
  const sandbox = makeSandbox(t)
  const outDir = join(sandbox, "built")
  assert.equal(runNode(OVERLAY_CLI, ["--build", outDir]).status, 0)

  const scaffoldCli = join(outDir, "ulw-plan", "scripts", "scaffold-plan.mjs")
  const guardCli = join(outDir, "ulw-plan", "scripts", "plan-size-guard.mjs")
  const ws = join(sandbox, "ws")
  mkdirSync(ws, { recursive: true })

  const fresh = runNode(scaffoldCli, ["alpha-plan", "--clear"], { cwd: ws })
  assert.equal(fresh.status, 0, fresh.stderr)
  assert.match(fresh.stdout, /created: \.omo[/\\]plans[/\\]alpha-plan\.md/)

  // Grow the scaffolded plan past 45KB and split it with plan-size-guard.mjs.
  const planPath = join(ws, ".omo", "plans", "alpha-plan.md")
  const expanded = readFileSync(planPath, "utf8").replace(
    "- [ ] 1. <title>",
    `- [ ] 1. First\n  ${"가".repeat(8500)}\n\n- [ ] 2. Second\n  ${"나".repeat(8500)}`,
  )
  writeFileSync(planPath, expanded, "utf8")
  const split = runNode(guardCli, [planPath, "--split"])
  assert.equal(split.status, 0, split.stderr)
  const splitIndexBefore = readFileSync(planPath, "utf8")

  // Re-running scaffold-plan.mjs on the split index must be a safe no-op.
  const rerun = runNode(scaffoldCli, ["alpha-plan", "--clear"], { cwd: ws })
  assert.equal(rerun.status, 0, rerun.stderr)
  assert.match(rerun.stdout, /exists: \.omo[/\\]plans[/\\]alpha-plan\.md/)
  assert.equal(readFileSync(planPath, "utf8"), splitIndexBefore)

  // Verify 1-arg backward compatibility of isUlwArtifact on split index and non-artifact.
  const scaffoldMod = await import(pathToFileURL(scaffoldCli).href)
  assert.equal(scaffoldMod.isUlwArtifact(splitIndexBefore), true)
  assert.equal(scaffoldMod.isUlwArtifact("# Foreign notes\nDo not touch.\n"), false)

  // Non-artifact file under .omo/plans/foreign.md must still be refused.
  const foreignPath = join(ws, ".omo", "plans", "foreign.md")
  const foreignContent = "# Foreign notes\nDo not overwrite this file.\n"
  writeFileSync(foreignPath, foreignContent, "utf8")
  const refused = runNode(scaffoldCli, ["foreign"], { cwd: ws })
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /not a ulw-plan artifact/)
  assert.equal(readFileSync(foreignPath, "utf8"), foreignContent)
})

test("overlay --build refuses 1-byte tampered baseline source with zero writes", (t) => {
  const sandbox = makeSandbox(t)
  const tamperedSource = join(sandbox, "tampered-source")
  cpSync(join(S135, "ulw-plan"), join(tamperedSource, "ulw-plan"), { recursive: true })
  cpSync(join(S135, "ulw-execute"), join(tamperedSource, "ulw-execute"), { recursive: true })
  flipLastByte(join(tamperedSource, "ulw-plan", "SKILL.md"))

  const outDir = join(sandbox, "never-created")
  const res = runNode(OVERLAY_CLI, ["--build", outDir, "--source", tamperedSource])
  assert.equal(res.status, 1)
  assert.match(res.stderr, /Baseline SHA-256 mismatch for ulw-plan\/SKILL\.md/)
  assert.equal(existsSync(outDir), false)
})

test("overlay --apply --dry-run, --apply, --check, drift detection, and --rollback lifecycle", (t) => {
  const sandbox = makeSandbox(t)
  const targetDir = join(sandbox, "target-skills")

  // Dry run prints planned hashes and writes nothing.
  const dryRun = runNode(OVERLAY_CLI, ["--apply", "--target", targetDir, "--dry-run"])
  assert.equal(dryRun.status, 0, dryRun.stderr)
  assert.match(dryRun.stdout, /\[dry-run\] create ulw-plan/)
  assert.match(dryRun.stdout, /\[dry-run\] create ulw-execute/)
  assert.equal(existsSync(targetDir), false)

  // Real apply writes both skills and ownership receipts, and --check passes.
  const applied = runNode(OVERLAY_CLI, ["--apply", "--target", targetDir])
  assert.equal(applied.status, 0, applied.stderr)
  assert.equal(existsSync(join(targetDir, "ulw-plan", MANIFEST.receiptFile)), true)
  assert.equal(existsSync(join(targetDir, "ulw-execute", MANIFEST.receiptFile)), true)
  const checkPass = runNode(OVERLAY_CLI, ["--check", "--target", targetDir])
  assert.equal(checkPass.status, 0, checkPass.stderr)

  // Re-apply over owned directory succeeds as an update.
  const reapply = runNode(OVERLAY_CLI, ["--apply", "--target", targetDir])
  assert.equal(reapply.status, 0, reapply.stderr)
  assert.match(reapply.stdout, /update ulw-plan/)

  // 1-byte drift + extra file are caught by --check, and tampered file is refused by --rollback.
  const targetSkillMd = join(targetDir, "ulw-execute", "SKILL.md")
  const originalSkillMd = readFileSync(targetSkillMd)
  flipLastByte(targetSkillMd)
  const strayFile = join(targetDir, "ulw-plan", "stray.txt")
  writeFileSync(strayFile, "unexpected")

  const checkFail = runNode(OVERLAY_CLI, ["--check", "--target", targetDir])
  assert.equal(checkFail.status, 1)
  assert.match(checkFail.stderr, /drifted: ulw-execute\/SKILL\.md/)
  assert.match(checkFail.stderr, /extra: ulw-plan\/stray\.txt/)

  const rollbackRefused = runNode(OVERLAY_CLI, ["--rollback", "--target", targetDir])
  assert.equal(rollbackRefused.status, 1)
  assert.match(rollbackRefused.stderr, /Refused rollback/)
  assert.equal(existsSync(join(targetDir, "ulw-plan")), true)
  assert.equal(existsSync(join(targetDir, "ulw-execute")), true)

  // Restoring exact postimage allows clean --rollback.
  writeFileSync(targetSkillMd, originalSkillMd)
  rmSync(strayFile)
  const rollbackOk = runNode(OVERLAY_CLI, ["--rollback", "--target", targetDir])
  assert.equal(rollbackOk.status, 0, rollbackOk.stderr)
  assert.equal(existsSync(join(targetDir, "ulw-plan")), false)
  assert.equal(existsSync(join(targetDir, "ulw-execute")), false)
})

test("overlay --apply refuses unowned pre-existing target directory with zero writes", (t) => {
  const sandbox = makeSandbox(t)
  const targetDir = join(sandbox, "target-skills")
  const unownedPlan = join(targetDir, "ulw-plan")
  mkdirSync(unownedPlan, { recursive: true })
  const foreignFile = join(unownedPlan, "SKILL.md")
  writeFileSync(foreignFile, "hand-crafted skill\n", "utf8")

  const res = runNode(OVERLAY_CLI, ["--apply", "--target", targetDir])
  assert.equal(res.status, 1)
  assert.match(res.stderr, /not owned by ulw-three-role-skills/)
  assert.equal(readFileSync(foreignFile, "utf8"), "hand-crafted skill\n")
  assert.equal(existsSync(join(targetDir, "ulw-execute")), false)
})

test("overlay --only scopes build, apply, check, and rollback to a single skill", (t) => {
  const sandbox = makeSandbox(t)
  const targetDir = join(sandbox, "target-only")

  assert.equal(runNode(OVERLAY_CLI, ["--apply", "--target", targetDir, "--only", "ulw-execute"]).status, 0)
  assert.equal(existsSync(join(targetDir, "ulw-execute")), true)
  assert.equal(existsSync(join(targetDir, "ulw-plan")), false)
  assert.equal(runNode(OVERLAY_CLI, ["--check", "--target", targetDir, "--only", "ulw-execute"]).status, 0)
  assert.equal(runNode(OVERLAY_CLI, ["--check", "--target", targetDir, "--only", "ulw-plan"]).status, 1)

  assert.equal(runNode(OVERLAY_CLI, ["--apply", "--target", targetDir, "--only", "ulw-plan"]).status, 0)
  assert.equal(runNode(OVERLAY_CLI, ["--check", "--target", targetDir]).status, 0)

  assert.equal(runNode(OVERLAY_CLI, ["--rollback", "--target", targetDir, "--only", "ulw-plan"]).status, 0)
  assert.equal(existsSync(join(targetDir, "ulw-plan")), false)
  assert.equal(existsSync(join(targetDir, "ulw-execute")), true)
  assert.equal(runNode(OVERLAY_CLI, ["--rollback", "--target", targetDir, "--only", "ulw-execute"]).status, 0)
  assert.equal(existsSync(join(targetDir, "ulw-execute")), false)
})

test("overlay --rollback refuses unmanaged Object.prototype-named files (constructor, toString) and preserves exact bytes", (t) => {
  const sandbox = makeSandbox(t)
  const targetDir = join(sandbox, "target-proto")

  const applied = runNode(OVERLAY_CLI, ["--apply", "--target", targetDir])
  assert.equal(applied.status, 0, applied.stderr)

  const constructorPath = join(targetDir, "ulw-plan", "constructor")
  const constructorBytes = Buffer.from([0x75, 0x73, 0x65, 0x72, 0x2d, 0x64, 0x61, 0x74, 0x61, 0x00, 0xff, 0x0a])
  writeFileSync(constructorPath, constructorBytes)

  const checkConstructor = runNode(OVERLAY_CLI, ["--check", "--target", targetDir])
  assert.equal(checkConstructor.status, 1)
  assert.match(checkConstructor.stderr, /extra: ulw-plan\/constructor/)

  const rollbackConstructor = runNode(OVERLAY_CLI, ["--rollback", "--target", targetDir])
  assert.equal(rollbackConstructor.status, 1)
  assert.match(rollbackConstructor.stderr, /Refused rollback: unexpected extra file ulw-plan\/constructor/)
  assert.equal(existsSync(constructorPath), true)
  assert.equal(readFileSync(constructorPath).equals(constructorBytes), true)
  assert.equal(existsSync(join(targetDir, "ulw-plan")), true)
  assert.equal(existsSync(join(targetDir, "ulw-execute")), true)

  rmSync(constructorPath)

  const toStringPath = join(targetDir, "ulw-execute", "toString")
  const toStringBytes = Buffer.from("preserve-toString-bytes\n", "utf8")
  writeFileSync(toStringPath, toStringBytes)

  const rollbackToString = runNode(OVERLAY_CLI, ["--rollback", "--target", targetDir])
  assert.equal(rollbackToString.status, 1)
  assert.match(rollbackToString.stderr, /Refused rollback: unexpected extra file ulw-execute\/toString/)
  assert.equal(existsSync(toStringPath), true)
  assert.equal(readFileSync(toStringPath).equals(toStringBytes), true)

  rmSync(toStringPath)
  const rollbackClean = runNode(OVERLAY_CLI, ["--rollback", "--target", targetDir])
  assert.equal(rollbackClean.status, 0, rollbackClean.stderr)
  assert.equal(existsSync(join(targetDir, "ulw-plan")), false)
  assert.equal(existsSync(join(targetDir, "ulw-execute")), false)
})

test("overlay --apply refuses reapply when a tracked file was modified or an unmanaged file was added, preserving all bytes", (t) => {
  const sandbox = makeSandbox(t)
  const targetDir = join(sandbox, "target-tampered-reapply")

  assert.equal(runNode(OVERLAY_CLI, ["--apply", "--target", targetDir]).status, 0)

  const extraFile = join(targetDir, "ulw-plan", "notes.txt")
  const extraBytes = Buffer.from("user-local-notes\n", "utf8")
  writeFileSync(extraFile, extraBytes)

  const reapplyExtra = runNode(OVERLAY_CLI, ["--apply", "--target", targetDir])
  assert.equal(reapplyExtra.status, 1)
  assert.match(reapplyExtra.stderr, /Refused apply: unexpected extra file ulw-plan\/notes\.txt/)
  assert.equal(existsSync(extraFile), true)
  assert.equal(readFileSync(extraFile).equals(extraBytes), true)
  assert.equal(existsSync(join(targetDir, "ulw-execute", "SKILL.md")), true)

  rmSync(extraFile)

  const execSkill = join(targetDir, "ulw-execute", "SKILL.md")
  const origExecBytes = Buffer.from(readFileSync(execSkill))
  flipLastByte(execSkill)
  const editedExecBytes = Buffer.from(readFileSync(execSkill))
  assert.equal(editedExecBytes.equals(origExecBytes), false)

  const reapplyModified = runNode(OVERLAY_CLI, ["--apply", "--target", targetDir])
  assert.equal(reapplyModified.status, 1)
  assert.match(reapplyModified.stderr, /Refused apply: ulw-execute\/SKILL\.md was modified/)
  assert.equal(readFileSync(execSkill).equals(editedExecBytes), true)
  assert.equal(existsSync(join(targetDir, "ulw-plan", "SKILL.md")), true)
})

test("applyOverlay is atomic across multi-skill failure on fresh install, update, and backup-restore failure", async (t) => {
  const { applyOverlay } = await import(pathToFileURL(fileURLToPath(new URL("../overlay-ops.mjs", import.meta.url))).href)

  // 1. Fresh install: fail when swapping 2nd skill -> 1st skill must be rolled back (no partial install)
  const freshBox = makeSandbox(t)
  const freshTarget = join(freshBox, "fresh-skills")
  let freshCalls = 0
  assert.throws(
    () =>
      applyOverlay({
        targetDir: freshTarget,
        rename: (src, dst) => {
          freshCalls += 1
          if (freshCalls === 2) throw new Error("injected-second-skill-swap-error")
          renameSync(src, dst)
        },
      }),
    /injected-second-skill-swap-error/,
  )
  assert.equal(existsSync(join(freshTarget, "ulw-plan")), false)
  assert.equal(existsSync(join(freshTarget, "ulw-execute")), false)
  assert.deepEqual(readdirSync(freshTarget), [])

  // 2. Update: fail when swapping 2nd skill -> both skills keep exact preimage receipts & files
  const updateBox = makeSandbox(t)
  const updateTarget = join(updateBox, "update-skills")
  applyOverlay({ targetDir: updateTarget })
  const planReceiptBefore = readFileSync(join(updateTarget, "ulw-plan", MANIFEST.receiptFile), "utf8")
  const execReceiptBefore = readFileSync(join(updateTarget, "ulw-execute", MANIFEST.receiptFile), "utf8")

  // Move 1st skill (2 renames: backup + install), backup 2nd skill (3rd rename), fail install of 2nd skill (4th rename)
  let updateCalls = 0
  assert.throws(
    () =>
      applyOverlay({
        targetDir: updateTarget,
        rename: (src, dst) => {
          updateCalls += 1
          if (updateCalls === 4) throw new Error("injected-update-second-skill-error")
          renameSync(src, dst)
        },
      }),
    /injected-update-second-skill-error/,
  )
  assert.equal(readFileSync(join(updateTarget, "ulw-plan", MANIFEST.receiptFile), "utf8"), planReceiptBefore)
  assert.equal(readFileSync(join(updateTarget, "ulw-execute", MANIFEST.receiptFile), "utf8"), execReceiptBefore)
  assert.deepEqual(readdirSync(updateTarget).sort(), ["ulw-execute", "ulw-plan"])

  // 3. Failed restore preserves backup directory in stageDir instead of deleting it
  const restoreBox = makeSandbox(t)
  const restoreTarget = join(restoreBox, "restore-skills")
  applyOverlay({ targetDir: restoreTarget })
  let restoreCalls = 0
  assert.throws(
    () =>
      applyOverlay({
        targetDir: restoreTarget,
        rename: (src, dst) => {
          restoreCalls += 1
          // 1: backup ulw-plan, 2: install ulw-plan, 3: backup ulw-execute, 4: fail install ulw-execute, 5: fail restore ulw-execute
          if (restoreCalls === 4) throw new Error("injected-swap-fail")
          if (restoreCalls === 5) throw new Error("injected-restore-fail")
          renameSync(src, dst)
        },
      }),
    (err) => {
      assert.equal(err.code, "APPLY_ROLLBACK_FAILED")
      assert.match(err.message, /backup preserved at/)
      return true
    },
  )
  const remainingStages = readdirSync(restoreTarget).filter((name) => name.startsWith(".ulw-overlay-stage-"))
  assert.equal(remainingStages.length, 1)
  assert.equal(existsSync(join(restoreTarget, remainingStages[0], ".prev-ulw-execute", "SKILL.md")), true)
  // First skill was still rolled back cleanly
  assert.equal(existsSync(join(restoreTarget, "ulw-plan", "SKILL.md")), true)
})
