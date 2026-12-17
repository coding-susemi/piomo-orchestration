import { validateExecutionLead } from "./execution-plan.mjs"
import { verifyBinding } from "./seed-contract.mjs"
import { isManagedDraft, parseDraft } from "./seed-draft.mjs"
import { paths, readRegular, validateSlug } from "./seed-files.mjs"
import { SeedError, assertValidString, canonicalJson, sha256 } from "./seed-json.mjs"

function fail(code) {
  throw new SeedError(code, code)
}

function line(value) {
  if (!assertValidString(value, "INVALID_SCHEMA").trim() || value.trim() !== value) fail("INVALID_SCHEMA")
  return value
}

export function briefDigest({ slug, seed_sha256, approach, execution_lead, execution_rationale, review_origin }) {
  validateSlug(slug)
  if (!/^[a-f0-9]{64}$/.test(line(seed_sha256)) ||
      !["default", "explicit", "declined"].includes(review_origin)) fail("INVALID_SCHEMA")
  const lead = line(execution_lead)
  const rationale = line(execution_rationale)
  const parsed = validateExecutionLead(`## TL;DR\nExecution lead: ${lead}\nExecution rationale: ${rationale}\n`)
  if (!parsed.ok || parsed.lead !== lead || parsed.rationale !== rationale) fail("INVALID_SCHEMA")
  return sha256(canonicalJson([1, slug, seed_sha256, line(approach), lead, rationale, review_origin]))
}

function digest(draft, brief) {
  return briefDigest({
    ...brief, slug: draft.slug, seed_sha256: draft.seed_sha256, review_origin: draft.checkpoint.review_origin,
  })
}

function requirePlanningMode(draft) {
  if (draft.interview_status !== "sealed" || !["deep-interview", "from-seed"].includes(draft.mode)) {
    fail("PLAN_NOT_APPROVED")
  }
}

export function applyBrief(draft, input) {
  requirePlanningMode(draft)
  if (!["drafting", "awaiting-approval"].includes(draft.status)) fail("DRAFT_CONFLICT")
  const { approach, execution_lead, execution_rationale } = input ?? {}
  const brief = { approach, execution_lead, execution_rationale }
  return {
    ...brief, status: "awaiting-approval",
    checkpoint: { ...draft.checkpoint, brief_sha256: digest(draft, brief), decision: null, reply_ref: null },
  }
}

function launched(text) {
  const frontmatter = text.split(/^---\r?$/m, 2)[1]
  return /^(?:review_round_id|[ \t]+(?:launch_id|session|round_id|result)):[ \t]*(?!null[ \t]*\r?$)\S|^[ \t]+status:[ \t]*(?!pending[ \t]*\r?$)\S/m.test(frontmatter)
}

export function applyDecision(draft, input, text) {
  requirePlanningMode(draft)
  const { decision, brief_sha256, reply_ref } = input ?? {}
  if (draft.status !== "awaiting-approval" || brief_sha256 !== draft.checkpoint.brief_sha256 ||
      brief_sha256 !== digest(draft, draft)) fail("DRAFT_CONFLICT")
  const checkpoint = { ...draft.checkpoint, decision, reply_ref: line(reply_ref) }
  switch (decision) {
    case "approve": return { status: "approved", checkpoint }
    case "approve-skip-review":
      if (checkpoint.review_origin === "explicit" || launched(text)) fail("REVIEW_REQUIRED")
      return { status: "approved", checkpoint, review_required: false, "pending-action": `write .omo/plans/${draft.slug}.md` }
    case "change": return { status: "drafting", checkpoint }
    default: fail("INVALID_SCHEMA")
  }
}

// Recompute from the persisted fields, never just trust a copied approval status.
export function checkApproval(draft) {
  const { review_origin, brief_sha256, decision, reply_ref } = draft.checkpoint
  const skip = decision === "approve-skip-review"
  if (skip && review_origin === "explicit") fail("REVIEW_REQUIRED")
  if (draft.review_required !== (!skip && review_origin !== "declined")) fail("DRAFT_CORRUPT")
  if (draft.status === "drafting" && brief_sha256 === undefined && decision === undefined) return
  requirePlanningMode(draft)
  if (brief_sha256 !== digest(draft, draft)) fail("DRAFT_CONFLICT")
  if (draft.status === "awaiting-approval" && decision === null && reply_ref === null) return
  if (typeof reply_ref !== "string" || !reply_ref.trim()) fail("PLAN_NOT_APPROVED")
  if (draft.status === "drafting" && decision === "change") return
  if (draft.status !== "approved" || !(skip || decision === "approve")) fail("PLAN_NOT_APPROVED")
}

export function assertPlanAllowed(cwd, options) {
  const { slug, intent = "unspecified", reset, force, draftOnly } = options
  const files = paths(cwd, slug)
  const bytes = readRegular(files.draft)
  if (bytes === null || !isManagedDraft(bytes)) return
  const draft = parseDraft(bytes, { slug })
  requirePlanningMode(draft)
  if (reset || force || draftOnly || !["unclear", "unspecified"].includes(intent) || draft.intent !== "unclear" ||
      draft.status !== "approved" || draft.approval_status !== "approved") fail("PLAN_NOT_APPROVED")
  verifyBinding(draft, readRegular(files.seed))
  checkApproval(draft)
  return draft.intent
}
