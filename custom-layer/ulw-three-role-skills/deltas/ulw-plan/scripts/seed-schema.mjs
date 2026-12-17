import { normalizeCriterion, validateArtifact } from "./seed-ac.mjs"
import { SeedError, assertValidString } from "./seed-json.mjs"

const BADGES = new Set([
  "from-code", "from-user", "from-research", "from-goal",
  "convention", "default", "assumption", "out-of-scope",
])

function invalid(pointer, reason) {
  throw new SeedError("INVALID_SCHEMA", `${pointer || "Snapshot"}: ${reason}`)
}

// Rebuild in schema order so JSON key order never affects the sealed YAML.
function record(fields) {
  const names = Object.keys(fields)
  return (value, pointer) => {
    if (value === null || typeof value !== "object" || Array.isArray(value) ||
        ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
      invalid(pointer, "expected a mapping")
    }
    if (Object.keys(value).length !== names.length || names.some((key) => !Object.hasOwn(value, key))) {
      invalid(pointer, `expected exactly ${names.join(", ")}`)
    }
    return Object.fromEntries(names.map((key) => [key, fields[key](value[key], `${pointer}/${key}`)]))
  }
}

function sequence(parse) {
  return (value, pointer) => {
    if (!Array.isArray(value) || Object.keys(value).length !== value.length) invalid(pointer, "expected a sequence")
    return Array.from(value, (item, i) => parse(item, `${pointer}/${i}`))
  }
}

function text(value, pointer) {
  if (!assertValidString(value, "INVALID_SCHEMA", pointer).trim()) invalid(pointer, "expected nonblank text")
  return value
}

function nullableText(value, pointer) {
  return value === null ? null : assertValidString(value, "INVALID_SCHEMA", pointer)
}

function finite(value, pointer) {
  if (!Number.isFinite(value)) invalid(pointer, "expected a finite number")
  return value
}

function boolean(value, pointer) {
  if (typeof value !== "boolean") invalid(pointer, "expected a boolean")
  return value
}

// Python's verify_exemption_reason maps to verification_exempt_reason at the
// primitive boundary. Snapshots and sealed Seeds use only the latter spelling.
const criterion = record({
  description: text, verify_command: nullableText, expected_artifacts: sequence(text),
  output_assertion: nullableText, verification_exempt_reason: nullableText,
})

const parseSnapshot = record({
  goal: text,
  task_type: text,
  constraints: sequence(text),
  acceptance_criteria: sequence((value, pointer) => normalizeCriterion(criterion(value, pointer))),
  ontology_schema: record({
    name: text, description: text,
    fields: sequence(record({ name: text, type: text, description: text, required: boolean })),
  }),
  evaluation_principles: sequence(record({
    name: text, description: text,
    weight(value, pointer) {
      if (finite(value, pointer) < 0) invalid(pointer, "expected a nonnegative weight")
      return value
    },
  })),
  exit_conditions: sequence(record({ name: text, description: text, criteria: text })),
  brownfield_context: record({
    project_type: text, context_references: sequence(text),
    existing_patterns: sequence(text), existing_dependencies: sequence(text),
  }),
  ulw_interview: record({
    version: finite, brownfield_opt_in: boolean, opt_in_ref: nullableText, clarity: sequence(finite),
    owner_questions: sequence(record({
      id: text, round: finite, prompt: text, answer: nullableText, reply_ref: nullableText,
    })),
    owner_sweep: record({ budget: text, stack: text, scale: text, audience: text, compliance: text, safety: text }),
    non_goals: sequence(text),
    provenance: sequence(record({ pointer: text, badge: text, ref: text, reversible: boolean })),
  }),
})

// Each decision is one provenance unit (including an AC's whole verification
// contract). Questions and opt-in already carry their own owner receipts.
export function requiredPointers(snapshot) {
  const { ontology_schema, brownfield_context, ulw_interview } = snapshot
  const pointers = ["/goal", "/task_type", "/ontology_schema"]
  function decisions(path, values) {
    for (const key of Object.keys(values)) pointers.push(`${path}/${key}`)
  }
  for (const key of ["constraints", "acceptance_criteria", "evaluation_principles", "exit_conditions"]) {
    decisions(`/${key}`, snapshot[key])
  }
  decisions("/ontology_schema/fields", ontology_schema.fields)
  decisions("/brownfield_context/existing_patterns", brownfield_context.existing_patterns)
  decisions("/brownfield_context/existing_dependencies", brownfield_context.existing_dependencies)
  decisions("/ulw_interview/owner_sweep", ulw_interview.owner_sweep)
  decisions("/ulw_interview/non_goals", ulw_interview.non_goals)
  return pointers.sort()
}

function checkCodeRef(ref, pointer) {
  const match = /^([^#]+)#L([1-9]\d*)-L([1-9]\d*)$/.exec(ref)
  if (!match || !Number.isSafeInteger(Number(match[3])) || Number(match[2]) > Number(match[3])) {
    invalid(pointer, "expected path#Lstart-Lend with ordered positive line numbers")
  }
  try {
    validateArtifact(match[1])
  } catch (error) {
    if (!(error instanceof SeedError)) throw error
    invalid(pointer, "expected a portable workspace-relative source path")
  }
}

function checkProvenance(snapshot) {
  const { provenance, brownfield_opt_in } = snapshot.ulw_interview
  const expected = requiredPointers(snapshot)
  const path = "/ulw_interview/provenance"
  if (provenance.length !== expected.length) invalid(path, "expected one entry per decision")
  let hasCodeContext = false
  for (const [i, entry] of provenance.entries()) {
    if (entry.pointer !== expected[i]) invalid(`${path}/${i}/pointer`, `expected ${expected[i]}`)
    if (!BADGES.has(entry.badge)) invalid(`${path}/${i}/badge`, "unknown provenance badge")
    if (entry.badge === "default" && !entry.reversible) invalid(`${path}/${i}`, "defaults must be reversible")
    if (brownfield_opt_in && entry.badge === "from-code") {
      checkCodeRef(entry.ref, `${path}/${i}/ref`)
      if (entry.pointer.startsWith("/brownfield_context/")) hasCodeContext = true
    }
  }
  if (brownfield_opt_in && !hasCodeContext) invalid(path, "brownfield context requires from-code evidence")
}

export function validateSnapshot(input) {
  const snapshot = parseSnapshot(input, "")
  if (!snapshot.acceptance_criteria.length) invalid("/acceptance_criteria", "expected at least one criterion")
  const { ulw_interview: interview, brownfield_context: context } = snapshot
  const brown = interview.brownfield_opt_in
  if (interview.version !== 1) invalid("/ulw_interview/version", "expected version 1")
  if (brown ? !interview.opt_in_ref?.trim() : interview.opt_in_ref !== null) {
    invalid("/ulw_interview/opt_in_ref", "expected a receipt only for explicit brownfield opt-in")
  }
  if (context.project_type !== (brown ? "brownfield" : "greenfield") || context.context_references.length ||
      (!brown && (context.existing_patterns.length || context.existing_dependencies.length))) {
    invalid("/brownfield_context", "context must match opt-in and context_references must be empty")
  }
  if (interview.clarity.length !== (brown ? 4 : 3)) invalid("/ulw_interview/clarity", "wrong dimension count")
  const questions = interview.owner_questions
  if (questions.length > 5) invalid("/ulw_interview/owner_questions", "at most five questions")
  for (const [i, { id, round }] of questions.entries()) {
    const previous = i === 0 ? 1 : questions[i - 1].round
    if (id !== `Q${i + 1}` || ![1, 2].includes(round) || round < previous || (i === 0 && round !== 1)) {
      invalid(`/ulw_interview/owner_questions/${i}`, "expected sequential Q1..Q5 in rounds 1..2")
    }
  }
  checkProvenance(snapshot)
  return snapshot
}
