#!/usr/bin/env node
// seed.mjs - deterministic CLI for ulw-plan Seed scoring, state machine, and approval gates.
// Pure Node ESM: node: builtins and relative imports only; stdout-only fixed-key JSON envelopes.

import * as fs from "node:fs"
import { dirname, isAbsolute, relative, resolve } from "node:path"
import { scoreSnapshot } from "./ambiguity.mjs"
import { seedPath } from "./seed-contract.mjs"
import { validateSlug } from "./seed-files.mjs"
import { MAX_JSON_BYTES, SeedError, assertValidString, parseStrictJson } from "./seed-json.mjs"
import { runSeedState } from "./seed-state.mjs"

const OPS = Object.freeze([
  "score", "deep-interview", "interview-only", "save", "seal",
  "status", "check", "from-seed", "brief", "decide", "help",
])
const INPUT_OPS = new Set(["score", "save", "brief", "decide"])
const INIT_OPS = new Set(["deep-interview", "interview-only"])
const REVIEW_OPS = new Set(["deep-interview", "interview-only", "from-seed"])
const REVIEW_VALUES = new Set(["default", "explicit", "declined"])
const HEX64_RE = /^[a-f0-9]{64}$/
const DRIVE_RE = /^[A-Za-z]:/

const EXIT_CODE = Object.freeze({
  INVALID_ARGS: 1, INVALID_JSON: 1, DUPLICATE_KEY: 1, INVALID_UTF8: 1, TOO_LARGE: 1, INVALID_SLUG: 1,
  AMBIGUITY_HIGH: 2, DIMENSION_FLOOR: 2, AC_UNVERIFIABLE: 2, OWNER_UNANSWERED: 2,
  INVALID_SCHEMA: 2, REVIEW_REQUIRED: 2, PLAN_NOT_APPROVED: 2, INVALID_CRITERION: 2,
  ARTIFACT_INVALID: 2, ARTIFACT_RESERVED: 2, ARTIFACT_TOO_LONG: 2, AC_VERIFY_CONFLICT: 2,
  AC_ASSERTION_REQUIRES_COMMAND: 2, AC_ASSERTION_NOT_LITERAL: 2, AC_CONTRACT_LIMIT: 2,
  DRAFT_CONFLICT: 3, DRAFT_CORRUPT: 3, SEED_CONFLICT: 3, STALE_SEED: 3, ORPHAN_SEED: 3,
  SEED_MISSING: 3, SEED_PATH_MISMATCH: 3, AC_KEY_MISMATCH: 3, NONCANONICAL_YAML: 3, QUESTION_LEDGER: 3,
  LOCKED: 4,
  UNSAFE_PATH: 5, NOT_REGULAR: 5, IO_ERROR: 5,
})

const HELP_DATA = Object.freeze({
  usage: "seed.mjs <slug> <op> [options] | seed.mjs --from-seed .omo/drafts/<slug>.seed.yaml [options]",
  operations: OPS.map((op) => `--${op}`),
  flags: ["--input -|<relpath>", "--expect-draft <64hex>", "--brownfield", "--review default|explicit|declined", "--json"],
  exit_codes: { "0": "ok", "1": "usage_or_input", "2": "gate_or_schema", "3": "state_or_binding", "4": "locked", "5": "io_or_confinement" },
})

const fail = (code, message = code) => { throw new SeedError(code, message) }
const normPath = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p))
const envelope = ({ ok, exit_code, command, slug, mode = null, interview_status = null, next = null, errors = [], warnings = [], data = {} }) =>
  ({ ok, exit_code, command, slug, mode, interview_status, next, errors, warnings, data })

async function main() {
  const args = process.argv.slice(2)
  const ctx = { json: args.includes("--json"), command: null, slug: null, brownfield: false }

  function parseArgs() {
    const seen = new Set()
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (arg.startsWith("--")) {
        if (seen.has(arg)) fail("INVALID_ARGS", "Duplicate flag")
        seen.add(arg)
      }
      if (arg === "--json") continue
      if (arg === "--brownfield") {
        ctx.brownfield = true
        continue
      }
      if (arg === "--input" || arg === "--expect-draft" || arg === "--review") {
        const val = args[++i]
        if (!val || val.startsWith("--")) fail("INVALID_ARGS", `Missing value for ${arg}`)
        if (arg === "--input") ctx.input = val
        else if (arg === "--expect-draft" && HEX64_RE.test(val)) ctx.expectDraft = val
        else if (arg === "--review" && REVIEW_VALUES.has(val)) ctx.review = val
        else fail("INVALID_ARGS", `Invalid ${arg} value`)
        continue
      }
      if (arg.startsWith("--")) {
        const op = arg.slice(2)
        if (!OPS.includes(op)) fail("INVALID_ARGS", "Unknown flag")
        if (ctx.command !== null) { ctx.command = null; fail("INVALID_ARGS", "Conflicting operations") }
        ctx.command = op
        const next = args[i + 1]
        if (op === "from-seed" && next !== undefined && !next.startsWith("-") && (ctx.slug !== null || /[/\\.]/.test(next))) {
          ctx.seedPath = args[++i]
        }
        continue
      }
      if (ctx.slug !== null) fail("INVALID_ARGS", "Unexpected positional argument")
      ctx.slug = validateSlug(arg)
    }
    if (ctx.command === null) fail("INVALID_ARGS", "Missing operation")
    if (ctx.command === "help") {
      if (ctx.slug !== null || ctx.input !== undefined || ctx.expectDraft !== undefined || ctx.brownfield || ctx.review !== undefined) {
        fail("INVALID_ARGS", "--help does not accept other arguments")
      }
      return
    }
    if (ctx.seedPath && ctx.slug === null) {
      const match = /^\.omo\/drafts\/([^/]+)\.seed\.yaml$/.exec(ctx.seedPath)
      if (!match) fail("SEED_PATH_MISMATCH")
      ctx.slug = validateSlug(match[1])
    }
    if (ctx.command !== "score" && ctx.slug === null) fail("INVALID_ARGS", "Missing slug")
    if (INPUT_OPS.has(ctx.command) !== (ctx.input !== undefined)) fail("INVALID_ARGS", `--input mismatch for --${ctx.command}`)
    if (ctx.brownfield && !INIT_OPS.has(ctx.command)) fail("INVALID_ARGS", "--brownfield requires --deep-interview or --interview-only")
    if (ctx.review !== undefined && !REVIEW_OPS.has(ctx.command)) fail("INVALID_ARGS", `--review is not valid with --${ctx.command}`)
    if (ctx.expectDraft !== undefined && ctx.command === "score") fail("INVALID_ARGS", "--expect-draft is not valid with --score")
  }

  try {
    parseArgs()
    const body = await execute(ctx)
    emit(ctx.json, body)
    process.exitCode = body.exit_code
  } catch (error) { // no-excuse-ok: catch
    const { code, message, exitCode } = classifyError(error)
    const data = error instanceof SeedError && error.detail && typeof error.detail === "object" ? error.detail : {}
    const warnings = data.warnings ?? []
    emit(ctx.json, envelope({ ok: false, exit_code: exitCode, command: ctx.command, slug: ctx.slug, errors: [{ code, message }], warnings, data }))
    process.exitCode = exitCode
  }
}

async function readStdin(maxBytes = MAX_JSON_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
    total += buf.byteLength
    if (total > maxBytes) {
      process.stdin.destroy()
      fail("TOO_LARGE", `Input exceeds ${maxBytes} bytes`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total)
}

function readRelativeInput(cwd, relPath, maxBytes = MAX_JSON_BYTES) {
  assertValidString(relPath, "UNSAFE_PATH", "Input path")
  if (!relPath || isAbsolute(relPath) || DRIVE_RE.test(relPath)) fail("UNSAFE_PATH", "Input path must be workspace-relative")
  const cwdReal = fs.realpathSync(cwd)
  const target = resolve(cwdReal, relPath)
  const rel = relative(cwdReal, target)
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) fail("UNSAFE_PATH", "Input path escapes workspace")
  const dirReal = fs.realpathSync(dirname(target))
  const dirRel = relative(normPath(cwdReal), normPath(dirReal))
  if (dirRel.startsWith("..") || isAbsolute(dirRel) || normPath(dirReal) !== normPath(dirname(target))) {
    fail("UNSAFE_PATH", "Input parent escapes workspace")
  }
  const before = fs.lstatSync(target, { bigint: true })
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n) fail("NOT_REGULAR", "Input must be a regular file")
  if (before.size > BigInt(maxBytes)) fail("TOO_LARGE", `Input exceeds ${maxBytes} bytes`)
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    if (opened.isSymbolicLink() || !opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      fail("NOT_REGULAR", "Input changed during read")
    }
    const bytes = fs.readFileSync(fd)
    if (BigInt(bytes.length) !== opened.size) fail("IO_ERROR", "Short read")
    return bytes
  } finally {
    fs.closeSync(fd)
  }
}

function classifyError(error) {
  if (error?.name === "YamlError") return { code: "NONCANONICAL_YAML", message: error.message, exitCode: 3 }
  if (error && typeof error.code === "string" && Object.hasOwn(EXIT_CODE, error.code)) {
    const message = error.code === "DUPLICATE_KEY" ? "Duplicate JSON key" : error.message
    return { code: error.code, message, exitCode: EXIT_CODE[error.code] }
  }
  return { code: "IO_ERROR", message: "Unexpected I/O failure", exitCode: 5 }
}

function emit(json, body) {
  if (json) { process.stdout.write(`${JSON.stringify(body)}\n`); return }
  if (body.command === "help" && body.ok) {
    process.stdout.write(`Usage: ${HELP_DATA.usage}\nOperations: ${HELP_DATA.operations.join(" ")}\nFlags: ${HELP_DATA.flags.join(" ")}\n`)
    return
  }
  const first = body.errors[0] ?? { code: "IO_ERROR", message: "Failed" }
  process.stdout.write(body.ok
    ? `ok: ${body.command}${body.slug ? ` ${body.slug}` : ""}${body.next ? ` next=${body.next}` : ""}\n`
    : `error: ${first.code}: ${first.message ?? first.pointer ?? first.code}\n`)
}

async function execute(ctx) {
  const { command, slug, brownfield, review, expectDraft } = ctx
  if (command === "help") return envelope({ ok: true, exit_code: 0, command, slug, data: HELP_DATA })
  const cwd = process.cwd()
  const input = ctx.input === undefined
    ? undefined
    : parseStrictJson(ctx.input === "-" ? await readStdin() : readRelativeInput(cwd, ctx.input))
  if (command === "score") {
    const score = scoreSnapshot(input)
    const blocked = score.blockers.length > 0
    const errors = score.ready ? [] : blocked ? score.blockers : [{ code: "AMBIGUITY_HIGH", message: "Ambiguity score exceeds 0.20 readiness threshold" }]
    const interview_status = score.ready ? "ready" : blocked ? "blocked" : "collecting"
    const next = score.ready ? "seal" : blocked ? "resolve_blockers" : "collect"
    return envelope({ ok: score.ready, exit_code: score.ready ? 0 : 2, command, slug, interview_status, next, errors, warnings: score.warnings, data: score })
  }
  const request = { cwd, slug, command, input, brownfield, review, expectDraft }
  if (command === "from-seed") request.seedPath = ctx.seedPath ?? seedPath(slug)
  const { mode, interview_status, next, ...data } = runSeedState(request)
  return envelope({ ok: true, exit_code: 0, command, slug, mode, interview_status, next, warnings: data.score?.warnings ?? [], data })
}

await main()
