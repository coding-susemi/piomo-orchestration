import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { requiredPointers } from "../deltas/ulw-plan/scripts/seed-schema.mjs"

const OVERLAY_CLI = fileURLToPath(new URL("../overlay.mjs", import.meta.url))
const RUNTIMES = [process.execPath, "bun"]
const ENVELOPE_KEYS = [
  "ok", "exit_code", "command", "slug", "mode", "interview_status", "next", "errors", "warnings", "data",
]

function makeSnapshot({ clarity = [0.9, 0.8, 0.7], brownfield = false, extraConstraint = null } = {}) {
  const snap = {
    goal: "작업 목록 저장", task_type: "code",
    constraints: extraConstraint ? ["Offline only", extraConstraint] : ["Offline only"],
    acceptance_criteria: [{
      description: "Saves items deterministically", verify_command: "node --test",
      expected_artifacts: ["items.json"], output_assertion: "saved", verification_exempt_reason: null,
    }],
    ontology_schema: { name: "Item", description: "List item", fields: [{ name: "title", type: "string", description: "Title", required: true }] },
    evaluation_principles: [{ name: "Determinism", description: "Byte identical", weight: 1 }],
    exit_conditions: [{ name: "Green", description: "Checks pass", criteria: "exit 0" }],
    brownfield_context: { project_type: brownfield ? "brownfield" : "greenfield", context_references: [], existing_patterns: brownfield ? ["ESM scripts"] : [], existing_dependencies: [] },
    ulw_interview: {
      version: 1, brownfield_opt_in: brownfield, opt_in_ref: brownfield ? "owner:0" : null, clarity,
      owner_questions: ["Where?", "Who?", "Format?"].map((prompt, i) => ({
        id: `Q${i + 1}`, round: 1, prompt, answer: ["Disk", "Team", "JSON"][i], reply_ref: "owner:1",
      })),
      owner_sweep: { budget: "Free", stack: "Node", scale: "Local", audience: "Team", compliance: "None", safety: "No deletes" },
      non_goals: ["Sync"], provenance: [],
    },
  }
  snap.ulw_interview.provenance = requiredPointers(snap).map((pointer) =>
    pointer.startsWith("/brownfield_context/")
      ? { pointer, badge: "from-code", ref: "src/app.mjs#L1-L5", reversible: false }
      : { pointer, badge: "from-user", ref: "owner:1", reversible: false },
  )
  return snap
}

function runCli(runtime, script, args, { cwd, input } = {}) {
  const res = spawnSync(runtime, [script, ...args], { cwd, input, encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024 })
  if (res.error) throw res.error
  return res
}

function assertEnvelope(res, expectedExit, cwd) {
  assert.equal(res.status, expectedExit, `stdout=${res.stdout}\nstderr=${res.stderr}`)
  assert.equal(res.stderr, "", "seed.mjs must keep stderr empty")
  assert.equal(res.stdout.endsWith("\n"), true)
  const parsed = JSON.parse(res.stdout)
  assert.deepEqual(Object.keys(parsed), ENVELOPE_KEYS)
  assert.equal(parsed.exit_code, expectedExit)
  assert.equal(parsed.ok, expectedExit === 0)
  assert.equal(res.stdout.includes(JSON.stringify(cwd).slice(1, -1)), false, "must not leak absolute path")
  assert.doesNotMatch(res.stdout, /\bat\s+\S+\s+\(/, "must not leak stack trace")
  assert.doesNotMatch(res.stdout, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, "must not leak timestamp")
  return parsed
}

function setupBuilt(t, wsCount = 2) {
  const root = mkdtempSync(join(tmpdir(), "seed-cli-parity-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const built = join(root, "built")
  const build = runCli(process.execPath, OVERLAY_CLI, ["--build", built])
  assert.equal(build.status, 0, build.stderr)
  const scripts = join(built, "ulw-plan", "scripts")
  const workspaces = Array.from({ length: wsCount }, (_, i) => {
    const ws = join(root, `run-${i}`, "테스트 공간")
    mkdirSync(ws, { recursive: true })
    return ws
  })
  return { seedCli: join(scripts, "seed.mjs"), scaffoldCli: join(scripts, "scaffold-plan.mjs"), workspaces }
}

test("node and bun produce byte-identical deep-interview stdout, draft, Seed YAML, and approved scaffold-plan in 테스트 공간", (t) => {
  const { seedCli, scaffoldCli, workspaces: [wsNode, wsBun] } = setupBuilt(t, 2)
  const slug = "demo-app"
  const snapJson = JSON.stringify(makeSnapshot())
  const briefJson = JSON.stringify({ approach: "Use local JSON store", execution_lead: "atlas", execution_rationale: "Coordinate independent modules cleanly" })

  function runLifecycle(runtime, cwd) {
    const transcript = []
    const step = (args, exit, input) => {
      const res = runCli(runtime, seedCli, args, { cwd, input })
      const env = assertEnvelope(res, exit, cwd)
      transcript.push({ exit: res.status, stdout: res.stdout })
      return env
    }
    assert.equal(step(["--help", "--json"], 0).command, "help")
    const init = step([slug, "--deep-interview", "--json"], 0)
    const saved = step([slug, "--save", "--input", "-", "--expect-draft", init.data.draft_sha256, "--json"], 0, snapJson)
    assert.equal(saved.interview_status, "ready")
    assert.equal(step([slug, "--status", "--json"], 0).next, "seal")
    assert.equal(step([slug, "--check", "--json"], 0).data.draft_sha256, saved.data.draft_sha256)
    const sealed = step([slug, "--seal", "--json"], 0)
    assert.equal(sealed.next, "prepare_brief")

    const blocked = runCli(runtime, scaffoldCli, [slug, "--unclear"], { cwd })
    assert.equal(blocked.status, 1)
    assert.match(blocked.stderr, /PLAN_NOT_APPROVED/)
    assert.equal(existsSync(join(cwd, ".omo", "plans", `${slug}.md`)), false)

    const pinned = step([slug, "--brief", "--input", "-", "--expect-draft", sealed.data.draft_sha256, "--json"], 0, briefJson)
    const decideJson = JSON.stringify({ decision: "approve", brief_sha256: pinned.data.brief_sha256, reply_ref: "owner:2" })
    assert.equal(step([slug, "--decide", "--input", "-", "--expect-draft", pinned.data.draft_sha256, "--json"], 0, decideJson).next, "scaffold_plan")

    const draftBefore = readFileSync(join(cwd, ".omo", "drafts", `${slug}.md`))
    const scafOk = runCli(runtime, scaffoldCli, [slug, "--unclear"], { cwd })
    assert.equal(scafOk.status, 0, scafOk.stderr)
    assert.deepEqual(readFileSync(join(cwd, ".omo", "drafts", `${slug}.md`)), draftBefore)
    assert.equal(runCli(runtime, scaffoldCli, [slug], { cwd }).status, 0)
    for (const flags of [["--clear"], ["--unclear", "--reset"], ["--unclear", "--force"], ["--unclear", "--draft-only"]]) {
      const denied = runCli(runtime, scaffoldCli, [slug, ...flags], { cwd })
      assert.equal(denied.status, 1)
      assert.match(denied.stderr, /PLAN_NOT_APPROVED/)
    }
    return {
      transcript,
      draft: readFileSync(join(cwd, ".omo", "drafts", `${slug}.md`)),
      seed: readFileSync(join(cwd, ".omo", "drafts", `${slug}.seed.yaml`)),
      plan: readFileSync(join(cwd, ".omo", "plans", `${slug}.md`)),
    }
  }

  const nodeOut = runLifecycle(RUNTIMES[0], wsNode)
  const bunOut = runLifecycle(RUNTIMES[1], wsBun)
  assert.deepEqual(bunOut.transcript, nodeOut.transcript)
  assert.deepEqual(bunOut.draft, nodeOut.draft)
  assert.deepEqual(bunOut.seed, nodeOut.seed)
  assert.deepEqual(bunOut.plan, nodeOut.plan)
})

test("interview-only stops cleanly and literal --from-seed resumes identically across node and bun", (t) => {
  const { seedCli, scaffoldCli, workspaces: [wsNode, wsBun] } = setupBuilt(t, 2)
  const slug = "split-flow"
  const snapJson = JSON.stringify(makeSnapshot())

  function runSplit(runtime, cwd) {
    writeFileSync(join(cwd, "snap.json"), snapJson, "utf8")
    assertEnvelope(runCli(runtime, seedCli, [slug, "--interview-only", "--json"], { cwd }), 0, cwd)
    assertEnvelope(runCli(runtime, seedCli, [slug, "--save", "--input", "snap.json", "--json"], { cwd }), 0, cwd)
    assert.equal(assertEnvelope(runCli(runtime, seedCli, [slug, "--seal", "--json"], { cwd }), 0, cwd).next, "stop_interview")
    const blocked = runCli(runtime, scaffoldCli, [slug, "--unclear"], { cwd })
    assert.equal(blocked.status, 1)
    assert.match(blocked.stderr, /PLAN_NOT_APPROVED/)
    const badPath = assertEnvelope(runCli(runtime, seedCli, [slug, "--from-seed", `./.omo/drafts/${slug}.seed.yaml`, "--json"], { cwd }), 3, cwd)
    assert.equal(badPath.errors[0].code, "SEED_PATH_MISMATCH")
    const resumed = runCli(runtime, seedCli, [slug, "--from-seed", `.omo/drafts/${slug}.seed.yaml`, "--json"], { cwd })
    const env = assertEnvelope(resumed, 0, cwd)
    assert.equal(env.mode, "from-seed")
    assert.equal(env.next, "prepare_brief")
    const repeated = runCli(runtime, seedCli, ["--from-seed", `.omo/drafts/${slug}.seed.yaml`, "--json"], { cwd })
    assertEnvelope(repeated, 0, cwd)
    assert.equal(repeated.stdout, resumed.stdout)
    return { stdout: resumed.stdout, draft: readFileSync(join(cwd, ".omo", "drafts", `${slug}.md`)), seed: readFileSync(join(cwd, ".omo", "drafts", `${slug}.seed.yaml`)) }
  }

  const nodeRes = runSplit(RUNTIMES[0], wsNode)
  const bunRes = runSplit(RUNTIMES[1], wsBun)
  assert.equal(bunRes.stdout, nodeRes.stdout)
  assert.deepEqual(bunRes.draft, nodeRes.draft)
  assert.deepEqual(bunRes.seed, nodeRes.seed)
})

test("piped --input - handles >64KB JSON, empty stdin, and >1MiB cap identically on node and bun", (t) => {
  const { seedCli, workspaces: [ws] } = setupBuilt(t, 1)
  const large = JSON.stringify(makeSnapshot({ extraConstraint: "x".repeat(80_000) }))
  assert.equal(Buffer.byteLength(large) > 65_536, true)
  const cases = [
    ["large >64KB", large, 0, null],
    ["empty stdin", "", 1, "INVALID_JSON"],
    ["oversize >1MiB", " ".repeat(1_048_577), 1, "TOO_LARGE"],
  ]
  for (const [label, payload, exitCode, errorCode] of cases) {
    const out = RUNTIMES.map((rt) => {
      const res = runCli(rt, seedCli, ["pipe-test", "--score", "--input", "-", "--json"], { cwd: ws, input: payload })
      const env = assertEnvelope(res, exitCode, ws)
      if (errorCode) assert.equal(env.errors[0].code, errorCode, label)
      else assert.equal(env.data.overall_score, 0.19, label)
      return res.stdout
    })
    assert.equal(out[1], out[0], label)
  }
})

test("pre-parsed --json enforces exits 1-5 across malformed args, unready score, stale state, lock, and path escape", (t) => {
  const { seedCli, workspaces: [ws] } = setupBuilt(t, 1)
  const brownUnready = JSON.stringify(makeSnapshot({ clarity: [0.9, 0.8, 0.7, 0.6], brownfield: true }))
  const floorUnready = JSON.stringify(makeSnapshot({ clarity: [0.74, 1, 1] }))
  const table = [
    ["conflicting ops", ["--interview-only", "--from-seed", "--json"], undefined, 1, "INVALID_ARGS"],
    ["unknown flag", ["demo", "--bogus", "--json"], undefined, 1, "INVALID_ARGS"],
    ["missing input", ["demo", "--score", "--input", "--json"], undefined, 1, "INVALID_ARGS"],
    ["duplicate key", ["demo", "--score", "--input", "-", "--json"], '{"a":1,"a":2}', 1, "DUPLICATE_KEY"],
    ["absolute slug", [ws, "--status", "--json"], undefined, 1, "INVALID_SLUG"],
    ["reserved slug", ["con", "--status", "--json"], undefined, 1, "INVALID_SLUG"],
    ["bad expect-draft", ["demo", "--status", "--expect-draft", "nothex", "--json"], undefined, 1, "INVALID_ARGS"],
    ["unready brown score", ["demo", "--score", "--input", "-", "--json"], brownUnready, 2, "AMBIGUITY_HIGH"],
    ["dimension floor score", ["demo", "--score", "--input", "-", "--json"], floorUnready, 2, "DIMENSION_FLOOR"],
    ["invalid schema score", ["demo", "--score", "--input", "-", "--json"], "{}", 2, "INVALID_SCHEMA"],
    ["missing seed from-seed", ["missing", "--from-seed", "--json"], undefined, 3, "SEED_MISSING"],
    ["path traversal input", ["demo", "--score", "--input", "../outside.json", "--json"], undefined, 5, "UNSAFE_PATH"],
  ]
  for (const [label, args, input, exitCode, errorCode] of table) {
    const out = RUNTIMES.map((rt) => {
      const res = runCli(rt, seedCli, args, { cwd: ws, input })
      const env = assertEnvelope(res, exitCode, ws)
      assert.equal(env.errors[0].code, errorCode, label)
      return res.stdout
    })
    assert.equal(out[1], out[0], label)
  }

  const draftsDir = join(ws, ".omo", "drafts")
  mkdirSync(draftsDir, { recursive: true })
  writeFileSync(join(draftsDir, ".busy.seed.lock"), "")
  const locked = RUNTIMES.map((rt) => {
    const res = runCli(rt, seedCli, ["busy", "--deep-interview", "--json"], { cwd: ws })
    assert.equal(assertEnvelope(res, 4, ws).errors[0].code, "LOCKED")
    return res.stdout
  })
  assert.equal(locked[1], locked[0])
})

test("unmanaged scaffold-plan bootstrap and .md-only resolveSafeOmoPath remain intact", async (t) => {
  const { scaffoldCli, workspaces: [ws] } = setupBuilt(t, 1)
  const boot = runCli(process.execPath, scaffoldCli, ["quick-fix", "--unclear"], { cwd: ws })
  assert.equal(boot.status, 0, boot.stderr)
  assert.equal(existsSync(join(ws, ".omo", "drafts", "quick-fix.md")), true)
  assert.equal(existsSync(join(ws, ".omo", "plans", "quick-fix.md")), true)
  assert.equal(existsSync(join(ws, ".omo", "drafts", "quick-fix.seed.yaml")), false)
  const { resolveSafeOmoPath } = await import(pathToFileURL(scaffoldCli).href)
  assert.throws(() => resolveSafeOmoPath(ws, ".omo/drafts/quick-fix.seed.yaml"), /only write \.md files/)
})
