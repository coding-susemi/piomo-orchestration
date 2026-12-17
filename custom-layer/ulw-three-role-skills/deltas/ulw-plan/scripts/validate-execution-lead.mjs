#!/usr/bin/env node
// validate-execution-lead.mjs - strict CLI validator for ulw-plan execution-lead headers and bundles.
//
// Pure Node ESM: imports only node:fs, node:path, ./execution-plan.mjs, and ./plan-bundle.mjs.

import { lstatSync } from "node:fs"
import { basename, resolve } from "node:path"
import { validateExecutionLead } from "./execution-plan.mjs"
import { PLAN_MAX_BYTES, PlanBundleError, readPlanBundle } from "./plan-bundle.mjs"

const USAGE = "Usage: validate-execution-lead.mjs <root.md> [--json]"
const PHASE_MEMBER_RE = /-phase\d+\.md$/i
const BUNDLE_FRAME = Buffer.from("PRC-PHASE-BUNDLE/1\n")

class ValidationFailure extends Error {
  constructor(code, reason, detail = {}) {
    super(reason)
    this.name = "ValidationFailure"
    this.code = code
    this.reason = reason
    this.detail = detail
  }
}

function parseArgs(argv) {
  const args = argv.slice(2)
  let target = null
  let json = false
  let help = false

  for (const arg of args) {
    if (arg === "--json") {
      json = true
    } else if (arg === "--help" || arg === "-h") {
      help = true
    } else if (arg.startsWith("-")) {
      throw new ValidationFailure("INVALID_ARGS", `Unknown option: ${arg}`, { json })
    } else if (target === null) {
      target = arg
    } else {
      throw new ValidationFailure("INVALID_ARGS", `Unexpected extra argument: ${arg}`, { json })
    }
  }

  if (help) return { help: true, json }
  if (!target) {
    throw new ValidationFailure("INVALID_ARGS", `Missing plan path. ${USAGE}`, { json })
  }
  return { help: false, target, json }
}

function assertRootFile(targetPath) {
  let stat
  try {
    stat = lstatSync(targetPath)
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw new ValidationFailure("MISSING", `Plan file not found: ${targetPath}`)
    }
    throw err
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    throw new ValidationFailure(
      "NOT_REGULAR",
      `Plan path must be a regular non-linked file (isFile && nlink === 1): ${targetPath}`,
    )
  }
  if (PHASE_MEMBER_RE.test(basename(targetPath))) {
    throw new ValidationFailure(
      "PHASE_NOT_ROOT",
      `Phase-member file cannot be validated as root plan: ${basename(targetPath)}`,
    )
  }
  if (stat.size > PLAN_MAX_BYTES) {
    throw new ValidationFailure(
      "TOO_LARGE",
      `Plan file exceeds ${PLAN_MAX_BYTES} bytes (${stat.size} bytes): ${basename(targetPath)}`,
    )
  }
}

function decodeUtf8(bytes, label) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch (err) {
    if (err instanceof TypeError) {
      throw new ValidationFailure("INVALID_UTF8", `${label} is not valid UTF-8`)
    }
    throw err
  }
}

function describeLeadFailure(surface, reason) {
  return `Invalid execution lead declaration in ${surface} (${reason})`
}

function extractIndexBytes(bundle, rootName) {
  if (bundle.files.length === 0) return bundle.bytes
  const headerEnd = bundle.bytes.indexOf(10, BUNDLE_FRAME.length)
  const header = headerEnd < 0 ? "" : bundle.bytes.toString("utf8", BUNDLE_FRAME.length, headerEnd)
  const prefix = `${rootName} `
  if (!header.startsWith(prefix)) {
    throw new ValidationFailure("MALFORMED_BUNDLE", `Unexpected bundle header for ${rootName}`)
  }
  const size = Number(header.slice(prefix.length))
  if (!Number.isSafeInteger(size) || size <= 0 || headerEnd + 1 + size > bundle.bytes.length) {
    throw new ValidationFailure("MALFORMED_BUNDLE", `Invalid index frame size for ${rootName}`)
  }
  return bundle.bytes.subarray(headerEnd + 1, headerEnd + 1 + size)
}

function validatePlan(rawTarget) {
  const targetPath = resolve(rawTarget)
  assertRootFile(targetPath)

  let bundle
  try {
    bundle = readPlanBundle(targetPath)
  } catch (err) {
    if (err instanceof PlanBundleError) {
      throw new ValidationFailure(err.code, err.message, { file: err.file })
    }
    throw err
  }

  const rootName = basename(targetPath)
  const indexBytes = extractIndexBytes(bundle, rootName)
  const indexText = decodeUtf8(indexBytes, "index file")
  const sourceText = decodeUtf8(bundle.source, "reconstructed bundle source")

  const indexResult = validateExecutionLead(indexText)
  if (!indexResult.ok) {
    throw new ValidationFailure(indexResult.reason, describeLeadFailure("index file", indexResult.reason))
  }

  const sourceResult = validateExecutionLead(sourceText)
  if (!sourceResult.ok) {
    throw new ValidationFailure(sourceResult.reason, describeLeadFailure("reconstructed bundle", sourceResult.reason))
  }

  if (indexResult.lead !== sourceResult.lead || indexResult.rationale !== sourceResult.rationale) {
    throw new ValidationFailure(
      "LEAD_MISMATCH",
      "Execution lead or rationale differs between index file and reconstructed bundle",
      {
        indexLead: indexResult.lead,
        sourceLead: sourceResult.lead,
        indexRationale: indexResult.rationale,
        sourceRationale: sourceResult.rationale,
      },
    )
  }

  const split = bundle.files.length > 0
  const files = [basename(targetPath), ...bundle.files.map((entry) => entry.name)]
  return {
    ok: true,
    lead: sourceResult.lead,
    rationale: sourceResult.rationale,
    sha256: bundle.sha256,
    split,
    files,
    bytes: bundle.source.length,
  }
}

function emitFailure(err, rawTarget, json) {
  const targetPath = rawTarget ? resolve(rawTarget) : null
  const payload =
    err instanceof ValidationFailure
      ? { ok: false, code: err.code, reason: err.reason, path: targetPath, ...err.detail }
      : { ok: false, code: "INTERNAL_ERROR", reason: err instanceof Error ? err.message : String(err), path: targetPath }
  delete payload.json
  if (json) {
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  } else {
    process.stderr.write(`${payload.code}: ${payload.reason}\n`)
  }
  process.exitCode = 1
}

let jsonMode = process.argv.slice(2).includes("--json")
let requestedTarget = null
try {
  const parsed = parseArgs(process.argv)
  jsonMode = parsed.json
  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`)
  } else {
    requestedTarget = parsed.target
    const result = validatePlan(parsed.target)
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify(result)}\n`)
    } else {
      process.stdout.write(
        `OK: lead=${result.lead} split=${result.split} bytes=${result.bytes} sha256=${result.sha256}\n`,
      )
    }
  }
} catch (err) { // no-excuse-ok: catch
  emitFailure(err, requestedTarget, jsonMode)
}
