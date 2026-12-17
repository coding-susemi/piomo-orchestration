import assert from "node:assert/strict"
import test from "node:test"
import { round4, scoreSnapshot } from "../deltas/ulw-plan/scripts/ambiguity.mjs"
import { semanticAcKey } from "../deltas/ulw-plan/scripts/seed-ac.mjs"
import { canonicalJson, parseStrictJson } from "../deltas/ulw-plan/scripts/seed-json.mjs"
import { requiredPointers, validateSnapshot } from "../deltas/ulw-plan/scripts/seed-schema.mjs"
import { parseYaml, renderYaml } from "../deltas/ulw-plan/scripts/seed-yaml.mjs"

function snapshot(clarity = [0.9, 0.8, 0.7], brownfield = false) {
  const value = {
    goal: "목록을 저장한다",
    task_type: "code",
    constraints: ["Local only"],
    acceptance_criteria: [{
      description: "Tasks can be created", verify_command: "python -m pytest tests/test_tasks.py -q",
      expected_artifacts: [], output_assertion: null, verification_exempt_reason: null,
    }],
    ontology_schema: {
      name: "Task", description: "One list entry",
      fields: [{ name: "title", type: "string", description: "Display label", required: true }],
    },
    evaluation_principles: [{ name: "Durability", description: "Tasks survive restart", weight: 1 }],
    exit_conditions: [{ name: "Reload", description: "Reopen the list", criteria: "Same entries" }],
    brownfield_context: {
      project_type: brownfield ? "brownfield" : "greenfield", context_references: [],
      existing_patterns: brownfield ? ["File storage"] : [], existing_dependencies: [],
    },
    ulw_interview: {
      version: 1, brownfield_opt_in: brownfield, opt_in_ref: brownfield ? "owner:1" : null, clarity,
      owner_questions: ["Where?", "Who?", "Format?"].map((prompt, i) => ({
        id: `Q${i + 1}`, round: 1, prompt, answer: ["Disk", "Team", "JSON"][i], reply_ref: "owner:2",
      })),
      owner_sweep: {
        budget: "Free", stack: "Python", scale: "100 entries",
        audience: "Team", compliance: "Internal", safety: "No deletes",
      },
      non_goals: ["Sync"], provenance: [],
    },
  }
  value.ulw_interview.provenance = requiredPointers(value).map((pointer) =>
    pointer.startsWith("/brownfield_context/")
      ? { pointer, badge: "from-code", ref: "src/store.py#L1-L22", reversible: false }
      : { pointer, badge: "from-user", ref: "owner:2", reversible: false })
  return value
}

for (const [clarity, brown, expected, stage] of [
  [[0.9, 0.8, 0.7], false, 0.19, "ready"],
  [[0.9, 0.8, 0.7, 0.6], true, 0.22, "refined"],
  [[1, 1, 1, 0.6], true, 0.06, "ready"],
  // Python 3.12 sum gives 0.2000 here; left-to-right addition gives 0.2001.
  [[0.75, 0.6665, 1], false, 0.2, "ready"],
  [[1, 0.65, 1], false, 0.105, "ready"],
]) {
  test(`${brown ? "Brown" : "Green"} [${clarity}] -> ${expected} (${stage})`, () => {
    const score = scoreSnapshot(snapshot(clarity, brown))
    assert.equal(score.overall_score, expected)
    assert.equal(score.gate_score, expected)
    assert.equal(score.milestone, stage)
    assert.equal(score.ready, stage === "ready")
    assert.deepEqual(score.blockers, [])
  })
}

test("round4 matches Python round(x, 4) on all 16 exact ties and nearby non-ties", () => {
  assert.deepEqual(Array.from({ length: 16 }, (_, i) => round4((2 * i + 1) / 32)), [
    0.0312, 0.0938, 0.1562, 0.2188, 0.2812, 0.3438, 0.4062, 0.4688,
    0.5312, 0.5938, 0.6562, 0.7188, 0.7812, 0.8438, 0.9062, 0.9688,
  ])
  assert.deepEqual([0.00005, 0.00015, 0.031249999999999997, 0.03125000000000001, 0.20005].map(round4),
    [0.0001, 0.0001, 0.0312, 0.0313, 0.2001])
})

test("unrounded dimension floors veto numeric readiness without concealing the raw milestone", () => {
  for (const clarity of [[0.74, 1, 1], [0.749999, 1, 1], [1, 0.649999, 1], [1, 1, 0.699999], [1, 1, 1, 0.599999]]) {
    const score = scoreSnapshot(snapshot(clarity, clarity.length === 4))
    assert.deepEqual(score.blockers.map((b) => b.code), ["DIMENSION_FLOOR"])
    assert.equal(score.numeric_milestone, "ready")
    assert.equal(score.milestone, "blocked")
    assert.equal(score.gate_score, 0.21)
    assert.equal(score.ready, false)
  }
})

test("clamping warns, never lowers a high gate, and preserves milestone boundaries", () => {
  for (const [clarity, expected, stage] of [
    [[1.2, 1, 1], 0, "ready"], [[1, -1, 1], 0.3, "refined"],
    [[-1, 1, 1], 0.4, "progress"], [[-1, 0, 1], 0.7, "initial"],
  ]) {
    const score = scoreSnapshot(snapshot(clarity))
    assert.equal(score.gate_score, expected)
    assert.equal(score.numeric_milestone, stage)
    assert.deepEqual(score.warnings.map((w) => w.code), ["CLARITY_CLAMPED"])
  }
})

test("blank Q1, an absent receipt or fewer than three questions cannot unlock sealing", () => {
  for (const change of [{ answer: "   " }, { answer: null }, { reply_ref: null }, null]) {
    const value = snapshot()
    const questions = value.ulw_interview.owner_questions
    if (change) Object.assign(questions[0], change)
    else questions.pop()
    const score = scoreSnapshot(value)
    assert.equal(score.gate_score, 0.21)
    assert.deepEqual(score.blockers.map((b) => b.code), ["OWNER_UNANSWERED"])
    assert.equal(score.ready, false)
  }
})

test("a second round ending at Q5 can close an interview", () => {
  const value = snapshot()
  for (const id of ["Q4", "Q5"]) {
    value.ulw_interview.owner_questions.push({ id, round: 2, prompt: `Confirm ${id}?`, answer: "Yes", reply_ref: "owner:4" })
  }
  assert.equal(scoreSnapshot(value).ready, true)
})

test("artifacts alone cannot verify an AC; an explicit exemption warns but does not block", () => {
  for (const [reason, ready] of [["NONE", false], ["Requires owner inspection", true]]) {
    const value = snapshot()
    Object.assign(value.acceptance_criteria[0], {
      verify_command: "NONE", expected_artifacts: ["report.txt"], verification_exempt_reason: reason,
    })
    const score = scoreSnapshot(value)
    assert.equal(score.ready, ready)
    assert.equal(score.gate_score, ready ? 0.19 : 0.21)
    assert.deepEqual(score.blockers.map((b) => b.code), ready ? [] : ["AC_UNVERIFIABLE"])
    assert.deepEqual(score.warnings.map((w) => w.code), ready ? ["AC_EXEMPT"] : [])
  }
})

test("null-prototype snapshots preserve the five normalized AC fields and semantic key across YAML", () => {
  const value = snapshot()
  const criterion = value.acceptance_criteria[0]
  criterion.output_assertion = "NONE"
  const result = validateSnapshot(parseStrictJson(canonicalJson(value)))
  assert.deepEqual(result.acceptance_criteria[0], { ...criterion, output_assertion: null })
  assert.equal(semanticAcKey(result.acceptance_criteria[0]), "ac_8f7b11f5ad4738e6")
  assert.equal(renderYaml(validateSnapshot(parseYaml(renderYaml(result)))), renderYaml(result))
})

test("nonempty artifacts and literal assertions survive validation in the semantic AC identity", () => {
  const value = snapshot()
  Object.assign(value.acceptance_criteria[0], {
    description: "한국어 기준 통과", verify_command: "node --test",
    expected_artifacts: ["./결과 파일.txt", "가".repeat(85)], output_assertion: "통과",
  })
  assert.equal(semanticAcKey(validateSnapshot(value).acceptance_criteria[0]), "ac_f339115de3177bae")
})

test("all eight provenance badges are preserved on decisions", () => {
  const value = snapshot()
  for (const badge of ["from-user", "from-code", "from-research", "from-goal", "convention", "default", "assumption", "out-of-scope"]) {
    Object.assign(value.ulw_interview.provenance[0], { badge, reversible: true })
    assert.equal(validateSnapshot(value).ulw_interview.provenance[0].badge, badge)
  }
})

test("provenance covers each decision once in pointer order, including all six sweep axes", () => {
  const result = validateSnapshot(snapshot([1, 1, 1, 1], true))
  assert.deepEqual(result.ulw_interview.provenance.map((item) => item.pointer), [
    "/acceptance_criteria/0", "/brownfield_context/existing_patterns/0", "/constraints/0",
    "/evaluation_principles/0", "/exit_conditions/0", "/goal", "/ontology_schema",
    "/ontology_schema/fields/0", "/task_type", "/ulw_interview/non_goals/0",
    "/ulw_interview/owner_sweep/audience", "/ulw_interview/owner_sweep/budget",
    "/ulw_interview/owner_sweep/compliance", "/ulw_interview/owner_sweep/safety",
    "/ulw_interview/owner_sweep/scale", "/ulw_interview/owner_sweep/stack",
  ])
})

test("closed Snapshot rejects wrong shapes, extra keys, empty maps and forged AC identity", () => {
  for (const change of [
    (s) => { s.extra = true }, (s) => { s.goal = {} }, (s) => { s.ontology_schema.fields = [{}] },
    (s) => { s.evaluation_principles[0].weight = {} }, (s) => { s.exit_conditions[0].extra = true },
    (s) => { s.acceptance_criteria = [] }, (s) => { s.acceptance_criteria[0] = "legacy" },
    (s) => { delete s.acceptance_criteria[0].verify_command }, (s) => { s.acceptance_criteria[0].expected_artifacts = [{}] },
    ...["text", "id", "semantic_ac_key", "verify_exemption_reason"].map((key) => (s) => { s.acceptance_criteria[0][key] = "x" }),
    (s) => { s.ulw_interview = {} }, (s) => { s.ulw_interview.version = 2 },
    (s) => { s.ulw_interview.owner_questions[0].round = 2 }, (s) => { s.ulw_interview.owner_questions[1].id = "Q3" },
    (s) => { s.ulw_interview.owner_questions[2].round = 3 }, (s) => { delete s.ulw_interview.owner_sweep.scale },
    (s) => { s.ulw_interview.clarity = [1, 1, 1, 1] }, (s) => { s.ulw_interview.clarity[0] = Infinity },
    (s) => { s.ulw_interview.clarity[1] = "1" }, (s) => { s.brownfield_context.project_type = "brownfield" },
  ]) {
    const value = snapshot()
    change(value)
    assert.throws(() => validateSnapshot(value), { code: "INVALID_SCHEMA" }, String(change))
  }
})

test("missing, duplicate, foreign, unordered or map provenance fails closed", () => {
  for (const change of [
    (u) => { u.provenance = { "/goal": "from-user" } }, (u) => u.provenance.pop(),
    (u) => u.provenance.reverse(), (u) => { u.provenance[1] = u.provenance[0] },
    (u) => { u.provenance[0].pointer = "/other" }, (u) => { u.provenance[1].badge = "guess" },
    (u) => { u.provenance[0].badge = "default" },
    (u) => { u.provenance[0].reversible = "true" }, (u) => { u.provenance[0].ref = " " },
  ]) {
    const value = snapshot()
    change(value.ulw_interview)
    assert.throws(() => validateSnapshot(value), { code: "INVALID_SCHEMA" }, String(change))
  }
})

test("brownfield requires explicit opt-in and portable, ordered code line evidence", () => {
  for (const change of [
    (s) => { s.ulw_interview.opt_in_ref = null }, (s) => { s.ulw_interview.brownfield_opt_in = false },
    (s) => { s.brownfield_context.context_references = ["other"] },
    (s) => { s.ulw_interview.provenance.find((p) => p.badge === "from-code").badge = "from-goal" },
    ...["store.py", "f#L2-L1", "f#L0-L2", "../f#L1-L2", "/tmp/f#L1-L2"].map((ref) =>
      (s) => { s.ulw_interview.provenance.find((p) => p.badge === "from-code").ref = ref }),
  ]) {
    const value = snapshot([1, 1, 1, 1], true)
    change(value)
    assert.throws(() => validateSnapshot(value), { code: "INVALID_SCHEMA" }, String(change))
  }
})
