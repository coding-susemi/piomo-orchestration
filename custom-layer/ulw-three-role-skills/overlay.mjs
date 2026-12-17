#!/usr/bin/env node
// overlay.mjs - CLI entrypoint for the reproducible r0 ulw-three-role-skills overlay.

import { pathToFileURL } from "node:url"
import { OverlayError } from "./overlay-core.mjs"
import { applyOverlay, buildOverlay, checkOverlay, rollbackOverlay } from "./overlay-ops.mjs"

export { applyOverlay, buildOverlay, checkOverlay, rollbackOverlay }

const USAGE = [
  "Usage:",
  "  overlay.mjs --build <out> [--source <skillsDir>] [--only ulw-plan|ulw-execute] [--json]",
  "  overlay.mjs --check --target <dir> [--source <skillsDir>] [--only ulw-plan|ulw-execute] [--json]",
  "  overlay.mjs --apply --target <dir> [--source <skillsDir>] [--only ulw-plan|ulw-execute] [--dry-run] [--json]",
  "  overlay.mjs --rollback --target <dir> [--only ulw-plan|ulw-execute] [--json]",
].join("\n")

export function parseCliArgs(argv) {
  const args = argv.slice(2)
  let mode
  let outDir
  let targetDir
  let sourceDir
  let only
  let dryRun = false
  let json = false
  let help = false

  const takeValue = (index, flag) => {
    const value = args[index + 1]
    if (!value || value.startsWith("--")) {
      throw new OverlayError("INVALID_ARGS", `Missing value for ${flag}`)
    }
    return value
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--help" || arg === "-h") {
      help = true
    } else if (arg === "--build") {
      if (mode) throw new OverlayError("INVALID_ARGS", "Specify only one mode flag")
      mode = "build"
      outDir = takeValue(i, "--build")
      i++
    } else if (arg === "--check" || arg === "--apply" || arg === "--rollback") {
      if (mode) throw new OverlayError("INVALID_ARGS", "Specify only one mode flag")
      mode = arg.slice(2)
    } else if (arg === "--target") {
      targetDir = takeValue(i, "--target")
      i++
    } else if (arg === "--source") {
      sourceDir = takeValue(i, "--source")
      i++
    } else if (arg === "--only") {
      only = takeValue(i, "--only")
      i++
    } else if (arg === "--dry-run") {
      dryRun = true
    } else if (arg === "--json") {
      json = true
    } else {
      throw new OverlayError("INVALID_ARGS", `Unknown argument: ${arg}`)
    }
  }

  if (help) return { help: true }
  if (!mode) throw new OverlayError("INVALID_ARGS", `Missing mode flag.\n${USAGE}`)
  if (mode !== "build" && !targetDir) {
    throw new OverlayError("INVALID_ARGS", `--${mode} requires --target <dir>`)
  }
  if (dryRun && mode !== "apply") {
    throw new OverlayError("INVALID_ARGS", "--dry-run is only valid with --apply")
  }
  return { help: false, mode, outDir, targetDir, sourceDir, only, dryRun, json }
}

function formatTextResult(result) {
  if (result.mode === "build") {
    return result.skills.map((s) => `built ${s.skill} (${s.fileCount} files) -> ${s.path}`).join("\n")
  }
  if (result.mode === "apply") {
    const prefix = result.dryRun ? "[dry-run] " : ""
    return result.skills
      .flatMap((s) => [
        `${prefix}${s.action} ${s.skill} -> ${s.path}`,
        ...Object.entries(s.files).map(([rel, hash]) => `  ${hash}  ${rel}`),
      ])
      .join("\n")
  }
  if (result.mode === "check") {
    if (result.ok) return `check PASS (${result.skills.join(", ")}) at ${result.target}`
    const lines = [`check FAIL at ${result.target}`]
    for (const p of result.missing) lines.push(`  missing: ${p}`)
    for (const p of result.extra) lines.push(`  extra: ${p}`)
    for (const p of result.drifted) lines.push(`  drifted: ${p}`)
    return lines.join("\n")
  }
  return `rolled back (${result.removed.join(", ")}) from ${result.target}`
}

export function runCli(argv) {
  const parsed = parseCliArgs(argv)
  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const result =
    parsed.mode === "build"
      ? buildOverlay(parsed)
      : parsed.mode === "apply"
        ? applyOverlay(parsed)
        : parsed.mode === "check"
          ? checkOverlay(parsed)
          : rollbackOverlay(parsed)

  const output = parsed.json ? JSON.stringify(result, null, 2) : formatTextResult(result)
  if (result.mode === "check" && !result.ok) {
    process.stderr.write(`${output}\n`)
    return 1
  }
  process.stdout.write(`${output}\n`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = runCli(process.argv)
  } catch (err) { // no-excuse-ok: catch
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  }
}
