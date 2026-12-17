import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { assertPlanAllowed, briefDigest } from "../deltas/ulw-plan/scripts/seed-approval.mjs"
import { buildSeed, readSeed } from "../deltas/ulw-plan/scripts/seed-contract.mjs"
import { paths } from "../deltas/ulw-plan/scripts/seed-files.mjs"
import { sha256 } from "../deltas/ulw-plan/scripts/seed-json.mjs"
import { requiredPointers } from "../deltas/ulw-plan/scripts/seed-schema.mjs"
import { runSeedState } from "../deltas/ulw-plan/scripts/seed-state.mjs"
import { parseYaml, renderYaml } from "../deltas/ulw-plan/scripts/seed-yaml.mjs"

const slug = "notes"
const seedPath = ".omo/drafts/notes.seed.yaml"
const brief = { approach: "Local files", execution_lead: "atlas", execution_rationale: "Coordinate two streams" }
const approve = brief_sha256 => ({ decision: "approve", brief_sha256, reply_ref: "owner:4" })

function snapshot() {
  const value = {
    goal: "노트 저장", task_type: "code", constraints: ["Offline"],
    acceptance_criteria: [{
      description: "Notes persist", verify_command: "node --test", expected_artifacts: ["notes.json"],
      output_assertion: "saved", verification_exempt_reason: null,
    }],
    ontology_schema: { name: "Note", description: "Text", fields: [] },
    evaluation_principles: [], exit_conditions: [],
    brownfield_context: { project_type: "greenfield", context_references: [], existing_patterns: [], existing_dependencies: [] },
    ulw_interview: {
      version: 1, brownfield_opt_in: false, opt_in_ref: null, clarity: [0.9, 0.8, 0.7],
      owner_questions: ["Where?", "Who?", "Format?"].map((prompt, i) => ({
        id: `Q${i + 1}`, round: 1, prompt, answer: ["Disk", "Team", "JSON"][i], reply_ref: "owner:1",
      })),
      owner_sweep: { budget: "Free", stack: "JS", scale: "Small", audience: "Team", compliance: "Local", safety: "Keep files" },
      non_goals: [], provenance: [],
    },
  }
  value.ulw_interview.provenance = requiredPointers(value).map(pointer =>
    ({ pointer, badge: "from-user", ref: "owner:1", reversible: false }))
  return value
}

function workspace(name, scenario) {
  test(name, () => {
    const cwd = mkdtempSync(join(tmpdir(), "seed-승인-"))
    try {
      const files = paths(cwd, slug)
      const run = (command, input, options = {}) => runSeedState({ cwd, slug, command, input, ...options })
      const plan = options => assertPlanAllowed(cwd, { slug, ...options })
      const seal = (mode = "deep-interview", review = "default") => {
        run(mode, null, { review })
        run("save", snapshot())
        return run("seal")
      }
      const pin = state => run("brief", brief, { expectDraft: state.draft_sha256 })
      const decide = (state, decision) => run("decide", { ...approve(state.brief_sha256), decision },
        { expectDraft: state.draft_sha256 })
      scenario({ files, run, plan, seal, pin, decide })
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
}

workspace("deep-interview binds exact Seed bytes and allows only approved unclear or inherited intent", ctx => {
  const { files, run, plan, seal, pin, decide } = ctx
  const sealed = seal()
  assert.equal(sealed.next, "prepare_brief")
  const bytes = readFileSync(files.seed)
  assert.equal(sealed.seed_sha256, sha256(bytes))
  const seed = parseYaml(bytes.toString())
  assert.deepEqual({ ...seed.metadata }, {
    version: "1.0.0", interview_id: "ulw-plan:notes", ambiguity_score: 0.19,
    gate_forced: false, generation_mode: "normal", degraded: false, unresolved_slots: [],
  })
  const ac = seed.acceptance_criteria[0]
  assert.match(ac.semantic_ac_key, /^ac_[0-9a-f]{16}$/)
  assert.deepEqual({ ...ac }, { ...snapshot().acceptance_criteria[0], semantic_ac_key: ac.semantic_ac_key })
  const pending = pin(sealed)
  assert.throws(() => plan({ intent: "unclear" }), { code: "PLAN_NOT_APPROVED" })
  assert.equal(pending.brief_sha256, sha256(JSON.stringify([1, slug, sealed.seed_sha256, "Local files",
    "atlas", "Coordinate two streams", "default"])))
  decide(pending, "approve")
  assert.equal(run("check").next, "scaffold_plan")
  assert.equal(plan({ intent: "unclear" }), "unclear")
  assert.equal(plan({}), "unclear")
  for (const flags of [{ reset: true }, { force: true }, { draftOnly: true }, { intent: "clear" }]) {
    assert.throws(() => plan(flags), { code: "PLAN_NOT_APPROVED" })
  }
})

workspace("interview-only stops without plan; literal from-seed resumes once and preserves approval", ctx => {
  const { files, run, plan, seal, pin, decide } = ctx
  assert.equal(seal("interview-only").next, "stop_interview")
  assert.throws(() => plan({}), { code: "PLAN_NOT_APPROVED" })
  assert.equal(existsSync(files.plan), false)
  assert.throws(() => run("from-seed", null, { seedPath: `./${seedPath}` }), { code: "SEED_PATH_MISMATCH" })
  const resume = () => run("from-seed", null, { seedPath })
  const state = resume()
  assert.equal(state.mode, "from-seed")
  assert.equal(state.next, "prepare_brief")
  const approved = decide(pin(state), "approve-skip-review")
  assert.equal(resume().draft_sha256, approved.draft_sha256)
  assert.equal(plan({}), "unclear")
})

workspace("identical init is a no-op; conflicting mode and two new rounds cannot replace it", ({ run }) => {
  const first = run("deep-interview")
  assert.deepEqual(run("deep-interview"), first)
  assert.throws(() => run("interview-only"), { code: "DRAFT_CONFLICT" })
  const input = snapshot()
  input.ulw_interview.owner_questions[2].round = 2
  assert.throws(() => run("save", input), { code: "QUESTION_LEDGER" })
})

workspace("QUESTION_LEDGER rejects dropped Q1, rewritten prompts, and changed answers without new receipts", ({ run }) => {
  run("deep-interview")
  run("save", snapshot())
  for (const mutate of [q => q.shift(), q => q.reverse(), q => { q[0].prompt = "Why?" },
    q => { q[0].answer = "USB" }, q => { q[0].reply_ref = null }]) {
    const input = snapshot()
    mutate(input.ulw_interview.owner_questions)
    assert.throws(() => run("save", input), { code: "QUESTION_LEDGER" })
  }
  const revised = snapshot()
  Object.assign(revised.ulw_interview.owner_questions[0], { answer: "USB", reply_ref: "owner:2" })
  revised.ulw_interview.owner_questions.push({ id: "Q4", round: 2, prompt: "Backup?", answer: null, reply_ref: null })
  assert.equal(run("save", revised).interview_status, "waiting-owner")
  revised.ulw_interview.clarity[0] = 0
  assert.equal(run("save", revised).interview_status, "blocked")
  assert.throws(() => run("seal"), { code: "AMBIGUITY_HIGH" })
})

workspace("finish_seal resumes identical Seed only; conflicting bytes yield SEED_CONFLICT", ({ run, files }) => {
  run("deep-interview")
  run("save", snapshot())
  const yaml = renderYaml(buildSeed(slug, snapshot()))
  writeFileSync(files.seed, yaml + "\n")
  assert.throws(() => run("seal"), { code: "SEED_CONFLICT" })
  assert.equal(readFileSync(files.seed, "utf8"), yaml + "\n")
  writeFileSync(files.seed, yaml)
  assert.equal(run("status").next, "finish_seal")
  assert.equal(run("seal").action, "finish_seal")
  assert.equal(run("check").next, "prepare_brief")
})

workspace("bound altered YAML is STALE_SEED; missing and orphaned Seed cannot pass check", ({ run, files, seal }) => {
  seal()
  const bytes = readFileSync(files.seed)
  writeFileSync(files.seed, bytes.toString().replace("노트 저장", "changed"))
  assert.throws(() => run("check"), { code: "STALE_SEED" })
  unlinkSync(files.seed)
  assert.throws(() => run("status"), { code: "SEED_MISSING" })
  unlinkSync(files.draft)
  writeFileSync(files.seed, bytes)
  assert.throws(() => run("check"), { code: "ORPHAN_SEED" })
  assert.equal(run("from-seed", null, { seedPath }).next, "prepare_brief")
})

test("readSeed rejects AC_KEY_MISMATCH, missing verify fields, stale readiness and NONCANONICAL_YAML", () => {
  const yaml = renderYaml(buildSeed(slug, snapshot()))
  for (const [bad, code] of [
    [yaml.replace(/ac_[0-9a-f]{16}/, "ac_bad"), "AC_KEY_MISMATCH"],
    [yaml.replace(/ +verify_command: .+\n/, ""), "STALE_SEED"],
    [yaml.replace("0.9\n", "0.1\n"), "STALE_SEED"],
    [yaml.trimEnd(), "NONCANONICAL_YAML"],
    [yaml.replace(/^(goal: .+\n)(task_type: .+\n)/, "$2$1"), "NONCANONICAL_YAML"],
  ]) assert.throws(() => readSeed(slug, bad), { code })
})

test("synthetic TL;DR rejects newline lead/rationale, invalid role and placeholder rationale", () => {
  for (const bad of [{ execution_lead: "atlas\n" }, { execution_lead: "agent" },
    { execution_rationale: "why\rno" }, { execution_rationale: "<fill>" }]) {
    assert.throws(() => briefDigest({ slug, seed_sha256: "a".repeat(64), review_origin: "default", ...brief, ...bad }),
      { code: "INVALID_SCHEMA" })
  }
})

workspace("brief and decision require fresh draft CAS and exact brief digest; change revokes permission", ctx => {
  const { run, seal, pin, decide, plan } = ctx
  const sealed = seal()
  const pending = pin(sealed)
  assert.throws(() => pin(sealed), { code: "DRAFT_CONFLICT" })
  assert.throws(() => decide({ ...pending, draft_sha256: sealed.draft_sha256 }, "approve"), { code: "DRAFT_CONFLICT" })
  assert.throws(() => decide({ ...pending, brief_sha256: "0".repeat(64) }, "approve"), { code: "DRAFT_CONFLICT" })
  assert.equal(decide(pending, "change").next, "prepare_brief")
  assert.throws(() => plan({}), { code: "PLAN_NOT_APPROVED" })
  assert.equal(run("check").status, "drafting")
})

for (const origin of ["explicit", "default"]) {
  workspace(`REVIEW_REQUIRED blocks skip for ${origin === "explicit" ? "explicit" : "launched"} review`, ctx => {
    const { files, seal, pin, decide, run } = ctx
    pin(seal("deep-interview", origin))
    if (origin === "default") {
      writeFileSync(files.draft, readFileSync(files.draft, "utf8").replace("launch_id: null", "launch_id: st_started"))
    }
    assert.throws(() => decide(run("status"), "approve-skip-review"), { code: "REVIEW_REQUIRED" })
  })
}

workspace("unmanaged draft retains legacy scaffold behavior", ({ run, files, plan }) => {
  run("deep-interview")
  writeFileSync(files.draft, "---\nslug: notes\nintent: clear\n---\n# Draft: notes\n")
  assert.doesNotThrow(() => plan({ intent: "clear", reset: true }))
})
