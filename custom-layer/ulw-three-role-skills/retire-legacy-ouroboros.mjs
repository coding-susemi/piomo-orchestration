#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  closeSync, cpSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { isDeepStrictEqual, parseArgs } from "node:util"
import { OverlayError, loadManifest, lstatOrNull, readOwnedReceipt, sha256, walkFiles } from "./overlay-core.mjs"
import { restoreConfig, retireConfig } from "./retire-jsonc.mjs"

const live = resolve("C:/Users/USER/.omo-stable-500/home/.omo")
const manifest = loadManifest(import.meta.dirname)
const plan = "agent/skills/ulw-plan"
const configs = ["agent/mcp.json", "omo.jsonc"]
const databases = ["", "-wal", "-shm"].map(suffix => `agent/ouroboros/planning.db${suffix}`)
const legacy = ["agent/agents/ouroboros.md", "agent/skills/ouroboros-plan", ...databases]
const exe = "agent/tools/bin/ouroboros.exe"
const uv = "agent/tools/uv/ouroboros-ai"

function ensure(ok, message) {
  if (!ok) throw new OverlayError("RETIRE_REFUSED", message)
}

// Validate each component, including junctions above an absent restore destination.
function safe(root, name) {
  let path = root
  for (const part of name.split("/")) {
    path = join(path, part)
    const stat = lstatOrNull(path)
    ensure(!stat || stat.isDirectory() || (stat.isFile() && stat.nlink === 1), `Unsafe path: ${path}`)
  }
  return path
}

function digest(root, name) {
  const path = safe(root, name)
  const stat = lstatOrNull(path)
  if (!stat) return null
  if (stat.isFile()) return sha256(readFileSync(path))
  const files = []
  for (const [key, entry] of walkFiles(path)) {
    ensure(entry.isRegular && lstatOrNull(entry.fullPath).nlink === 1, `Unsafe entry: ${key}`)
    files.push([key, sha256(readFileSync(entry.fullPath))])
  }
  return sha256(JSON.stringify(files))
}

function owned(root, prior = false) {
  const path = safe(root, plan)
  const receipt = readOwnedReceipt(path, "ulw-plan", manifest)
  ensure(receipt?.revision === "r0" && receipt.overlayId === "ulw-three-role-skills", "Unowned ulw-plan")
  const files = walkFiles(path, { excludeName: manifest.receiptFile })
  ensure(files.size === Object.keys(receipt.files).length && files.has("SKILL.md"), "Tampered ulw-plan")
  if (prior) ensure(files.size === 12, "Expected prior 12-file r0")
  for (const [key, entry] of files) {
    ensure(entry.isRegular && sha256(readFileSync(entry.fullPath)) === receipt.files[key], `Tampered ulw-plan/${key}`)
  }
  return digest(root, plan)
}

function idle(home) {
  const paths = databases.map(name => safe(home, name)).filter(path => lstatOrNull(path))
  for (const path of paths) closeSync(openSync(path, "r+"))
  const options = { encoding: "utf8", timeout: 15000, windowsHide: true }
  if (process.platform === "win32") {
    // Node opens files with sharing enabled. Request FileShare.None before any writes.
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference='Stop'
      if ([Diagnostics.Process]::GetProcessesByName('ouroboros').Length) { throw 'ouroboros.exe running' }
      foreach ($p in (ConvertFrom-Json $env:RETIRE_PATHS)) {
        [IO.File]::Open($p,'Open','ReadWrite','None').Dispose()
      }`], { ...options, env: { ...process.env, RETIRE_PATHS: JSON.stringify(paths) } })
  } else {
    const names = execFileSync("ps", ["-A", "-o", "comm="], options)
    ensure(!/^(?:.*\/)?ouroboros\.exe$/im.test(names), "ouroboros.exe running")
  }
}

function config(root, name) {
  const bytes = readFileSync(safe(root, name))
  ensure(bytes.equals(Buffer.from(bytes.toString())), `Invalid UTF-8: ${name}`)
  return bytes.toString()
}

function snapshot(root) {
  const archive = Object.fromEntries(legacy.map(name => [name, digest(root, name)]))
  for (const name of legacy.slice(0, 3)) ensure(archive[name], `Missing ${name}`)
  const edits = configs.map(name => {
    const before = config(root, name)
    const { post, removed } = retireConfig(before, name.endsWith("jsonc"))
    return { name, before, post, removed }
  })
  return { prior: owned(root, true), archive, edits }
}

function journalData(home, stamp, snapshotData) {
  const { prior, archive, edits } = snapshotData
  const changes = edits.map(({ name, before, post, removed }) =>
    ({ name, preimage: sha256(before), postimage: sha256(post), removed }))
  return { gate: "A", home, stamp, prior, archive, changes }
}

function replace(path, before, after) {
  const staged = `${path}.${randomUUID()}`
  writeFileSync(staged, after, { flag: "wx", mode: 0o600 })
  try {
    ensure(digest(dirname(path), basename(path)) === sha256(before), `Preimage changed: ${path}`)
    renameSync(staged, path)
  } finally {
    rmSync(staged, { force: true })
  }
}

// Undo completed renames in reverse order if a later preimage check or swap fails.
function transaction(commit) {
  const undo = []
  function move(from, to) {
    ensure(!lstatOrNull(to), `Destination exists: ${to}`)
    renameSync(from, to)
    undo.push(() => renameSync(to, from))
  }
  function change(path, edit) {
    replace(path, edit.before, edit.post)
    undo.push(() => replace(path, edit.post, edit.before))
  }
  try {
    commit(move, change)
  } catch (error) {
    const failures = []
    for (const restore of undo.reverse()) {
      try { restore() } catch (failure) { failures.push(failure) }
    }
    if (failures.length) throw new AggregateError([error, ...failures], `Recovery incomplete: ${failures.join("; ")}`)
    throw error
  }
}

function apply(home, dryRun) {
  const stamp = `${Date.now()}-${randomUUID()}`
  const backup = safe(home, `backups/ouroboros-retirement-${stamp}`)
  const journal = join(backup, "journal.json")
  const state = snapshot(home)
  const record = journalData(home, stamp, state)
  const binaries = [digest(home, exe), digest(home, uv)]
  idle(home)
  ensure(isDeepStrictEqual(snapshot(home), state), "Preimage changed during preflight")
  if (dryRun) return { registrations: record.changes.map(edit => edit.removed.length) }
  mkdirSync(dirname(backup), { recursive: true })
  mkdirSync(backup, { mode: 0o700 })
  for (const name of [plan, ...configs, ...legacy]) mkdirSync(dirname(join(backup, name)), { recursive: true })
  cpSync(join(home, plan), join(backup, plan), { recursive: true })
  for (const edit of state.edits) writeFileSync(join(backup, edit.name), edit.before, { mode: 0o600 })
  ensure(owned(backup, true) === state.prior && owned(home) === state.prior, "Prior r0 changed")
  const pending = join(backup, "pending.json")
  writeFileSync(pending, JSON.stringify({ ...record, binaries }, null, 2), { mode: 0o600 })
  transaction((move, change) => {
    for (const name of legacy) {
      ensure(digest(home, name) === state.archive[name], `Archive drift: ${name}`)
      if (state.archive[name]) move(join(home, name), join(backup, name))
    }
    for (const edit of state.edits) change(join(home, edit.name), edit)
    move(pending, journal)
  })
  return { journal }
}

function check(home) {
  for (const name of legacy) ensure(!lstatOrNull(safe(home, name)), `Legacy file present: ${name}`)
  for (const name of configs) restoreConfig(config(home, name), name.endsWith("jsonc"), [])
  return owned(home)
}

function purge(home, binaries, dryRun) {
  ensure(binaries[0] && binaries[1] && isDeepStrictEqual(binaries, [digest(home, exe), digest(home, uv)]),
    "Binary ownership drift")
  const receipt = config(home, `${uv}/uv-receipt.toml`)
  const launcher = join(home, exe).replaceAll("\\", "/")
  ensure(receipt.includes(`name = "ouroboros", install-path = "${launcher}", from = "ouroboros-ai"`) &&
    digest(home, `${uv}/Scripts/ouroboros.exe`) === binaries[0], "Unowned uv launcher")
  for (const name of configs) {
    ensure(!/ouroboros\.exe|ouroboros-ai/i.test(config(home, name)), `Binary still referenced by ${name}`)
  }
  if (!dryRun) {
    rmSync(join(home, exe))
    rmSync(join(home, uv), { recursive: true })
  }
}

function recover(home, args, dryRun) {
  const journal = resolve(args.journal)
  const backup = dirname(journal)
  const stamp = /^ouroboros-retirement-(\d+-[a-f0-9-]{36})$/.exec(basename(backup))?.[1]
  ensure(stamp && journal === safe(home, `backups/ouroboros-retirement-${stamp}/journal.json`), "Invalid journal path")
  const { binaries, ...record } = JSON.parse(readFileSync(journal, "utf8"))
  const state = snapshot(backup)
  ensure(isDeepStrictEqual(record, journalData(home, stamp, state)), "Invalid Gate A journal or backup drift")
  const active = check(home)
  idle(home)
  if (args["purge-binaries"]) {
    const registration = JSON.parse(state.edits[0].before).mcpServers.ouroboros
    ensure(resolve(registration.command) === join(home, exe), "Unowned MCP launcher")
    return purge(home, binaries, dryRun)
  }
  const edits = state.edits.map(({ name, before, post, removed }) => {
    const current = config(home, name)
    const restored = sha256(current) === sha256(post) ? before : restoreConfig(current, name.endsWith("jsonc"), removed)
    return { name, before: current, post: restored }
  })
  if (dryRun) return
  const target = join(home, plan)
  const stage = `${target}.${randomUUID()}`
  const previous = `${stage}.previous`
  try {
    cpSync(join(backup, plan), stage, { recursive: true, force: false, errorOnExist: true })
    ensure(digest(dirname(stage), basename(stage)) === state.prior, "Staging drift")
    transaction((move, change) => {
      ensure(owned(home) === active, "Active r0 changed")
      move(target, previous)
      move(stage, target)
      for (const name of legacy) {
        ensure(digest(backup, name) === state.archive[name] && !lstatOrNull(safe(home, name)), `Archive drift: ${name}`)
        if (state.archive[name]) move(join(backup, name), safe(home, name))
      }
      for (const edit of edits) change(join(home, edit.name), edit)
      move(journal, join(backup, "rolled-back.json"))
    })
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  rmSync(previous, { recursive: true })
}

function main() {
  const modes = ["apply", "check", "rollback", "purge-binaries"]
  const flags = [...modes, "dry-run", "live", "confirm-purge", "json"]
  const options = Object.fromEntries(flags.map(name => [name, { type: "boolean" }]))
  const { values: args } = parseArgs({ options: { ...options, home: { type: "string" }, journal: { type: "string" } } })
  const selected = modes.filter(name => args[name])
  const dryRun = !!args["dry-run"]
  ensure(args.home && (selected.length === 1 || (!selected.length && dryRun)), "Specify --home and one mode")
  const home = realpathSync.native(args.home)
  ensure(args.live || home.toLowerCase() !== live.toLowerCase(), "Live home requires --live")
  ensure(!!args["purge-binaries"] === !!args["confirm-purge"], "Purge requires --confirm-purge")
  ensure(!!args.journal === !!(args.rollback || args["purge-binaries"]), "Invalid or missing --journal")
  const mode = selected[0] ?? "apply"
  let result
  switch (mode) {
    case "apply": result = apply(home, dryRun); break
    case "check": check(home); break
    case "rollback":
    case "purge-binaries": recover(home, args, dryRun); break
    default: throw new OverlayError("INVALID_MODE", mode)
  }
  process.stdout.write(JSON.stringify({ ok: true, mode, dryRun, ...result }) + "\n")
}

try {
  main()
} catch (error) { // no-excuse-ok: catch
  process.stderr.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) + "\n")
  process.exitCode = 1
}
