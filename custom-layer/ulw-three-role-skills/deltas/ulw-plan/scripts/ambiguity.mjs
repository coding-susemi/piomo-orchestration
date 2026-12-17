import { validateSnapshot } from "./seed-schema.mjs"

export const MISSING_RESPONSE_AMBIGUITY_FLOOR = 0.21
const READY_THRESHOLD = 0.20
const GREEN = [0.40, 0.30, 0.30]
const BROWN = [0.35, 0.25, 0.25, 0.15]
const DIMENSIONS = [
  ["goal_clarity", 0.75],
  ["constraint_clarity", 0.65],
  ["success_criteria_clarity", 0.70],
  ["context_clarity", 0.60],
]

// In [0, 1] the only binary64 values exactly halfway between consecutive
// four-place decimals are odd multiples of 1/32. Scaling first creates false ties.
export function round4(x) {
  const units = 32 * x
  if (Number.isInteger(units) && units % 2 !== 0) {
    const k = Math.floor(10000 * x)
    return (k + k % 2) / 10000
  }
  return Number(x.toFixed(4))
}

function neumaierSum(terms) {
  let sum = 0
  let correction = 0
  for (const term of terms) {
    const next = sum + term
    correction += Math.abs(sum) >= Math.abs(term) ? (sum - next) + term : (term - next) + sum
    sum = next
  }
  return sum + correction
}

function numericMilestone(score) {
  if (score <= READY_THRESHOLD) return "ready"
  if (score <= 0.30) return "refined"
  if (score <= 0.40) return "progress"
  return "initial"
}

export function scoreSnapshot(input) {
  const { ulw_interview: interview, acceptance_criteria } = validateSnapshot(input)
  const weights = interview.brownfield_opt_in ? BROWN : GREEN
  const blockers = []
  const warnings = []
  const breakdown = {}
  const terms = weights.map((weight, i) => {
    const [dimension, floor] = DIMENSIONS[i]
    const raw = interview.clarity[i]
    const clarity = Math.min(1, Math.max(0, raw))
    const pointer = `/ulw_interview/clarity/${i}`
    if (raw !== clarity) warnings.push({ code: "CLARITY_CLAMPED", pointer, dimension, raw, clarity })
    if (clarity < floor) blockers.push({ code: "DIMENSION_FLOOR", pointer, dimension, clarity, floor })
    breakdown[dimension] = { clarity_score: clarity, weight, floor }
    return clarity * weight
  })

  const questions = "/ulw_interview/owner_questions"
  if (interview.owner_questions.length < 3) blockers.push({ code: "OWNER_UNANSWERED", pointer: questions, minimum: 3 })
  for (const [i, { id, answer, reply_ref }] of interview.owner_questions.entries()) {
    if (!answer?.trim() || !reply_ref?.trim()) {
      blockers.push({ code: "OWNER_UNANSWERED", pointer: `${questions}/${i}`, id })
    }
  }
  for (const [i, criterion] of acceptance_criteria.entries()) {
    if (criterion.verify_command) continue
    const pointer = `/acceptance_criteria/${i}`
    if (criterion.verification_exempt_reason) warnings.push({ code: "AC_EXEMPT", pointer })
    else blockers.push({ code: "AC_UNVERIFIABLE", pointer })
  }

  const overall_score = round4(1 - neumaierSum(terms))
  const gate_score = Math.max(overall_score, blockers.length ? MISSING_RESPONSE_AMBIGUITY_FLOOR : 0)
  const numeric_milestone = numericMilestone(overall_score)
  return {
    overall_score, gate_score, numeric_milestone,
    milestone: blockers.length ? "blocked" : numeric_milestone,
    ready: gate_score <= READY_THRESHOLD && !blockers.length,
    breakdown, blockers, warnings,
  }
}
