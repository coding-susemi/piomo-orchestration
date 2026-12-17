import { scoreSnapshot } from "./ambiguity.mjs"
import { applyBrief, applyDecision, checkApproval } from "./seed-approval.mjs"
import { buildSeed, readSeed, seedPath, verifyBinding } from "./seed-contract.mjs"
import { createManagedDraft, parseDraft, patchManagedDraft } from "./seed-draft.mjs"
import { atomicReplace, paths, readRegular, withLock } from "./seed-files.mjs"
import { SeedError, decodeUtf8, sha256 } from "./seed-json.mjs"
import { validateSnapshot } from "./seed-schema.mjs"
import { renderYaml } from "./seed-yaml.mjs"

function fail(code) {
  throw new SeedError(code, code)
}

function checkLedger(previous, questions) {
  if (!Array.isArray(questions)) fail("INVALID_SCHEMA")
  const lastRound = previous.at(-1)?.round ?? 0
  if (questions.length < previous.length || questions.length > 5) fail("QUESTION_LEDGER")
  for (const [i, q] of questions.entries()) {
    if (q?.id !== `Q${i + 1}` || ![1, 2].includes(q.round) ||
        q.round > lastRound + 1 || q.round < (questions[i - 1]?.round ?? 1)) fail("QUESTION_LEDGER")
    const old = previous[i]
    if (!old) continue
    if (old.round !== q.round || old.prompt !== q.prompt) fail("QUESTION_LEDGER")
    if (old.answer?.trim() && old.reply_ref?.trim()) {
      if (typeof q.answer !== "string" || !q.answer.trim() || typeof q.reply_ref !== "string" ||
          !q.reply_ref.trim() || (q.answer !== old.answer && q.reply_ref.trim() === old.reply_ref.trim())) {
        fail("QUESTION_LEDGER")
      }
    }
  }
}

function interviewStatus(snapshot, score) {
  if (score.ready) return "ready"
  if (score.blockers.some(b => b.code !== "OWNER_UNANSWERED")) return "blocked"
  const questions = snapshot.ulw_interview.owner_questions
  if (questions.some(q => !q.answer?.trim() || !q.reply_ref?.trim())) return "waiting-owner"
  return questions.length === 5 || questions.at(-1)?.round === 2 ? "blocked" : "collecting"
}

function nextStep(draft) {
  switch (draft.interview_status) {
    case "collecting": return "collect"
    case "waiting-owner": return "wait_owner"
    case "blocked": return "resolve_blockers"
    case "ready": return "seal"
    case "sealed":
      if (draft.mode === "interview-only") return "stop_interview"
      if (draft.status === "approved") return "scaffold_plan"
      return draft.status === "awaiting-approval" ? "decide" : "prepare_brief"
    default: fail("DRAFT_CORRUPT")
  }
}

function result({ draft, sha256: draft_sha256 }, extra = {}) {
  const { mode, interview_status, seed_path, seed_sha256, ambiguity_score, checkpoint, status } = draft
  return {
    mode, interview_status, next: nextStep(draft), draft_sha256, seed_path, seed_sha256, ambiguity_score,
    status, review_origin: checkpoint.review_origin, brief_sha256: checkpoint.brief_sha256 ?? null, ...extra,
  }
}

function checkDraft(draft, seed) {
  const { snapshot, review_origin } = draft.checkpoint
  if (draft.intent !== "unclear" || draft.status !== draft.approval_status ||
      !["default", "explicit", "declined"].includes(review_origin)) fail("DRAFT_CORRUPT")
  if (draft.interview_status === "sealed") {
    verifyBinding(draft, seed)
    checkApproval(draft)
    return
  }
  if (draft.mode === "from-seed" || draft.status !== "drafting" || draft.seed_path !== null ||
      draft.seed_sha256 !== null) fail("DRAFT_CORRUPT")
  if (snapshot === null) {
    if (draft.interview_status !== "collecting" || draft.ambiguity_score !== null) fail("DRAFT_CORRUPT")
    return
  }
  const score = scoreSnapshot(snapshot)
  if (draft.interview_status !== interviewStatus(snapshot, score) || draft.ambiguity_score !== score.gate_score ||
      draft.brownfield_opt_in !== snapshot.ulw_interview.brownfield_opt_in) fail("DRAFT_CORRUPT")
}

function transition(files, request) {
  const { slug, command, input, expectDraft, review = "default", brownfield = false } = request
  const bytes = readRegular(files.draft)
  const hash = bytes === null ? null : sha256(bytes)
  if (expectDraft !== undefined && expectDraft !== hash) fail("DRAFT_CONFLICT")
  if (!["default", "explicit", "declined"].includes(review)) fail("INVALID_ARGS")
  const seed = readRegular(files.seed)
  const draft = bytes === null ? null : parseDraft(bytes, { slug })
  if (draft && !draft.managed) fail("DRAFT_CONFLICT")
  const current = { draft, sha256: hash }
  const patch = changes => patchManagedDraft(files.draft, changes, { slug, expectRawSha256: hash })
  const initial = { slug, review_required: review !== "declined", brownfield_opt_in: brownfield }

  if (command === "from-seed") {
    if (request.seedPath !== seedPath(slug)) fail("SEED_PATH_MISMATCH")
    if (seed === null) fail("SEED_MISSING")
    const { snapshot, seed_sha256, ambiguity_score } = readSeed(slug, seed)
    if (!draft) {
      return result(createManagedDraft(files.draft, {
        ...initial, mode: command, interview_status: "sealed", seed_path: seedPath(slug), seed_sha256,
        ambiguity_score, brownfield_opt_in: snapshot.ulw_interview.brownfield_opt_in,
        checkpoint: { snapshot, review_origin: review },
      }))
    }
    if (draft.interview_status !== "sealed" ||
        (request.review !== undefined && review !== draft.checkpoint.review_origin)) fail("DRAFT_CONFLICT")
    checkDraft(draft, seed)
    if (draft.mode === command) return result(current)
    if (draft.status !== "drafting") fail("DRAFT_CONFLICT")
    return result(patch({ mode: command }))
  }
  if (!draft && seed !== null) fail("ORPHAN_SEED")
  if (command === "deep-interview" || command === "interview-only") {
    if (!draft) return result(createManagedDraft(files.draft, {
      ...initial, mode: command, checkpoint: { snapshot: null, review_origin: review },
    }))
    if (draft.mode !== command || draft.checkpoint.snapshot !== null || draft.brownfield_opt_in !== brownfield ||
        draft.checkpoint.review_origin !== review) fail("DRAFT_CONFLICT")
    checkDraft(draft, seed)
    if (seed !== null) fail("ORPHAN_SEED")
    return result(current)
  }
  if (!draft) fail("DRAFT_CONFLICT")
  checkDraft(draft, seed)
  const { checkpoint, interview_status } = draft
  const sealed = interview_status === "sealed"
  // A crash between the two commits must not let a subsequent save overwrite the interview.
  if (!sealed && seed !== null) {
    if (interview_status !== "ready") fail("ORPHAN_SEED")
    if (!seed.equals(Buffer.from(renderYaml(buildSeed(slug, checkpoint.snapshot))))) fail("SEED_CONFLICT")
    if (command === "status" || command === "check") return result(current, { next: "finish_seal" })
    if (command !== "seal") fail("SEED_CONFLICT")
  }
  switch (command) {
    case "status":
    case "check": return result(current)
    case "save": {
      if (sealed) fail("DRAFT_CONFLICT")
      checkLedger(checkpoint.snapshot?.ulw_interview.owner_questions ?? [], input?.ulw_interview?.owner_questions)
      const snapshot = validateSnapshot(input)
      if (snapshot.ulw_interview.brownfield_opt_in !== draft.brownfield_opt_in) fail("INVALID_SCHEMA")
      const score = scoreSnapshot(snapshot)
      return result(patch({
        checkpoint: { ...checkpoint, snapshot }, ambiguity_score: score.gate_score,
        interview_status: interviewStatus(snapshot, score),
      }), { score })
    }
    case "seal": {
      if (sealed) return result(current)
      if (interview_status !== "ready") fail("AMBIGUITY_HIGH")
      const yaml = renderYaml(buildSeed(slug, checkpoint.snapshot))
      if (seed === null) atomicReplace(files.seed, yaml, { expectRawSha256: null })
      return result(patch({ interview_status: "sealed", seed_path: seedPath(slug), seed_sha256: sha256(yaml) }),
        { action: seed === null ? "seal" : "finish_seal" })
    }
    case "brief":
    case "decide": {
      if (expectDraft === undefined) fail("DRAFT_CONFLICT")
      const changes = command === "brief" ? applyBrief(draft, input) : applyDecision(draft, input, decodeUtf8(bytes))
      return result(patch(changes))
    }
    default: fail("INVALID_ARGS")
  }
}

// The CLI owns argument parsing; the entire read/compare/commit cycle belongs to one writer.
export function runSeedState(request) {
  const files = paths(request.cwd, request.slug)
  const run = () => transition(files, request)
  return ["status", "check"].includes(request.command) ? run() : withLock(files.lock, run)
}
