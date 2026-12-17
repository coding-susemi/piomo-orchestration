import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import {
  assembleOverlay, buildReceipt, loadManifest, resolveSourceDir, sha256, walkFiles, writeSkillTree,
} from "../overlay-core.mjs"
import { restoreConfig, retireConfig } from "../retire-jsonc.mjs"

const root = dirname(import.meta.dirname)
const manifest = loadManifest(root)
const mcp = "agent/mcp.json"
const omo = "omo.jsonc"
const skills = "agent/skills"
const plan = `${skills}/ulw-plan`
const exe = "agent/tools/bin/ouroboros.exe"
const uv = "agent/tools/uv/ouroboros-ai"
const database = "agent/ouroboros/planning.db"
const raw = '"ouroboros" /* preserve */ : {"model":"한글"}'
const url = "https://example.org/a/*not-comment*/"
const config = `{
  // keep this comment
  "profiles":{
    "one":{"[native]":{"agents":{${raw},"other":1}}},
    "two":{"[native]":{"agents":{"a":1,${raw},"b":2}}},
    "three":{"[native]":{"agents":{"a":3,${raw}}}}
  },
  "[native]":{"agents":{${raw},}},
  "url":"${url}",
}`

function tree(dir) {
  return Object.fromEntries([...walkFiles(dir)].map(([name, entry]) => [name, sha256(readFileSync(entry.fullPath))]))
}

function cli(script, args) {
  const result = spawnSync(process.execPath, [join(root, script), ...args], { encoding: "utf8", timeout: 30000 })
  assert.ifError(result.error)
  return result
}

function retire(home, ...args) {
  return cli("retire-legacy-ouroboros.mjs", ["--home", home, "--json", ...args])
}

function success(result) {
  assert.equal(result.status, 0, result.stderr)
  const data = JSON.parse(result.stdout)
  assert.equal(data.ok, true)
  return data
}

function unchanged(home, args, reason) {
  const before = tree(home)
  const result = retire(home, ...args)
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, reason)
  assert.deepEqual(tree(home), before)
}

function sandbox(body) {
  const home = mkdtempSync(join(tmpdir(), "retire-ouroboros-"))
  try {
    const ctx = { overlayRoot: root, manifest, sourceDir: resolveSourceDir(manifest) }
    const current = assembleOverlay(ctx, ["ulw-plan"]).get("ulw-plan")
    const prior = new Map([...current].filter(([key]) =>
      Object.hasOwn(manifest.baselines["ulw-plan"], key) ||
      ["scripts/execution-plan.mjs", "scripts/validate-execution-lead.mjs"].includes(key)))
    prior.set("SKILL.md", Buffer.from("# prior r0\n"))
    writeSkillTree(join(home, plan), prior, {
      fileName: manifest.receiptFile, content: buildReceipt(manifest, "ulw-plan", prior),
    })
    const put = (name, content) => {
      mkdirSync(dirname(join(home, name)), { recursive: true })
      writeFileSync(join(home, name), content)
    }
    const launcher = join(home, exe).replaceAll("\\", "/")
    put(mcp, JSON.stringify({ mcpServers: { other: { url }, ouroboros: { command: launcher } } }))
    put(omo, config)
    put("agent/agents/ouroboros.md", "agent")
    put(`${skills}/ouroboros-plan/SKILL.md`, "legacy")
    for (const [i, suffix] of ["", "-wal", "-shm"].entries()) put(database + suffix, Buffer.from([0, i, 255]))
    put(exe, "launcher")
    put(`${uv}/Scripts/ouroboros.exe`, "launcher")
    put(`${uv}/uv-receipt.toml`, `[tool]\nentrypoints = [
      { name = "ouroboros", install-path = "${launcher}", from = "ouroboros-ai" },
    ]`)
    put("agent/tools/bin/ooo.exe", "unrelated")
    body(home, put)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test("first, middle, last and only registrations leave valid strict JSON and preserve URL strings", () => {
  const original = { profiles: {} }
  const expected = { profiles: {} }
  for (const [index, keys] of ["Oa", "aOb", "abO", "O"].entries()) {
    const agents = Object.fromEntries([...keys].map(key => [key === "O" ? "ouroboros" : key, url]))
    original.profiles[index] = { agents }
    const { ouroboros, ...others } = agents
    expected.profiles[index] = { agents: others }
  }
  const { post, removed } = retireConfig(JSON.stringify(original), true)
  assert.deepEqual(JSON.parse(post), expected)
  assert.deepEqual(JSON.parse(restoreConfig(post, true, removed)), original)
})

test("rollback preserves concurrent comments and sibling edits, restores r0 receipt and exact DB sidecars", () => {
  sandbox((home, put) => {
    const read = name => readFileSync(join(home, name), "utf8")
    const before = tree(home)
    const { journal } = success(retire(home, "--apply"))
    assert.deepEqual(JSON.parse(read(mcp)), { mcpServers: { other: { url } } })
    assert.equal(read(omo).includes("ouroboros"), false)
    assert.ok(read(omo).includes("// keep this comment"))
    assert.ok(read(omo).includes(url))
    assert.equal(existsSync(join(home, database)), false)
    success(retire(home, "--check"))
    const args = ["--apply", "--only", "ulw-plan", "--target", join(home, skills)]
    const installed = cli("overlay.mjs", args)
    assert.equal(installed.status, 0, installed.stderr)
    put(omo, read(omo).replace('"other":1', '"other":42 // edited\r\n').replace('"a":3', '"a":4,'))
    const rollback = ["--rollback", "--journal", journal]
    const updated = tree(home)
    success(retire(home, ...rollback, "--dry-run"))
    assert.deepEqual(tree(home), updated)
    success(retire(home, ...rollback))
    const restored = tree(home)
    for (const [name, hash] of Object.entries(before)) if (name !== omo) assert.equal(restored[name], hash, name)
    assert.deepEqual(tree(join(home, plan)), Object.fromEntries(Object.entries(before)
      .filter(([name]) => name.startsWith(`${plan}/`)).map(([name, hash]) => [name.slice(plan.length + 1), hash])))
    assert.equal(read(omo).split(raw).length, 5)
    assert.ok(read(omo).includes('"other":42 // edited\r\n'))
    assert.ok(read(omo).includes('"a":4,'))
    const dry = cli("overlay.mjs", [...args, "--dry-run"])
    assert.equal(dry.status, 0, dry.stderr)
    console.log(dry.stdout.trim(), "exit", dry.status)
  })
})

test("live home requires opt-in even for a dry run", () => {
  const result = retire("C:/Users/USER/.omo-stable-500/home/.omo", "--dry-run")
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--live/)
})

test("bad JSONC, duplicate keys and foreign registrations fail before any backup or mutation", () => {
  sandbox((home, put) => {
    for (const [text, reason] of [
      [config + "/*", /Invalid config/],
      [config.replace('"other":1', '"other":1,"other":2'), /Duplicate/],
      [config.replace('"url"', '"other":{"ouroboros":0},"url"'), /Unexpected ouroboros/],
    ]) {
      put(omo, text)
      unchanged(home, ["--apply"], reason)
      assert.equal(existsSync(join(home, "backups")), false)
    }
  })
})

if (process.platform === "win32") {
  test("an open Windows WAL prevents any Gate A writes", () => {
    sandbox(home => {
      const fd = openSync(join(home, database + "-wal"), "r+")
      try {
        unchanged(home, ["--apply"], /EBUSY|EPERM|File\]::Open/)
        assert.equal(existsSync(join(home, "backups")), false)
      } finally {
        closeSync(fd)
      }
    })
  })
}

test("preimage drift at second config swap preserves the writer and unwinds the first swap and archives", () => {
  sandbox(home => {
    const before = tree(home)
    const path = join(home, omo)
    const writer = `
      import fs from "node:fs"
      import { syncBuiltinESMExports } from "node:module"
      const write = fs.writeFileSync
      const file = ${JSON.stringify(path)}
      fs.writeFileSync = (name, data, options) => {
        write(name, data, options)
        if (name.startsWith(file + ".")) fs.appendFileSync(file, "// sibling")
      }
      syncBuiltinESMExports()`
    const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(writer)}`,
      join(root, "retire-legacy-ouroboros.mjs"), "--apply", "--home", home], { encoding: "utf8", timeout: 30000 })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Preimage changed/)
    const after = tree(home)
    for (const [name, hash] of Object.entries(before)) if (name !== omo) assert.equal(after[name], hash, name)
    assert.equal(readFileSync(path, "utf8"), config + "// sibling")
    assert.equal(Object.keys(after).some(name => name.endsWith("/journal.json")), false)
  })
})

test("tampered active r0, unowned receipt and altered backup preimage all block rollback without writes", () => {
  sandbox((home, put) => {
    const { journal } = success(retire(home, "--apply"))
    const args = ["--rollback", "--journal", journal]
    const skill = `${plan}/SKILL.md`
    const receipt = `${plan}/${manifest.receiptFile}`
    const bytes = readFileSync(join(home, skill))
    put(skill, "tampered")
    unchanged(home, args, /Tampered ulw-plan/)
    put(skill, bytes)
    const owner = readFileSync(join(home, receipt))
    put(receipt, "{}")
    unchanged(home, args, /Unowned ulw-plan/)
    put(receipt, owner)
    writeFileSync(join(dirname(journal), omo), config + " ")
    unchanged(home, args, /backup drift/)
  })
})

test("Gate B requires confirmation, original journal and exclusive launcher ownership; keeps archive", () => {
  sandbox((home, put) => {
    const { journal } = success(retire(home, "--apply"))
    const args = ["--purge-binaries", "--journal", journal]
    unchanged(home, args, /confirm-purge/)
    args.push("--confirm-purge")
    const original = readFileSync(journal)
    writeFileSync(journal, "{}")
    unchanged(home, args, /Invalid Gate A/)
    writeFileSync(journal, original)
    put(exe, "replacement")
    unchanged(home, args, /ownership drift/)
    put(exe, "launcher")
    const before = tree(home)
    success(retire(home, ...args))
    assert.deepEqual(tree(home), Object.fromEntries(Object.entries(before)
      .filter(([name]) => name !== exe && !name.startsWith(`${uv}/`))))
    assert.equal(existsSync(join(home, uv)), false)
    assert.deepEqual(readFileSync(join(dirname(journal), database)), Buffer.from([0, 0, 255]))
  })
})
