// overlay-ops.mjs - build, apply, check, and rollback operations for ulw-three-role-skills.

import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  OverlayError,
  assembleOverlay,
  buildReceipt,
  loadManifest,
  lstatOrNull,
  readOwnedReceipt,
  resolveSourceDir,
  selectSkills,
  sha256,
  walkFiles,
  writeSkillTree,
} from "./overlay-core.mjs"

export const DEFAULT_OVERLAY_ROOT = dirname(fileURLToPath(import.meta.url))

function hashRecord(fileMap) {
  const hashes = Object.create(null)
  for (const [relPath, bytes] of fileMap.entries()) {
    hashes[relPath] = sha256(bytes)
  }
  return hashes
}

function verifyOwnedTree(destSkill, skill, manifest, actionLabel) {
  const stat = lstatOrNull(destSkill)
  if (!stat) {
    throw new OverlayError("TARGET_MISSING", `Refused ${actionLabel}: ${destSkill} does not exist`)
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new OverlayError("UNOWNED_TARGET", `Refused ${actionLabel}: ${destSkill} is not a regular directory`)
  }
  const receipt = readOwnedReceipt(destSkill, skill, manifest)
  if (!receipt) {
    throw new OverlayError(
      "UNOWNED_TARGET",
      `Refused ${actionLabel}: ${destSkill} is not owned by ${manifest.overlayId} (missing or invalid ${manifest.receiptFile})`,
    )
  }
  const actual = walkFiles(destSkill, { excludeName: manifest.receiptFile })
  for (const [relPath, expectedHash] of Object.entries(receipt.files)) {
    const entry = actual.get(relPath)
    if (!entry) {
      throw new OverlayError("TAMPERED_TARGET", `Refused ${actionLabel}: ${skill}/${relPath} is missing`)
    }
    if (!entry.isRegular) {
      throw new OverlayError("TAMPERED_TARGET", `Refused ${actionLabel}: ${skill}/${relPath} is not a regular file`)
    }
    const actualHash = sha256(readFileSync(entry.fullPath))
    if (actualHash !== expectedHash) {
      throw new OverlayError(
        "TAMPERED_TARGET",
        `Refused ${actionLabel}: ${skill}/${relPath} was modified (expected ${expectedHash}, got ${actualHash})`,
      )
    }
  }
  for (const relPath of actual.keys()) {
    if (!Object.hasOwn(receipt.files, relPath)) {
      throw new OverlayError("TAMPERED_TARGET", `Refused ${actionLabel}: unexpected extra file ${skill}/${relPath}`)
    }
  }
  return receipt
}

function commitStagedDirectories(staged, stageDir, rename = renameSync) {
  const swapped = []
  let preserveStage = false
  try {
    for (const item of staged) {
      const hadExisting = Boolean(lstatOrNull(item.destSkill))
      if (hadExisting) {
        rename(item.destSkill, item.backupDir)
      }
      try {
        rename(item.stagedSkill, item.destSkill)
      } catch (swapErr) {
        if (hadExisting) {
          try {
            rename(item.backupDir, item.destSkill)
          } catch (restoreErr) {
            preserveStage = true
            throw new OverlayError(
              "APPLY_ROLLBACK_FAILED",
              `Swap failed for ${item.skill} (${swapErr.message}) and backup restore failed (${restoreErr.message}); backup preserved at ${item.backupDir}`,
            )
          }
        }
        throw swapErr
      }
      swapped.push({ ...item, hadExisting })
    }
  } catch (err) {
    const restoreErrors = []
    for (const done of swapped.reverse()) {
      try {
        rmSync(done.destSkill, { recursive: true, force: true })
        if (done.hadExisting) {
          rename(done.backupDir, done.destSkill)
        }
      } catch (restoreErr) {
        preserveStage = true
        restoreErrors.push(`${done.skill}: ${restoreErr.message} (backup preserved at ${done.backupDir})`)
      }
    }
    if (restoreErrors.length > 0) {
      throw new OverlayError(
        "APPLY_ROLLBACK_FAILED",
        `Operation failed (${err.message}); rollback failed for ${restoreErrors.join("; ")}; backups preserved in ${stageDir}`,
      )
    }
    throw err
  } finally {
    if (!preserveStage) {
      rmSync(stageDir, { recursive: true, force: true })
    }
  }
}

export function buildOverlay({ overlayRoot = DEFAULT_OVERLAY_ROOT, outDir, sourceDir, only, rename = renameSync }) {
  const manifest = loadManifest(overlayRoot)
  const skills = selectSkills(manifest, only)
  const resolvedSource = resolveSourceDir(manifest, sourceDir)
  const trees = assembleOverlay({ overlayRoot, manifest, sourceDir: resolvedSource }, skills)

  const resolvedOut = resolve(outDir)
  const outStat = lstatOrNull(resolvedOut)
  if (outStat && (outStat.isSymbolicLink() || !outStat.isDirectory())) {
    throw new OverlayError("INVALID_TARGET", `Output path is not a directory: ${resolvedOut}`)
  }

  mkdirSync(resolvedOut, { recursive: true })
  const stageDir = mkdtempSync(join(resolvedOut, ".ulw-overlay-build-"))
  const staged = []
  const built = []
  try {
    for (const [skill, fileMap] of trees.entries()) {
      const stagedSkill = join(stageDir, skill)
      writeSkillTree(stagedSkill, fileMap)
      const destSkill = join(resolvedOut, skill)
      staged.push({ skill, stagedSkill, destSkill, backupDir: join(stageDir, `.prev-${skill}`) })
      built.push({ skill, path: destSkill, fileCount: fileMap.size, files: hashRecord(fileMap) })
    }
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true })
    throw err
  }
  commitStagedDirectories(staged, stageDir, rename)
  return { mode: "build", source: resolvedSource, out: resolvedOut, skills: built }
}

export function applyOverlay({
  overlayRoot = DEFAULT_OVERLAY_ROOT,
  targetDir,
  sourceDir,
  only,
  dryRun = false,
  rename = renameSync,
}) {
  const manifest = loadManifest(overlayRoot)
  const skills = selectSkills(manifest, only)
  const resolvedSource = resolveSourceDir(manifest, sourceDir)
  const trees = assembleOverlay({ overlayRoot, manifest, sourceDir: resolvedSource }, skills)
  const resolvedTarget = resolve(targetDir)

  const targetStat = lstatOrNull(resolvedTarget)
  if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isDirectory())) {
    throw new OverlayError("INVALID_TARGET", `Target path is not a directory: ${resolvedTarget}`)
  }

  const planned = []
  for (const [skill, fileMap] of trees.entries()) {
    const destSkill = join(resolvedTarget, skill)
    const stat = lstatOrNull(destSkill)
    if (stat) {
      verifyOwnedTree(destSkill, skill, manifest, "apply")
    }
    planned.push({ skill, action: stat ? "update" : "create", path: destSkill, files: hashRecord(fileMap) })
  }

  if (dryRun) {
    return { mode: "apply", dryRun: true, source: resolvedSource, target: resolvedTarget, skills: planned }
  }

  mkdirSync(resolvedTarget, { recursive: true })
  const stageDir = mkdtempSync(join(resolvedTarget, ".ulw-overlay-stage-"))
  const staged = []
  try {
    for (const [skill, fileMap] of trees.entries()) {
      const stagedSkill = join(stageDir, skill)
      writeSkillTree(stagedSkill, fileMap, {
        fileName: manifest.receiptFile,
        content: buildReceipt(manifest, skill, fileMap),
      })
      staged.push({
        skill,
        stagedSkill,
        destSkill: join(resolvedTarget, skill),
        backupDir: join(stageDir, `.prev-${skill}`),
      })
    }
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true })
    throw err
  }
  commitStagedDirectories(staged, stageDir, rename)
  return { mode: "apply", dryRun: false, source: resolvedSource, target: resolvedTarget, skills: planned }
}

export function checkOverlay({ overlayRoot = DEFAULT_OVERLAY_ROOT, targetDir, sourceDir, only }) {
  const manifest = loadManifest(overlayRoot)
  const skills = selectSkills(manifest, only)
  const resolvedSource = resolveSourceDir(manifest, sourceDir)
  const trees = assembleOverlay({ overlayRoot, manifest, sourceDir: resolvedSource }, skills)
  const resolvedTarget = resolve(targetDir)

  const missing = []
  const extra = []
  const drifted = []

  for (const [skill, fileMap] of trees.entries()) {
    const destSkill = join(resolvedTarget, skill)
    const stat = lstatOrNull(destSkill)
    if (!stat) {
      for (const relPath of fileMap.keys()) missing.push(`${skill}/${relPath}`)
      continue
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      drifted.push(`${skill} (not a regular directory)`)
      continue
    }
    const actual = walkFiles(destSkill, { excludeName: manifest.receiptFile })
    for (const [relPath, expectedBytes] of fileMap.entries()) {
      const entry = actual.get(relPath)
      if (!entry) missing.push(`${skill}/${relPath}`)
      else if (!entry.isRegular || !readFileSync(entry.fullPath).equals(expectedBytes)) {
        drifted.push(`${skill}/${relPath}`)
      }
    }
    for (const relPath of actual.keys()) {
      if (!fileMap.has(relPath)) extra.push(`${skill}/${relPath}`)
    }
  }

  const ok = missing.length === 0 && extra.length === 0 && drifted.length === 0
  return { mode: "check", ok, source: resolvedSource, target: resolvedTarget, skills, missing, extra, drifted }
}

export function rollbackOverlay({ overlayRoot = DEFAULT_OVERLAY_ROOT, targetDir, only }) {
  const manifest = loadManifest(overlayRoot)
  const skills = selectSkills(manifest, only)
  const resolvedTarget = resolve(targetDir)

  const verifiedDirs = []
  for (const skill of skills) {
    const destSkill = join(resolvedTarget, skill)
    verifyOwnedTree(destSkill, skill, manifest, "rollback")
    verifiedDirs.push({ skill, path: destSkill })
  }

  for (const { path: destSkill } of verifiedDirs) {
    rmSync(destSkill, { recursive: true, force: true })
  }
  return { mode: "rollback", target: resolvedTarget, removed: verifiedDirs.map((item) => item.skill) }
}
