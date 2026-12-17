// overlay-core.mjs - manifest loading, baseline hash verification, tree assembly, and ownership receipts.

import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

const SHA256_RE = /^[0-9a-f]{64}$/

export class OverlayError extends Error {
  constructor(code, message) {
    super(message)
    this.name = "OverlayError"
    this.code = code
  }
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function toPosixPath(pathValue) {
  return pathValue.replaceAll("\\", "/")
}

export function lstatOrNull(targetPath) {
  try {
    return lstatSync(targetPath)
  } catch (err) {
    if (err && err.code === "ENOENT") return null
    throw err
  }
}

export function loadManifest(overlayRoot) {
  const manifestFile = join(overlayRoot, "manifest.json")
  let raw
  try {
    raw = readFileSync(manifestFile, "utf8")
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw new OverlayError("MANIFEST_MISSING", `Manifest not found: ${manifestFile}`)
    }
    throw err
  }
  let manifest
  try {
    manifest = JSON.parse(raw)
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new OverlayError("MANIFEST_INVALID", `Invalid JSON in manifest: ${manifestFile}`)
    }
    throw err
  }
  if (
    !manifest ||
    typeof manifest !== "object" ||
    Array.isArray(manifest) ||
    manifest.schemaVersion !== 1 ||
    typeof manifest.overlayId !== "string" ||
    typeof manifest.receiptFile !== "string" ||
    !Array.isArray(manifest.managedSkills) ||
    !manifest.baselines ||
    typeof manifest.baselines !== "object" ||
    Array.isArray(manifest.baselines)
  ) {
    throw new OverlayError("MANIFEST_INVALID", `Malformed manifest schema: ${manifestFile}`)
  }
  const baselines = Object.create(null)
  for (const [skill, entries] of Object.entries(manifest.baselines)) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
      throw new OverlayError("MANIFEST_INVALID", `Malformed baseline entries for skill "${skill}": ${manifestFile}`)
    }
    const skillEntries = Object.create(null)
    for (const [relPath, expectedHash] of Object.entries(entries)) {
      skillEntries[relPath] = expectedHash
    }
    baselines[skill] = skillEntries
  }
  return { ...manifest, baselines }
}

export function selectSkills(manifest, only) {
  if (only === undefined) return [...manifest.managedSkills]
  if (!manifest.managedSkills.includes(only)) {
    throw new OverlayError(
      "INVALID_SKILL",
      `Unknown skill "${only}" (expected one of: ${manifest.managedSkills.join(", ")})`,
    )
  }
  return [only]
}

export function resolveSourceDir(manifest, requestedSource) {
  const candidates = requestedSource
    ? [requestedSource]
    : [
        ...(process.env.ULW_THREE_ROLE_SKILLS_SOURCE ? [process.env.ULW_THREE_ROLE_SKILLS_SOURCE] : []),
        ...(manifest.defaultSources ?? []),
      ]
  for (const candidate of candidates) {
    const resolved = resolve(candidate)
    const stat = lstatOrNull(resolved)
    if (stat?.isDirectory()) return resolved
  }
  const label = requestedSource ? resolve(requestedSource) : candidates.join(", ")
  throw new OverlayError("SOURCE_MISSING", `Baseline skills source directory not found: ${label}`)
}

export function walkFiles(rootDir, { excludeName } = {}) {
  const result = new Map()
  function visit(currentDir) {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name)
      const relPath = toPosixPath(relative(rootDir, fullPath))
      if (excludeName && relPath === excludeName) continue
      const stat = lstatSync(fullPath)
      if (stat.isSymbolicLink()) {
        result.set(relPath, { fullPath, isRegular: false, isSymlink: true })
      } else if (stat.isDirectory()) {
        visit(fullPath)
      } else {
        result.set(relPath, { fullPath, isRegular: stat.isFile(), isSymlink: false })
      }
    }
  }
  visit(rootDir)
  return result
}

function assembleOneSkill(ctx, skill) {
  const pinned = Object.hasOwn(ctx.manifest.baselines, skill) ? ctx.manifest.baselines[skill] : null
  if (!pinned || typeof pinned !== "object" || Array.isArray(pinned)) {
    throw new OverlayError("MANIFEST_INVALID", `Missing baseline entries for skill "${skill}"`)
  }
  const files = new Map()
  for (const [relPath, expectedHash] of Object.entries(pinned).sort(([a], [b]) => a.localeCompare(b))) {
    const srcFile = join(ctx.sourceDir, skill, relPath)
    const stat = lstatOrNull(srcFile)
    if (!stat) {
      throw new OverlayError("BASELINE_MISSING", `Baseline file missing: ${skill}/${relPath} (in ${ctx.sourceDir})`)
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new OverlayError("BASELINE_NOT_REGULAR", `Baseline path is not a regular file: ${skill}/${relPath}`)
    }
    const bytes = readFileSync(srcFile)
    const actualHash = sha256(bytes)
    if (actualHash !== expectedHash) {
      throw new OverlayError(
        "BASELINE_MISMATCH",
        `Baseline SHA-256 mismatch for ${skill}/${relPath}: expected ${expectedHash}, got ${actualHash}`,
      )
    }
    files.set(relPath, bytes)
  }

  const deltaSkillDir = join(ctx.overlayRoot, ctx.manifest.deltasDir ?? "deltas", skill)
  if (existsSync(deltaSkillDir)) {
    const deltaFiles = walkFiles(deltaSkillDir)
    for (const [relPath, entry] of deltaFiles.entries()) {
      if (!entry.isRegular) {
        throw new OverlayError("DELTA_NOT_REGULAR", `Delta path is not a regular file: ${skill}/${relPath}`)
      }
      files.set(relPath, readFileSync(entry.fullPath))
    }
  }

  const sorted = new Map([...files.entries()].sort(([a], [b]) => a.localeCompare(b)))
  return sorted
}

export function assembleOverlay(ctx, skills) {
  const trees = new Map()
  for (const skill of skills) {
    trees.set(skill, assembleOneSkill(ctx, skill))
  }
  return trees
}

export function readOwnedReceipt(skillDir, skill, manifest) {
  const receiptPath = join(skillDir, manifest.receiptFile)
  const stat = lstatOrNull(receiptPath)
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null
  let parsed
  try {
    parsed = JSON.parse(readFileSync(receiptPath, "utf8"))
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
  if (
    parsed?.schemaVersion !== 1 ||
    parsed.overlayId !== manifest.overlayId ||
    parsed.skill !== skill ||
    typeof parsed.appliedAt !== "string" ||
    !parsed.files ||
    typeof parsed.files !== "object" ||
    Array.isArray(parsed.files)
  ) {
    return null
  }
  const files = Object.create(null)
  for (const [relPath, digest] of Object.entries(parsed.files)) {
    const safeRel =
      typeof relPath === "string" &&
      relPath.length > 0 &&
      !relPath.startsWith("/") &&
      !relPath.includes("\\") &&
      !relPath.split("/").includes("..") &&
      relPath !== manifest.receiptFile
    if (!safeRel || typeof digest !== "string" || !SHA256_RE.test(digest)) {
      return null
    }
    files[relPath] = digest
  }
  return { ...parsed, files }
}

export function buildReceipt(manifest, skill, fileMap) {
  const files = Object.create(null)
  for (const [relPath, bytes] of fileMap.entries()) {
    files[relPath] = sha256(bytes)
  }
  return (
    JSON.stringify(
      {
        schemaVersion: 1,
        overlayId: manifest.overlayId,
        revision: manifest.revision ?? "r0",
        skill,
        appliedAt: new Date().toISOString(),
        files,
      },
      null,
      2,
    ) + "\n"
  )
}

export function writeSkillTree(destDir, fileMap, receiptJson) {
  mkdirSync(destDir, { recursive: true })
  for (const [relPath, bytes] of fileMap.entries()) {
    const outFile = join(destDir, relPath)
    mkdirSync(dirname(outFile), { recursive: true })
    writeFileSync(outFile, bytes)
  }
  if (receiptJson !== undefined) {
    writeFileSync(join(destDir, receiptJson.fileName), receiptJson.content, "utf8")
  }
}
