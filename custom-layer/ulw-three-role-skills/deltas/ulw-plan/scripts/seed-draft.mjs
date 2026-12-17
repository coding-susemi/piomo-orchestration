// seed-draft.mjs - managed ulw-plan draft checkpoint parser and byte-preserving patcher.
//
// Pure Node ESM: imports only ./seed-files.mjs and ./seed-json.mjs.
// Preserves all PRC frontmatter keys (including nested review.plan_reviewer.*),
// untouched body text, and original LF/CRLF line endings. Never parses legacy bodies as YAML.

import { atomicReplace, readRegular, validateSlug } from "./seed-files.mjs"
import { SeedError, assertValidString, canonicalJson, decodeUtf8, parseStrictJson, sha256 } from "./seed-json.mjs"

export const CHECKPOINT_BEGIN = "<!-- ulw-interview:v1:begin -->"
export const CHECKPOINT_END = "<!-- ulw-interview:v1:end -->"
export const MANAGED_FIELDS = Object.freeze([
  "mode", "interview_status", "seed_path", "seed_sha256", "ambiguity_score", "brownfield_opt_in",
])

const VALID_MODES = new Set(["deep-interview", "interview-only", "from-seed"])
const UNIQUE_FM_KEYS = new Set(["slug", "status", "intent", ...MANAGED_FIELDS])
const PATCHABLE_KEYS = new Set([
  ...MANAGED_FIELDS, "status", "approach", "execution_lead", "execution_rationale", "review_required", "pending-action",
])
const COL0_FIELD_RE = /^([a-z][a-z0-9_-]*):(.*)$/
const NUMBER_FIELD_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/
const UNCLEAR_NOTE =
  "Intent is UNCLEAR: repo-first discovery and 3-persona pre-convergence resolve codebase facts; unresolved choices become 3-5 owner questions or announced reversible defaults locked in the Seed."

const fail = (code, msg) => {
  throw new SeedError(code, msg)
}

function asText(input) {
  if (input instanceof Uint8Array) return decodeUtf8(input)
  if (typeof input === "string") return input
  fail("DRAFT_CORRUPT", "Draft input must be a string or Uint8Array")
}

function splitLinesKeepEol(text) {
  const lines = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 0x0a) continue
    const hasCr = i > start && text.charCodeAt(i - 1) === 0x0d
    lines.push({ text: text.slice(start, hasCr ? i - 1 : i), eol: hasCr ? "\r\n" : "\n" })
    start = i + 1
  }
  if (start < text.length) lines.push({ text: text.slice(start), eol: "" })
  return lines
}

function scanFrontmatter(lines) {
  if (lines.length === 0 || lines[0].text !== "---") return null
  const end = lines.findIndex((l, idx) => idx > 0 && l.text === "---")
  if (end === -1) fail("DRAFT_CORRUPT", "Truncated YAML frontmatter: missing closing '---'")
  const fields = Object.create(null)
  const lineIndex = Object.create(null)
  for (let i = 1; i < end; i++) {
    const match = COL0_FIELD_RE.exec(lines[i].text)
    if (!match) continue
    const key = match[1]
    if (UNIQUE_FM_KEYS.has(key) && Object.hasOwn(fields, key)) fail("DRAFT_CORRUPT", `Duplicate frontmatter key: ${key}`)
    fields[key] = match[2].trim()
    lineIndex[key] = i
  }
  return { end, fields, lineIndex }
}

function scanMarkers(lines, startIdx) {
  const begins = []
  const ends = []
  for (let i = startIdx; i < lines.length; i++) {
    const t = lines[i].text
    if (t === CHECKPOINT_BEGIN) begins.push(i)
    else if (t === CHECKPOINT_END) ends.push(i)
    else if (t.includes(CHECKPOINT_BEGIN) || t.includes(CHECKPOINT_END)) {
      fail("DRAFT_CORRUPT", `Checkpoint marker must stand alone on line ${i + 1}`)
    }
  }
  return { begins, ends }
}

function findApprovalGate(lines, startIdx) {
  let heading = -1
  for (let i = startIdx; i < lines.length; i++) {
    if (lines[i].text !== "## Approval gate") continue
    if (heading !== -1) fail("DRAFT_CORRUPT", "Duplicate '## Approval gate' heading")
    heading = i
  }
  if (heading === -1) return { heading: -1, statusLine: -1, statusValue: null }
  for (let i = heading + 1; i < lines.length; i++) {
    if (lines[i].text.startsWith("## ")) break
    const match = /^status:(.*)$/.exec(lines[i].text)
    if (match) return { heading, statusLine: i, statusValue: match[1].trim() }
  }
  return { heading, statusLine: -1, statusValue: null }
}

function parseBool(raw, name) {
  if (raw === "true") return true
  if (raw === "false") return false
  fail("DRAFT_CORRUPT", `Invalid boolean for ${name}: ${JSON.stringify(raw)}`)
}

function parseNullableNumber(raw, name) {
  if (raw === "null") return null
  if (!NUMBER_FIELD_RE.test(raw)) fail("DRAFT_CORRUPT", `Invalid number for ${name}: ${JSON.stringify(raw)}`)
  const num = Number(raw)
  if (!Number.isFinite(num)) fail("DRAFT_CORRUPT", `Non-finite number for ${name}`)
  return num === 0 ? 0 : num
}

function formatScalar(key, value) {
  if (value === null) return "null"
  if (key === "brownfield_opt_in" || key === "review_required") {
    if (typeof value !== "boolean") fail("DRAFT_CORRUPT", `${key} must be a boolean`)
    return value ? "true" : "false"
  }
  if (key === "ambiguity_score") {
    if (typeof value !== "number" || !Number.isFinite(value)) fail("DRAFT_CORRUPT", "ambiguity_score must be finite or null")
    return String(Object.is(value, -0) ? 0 : value)
  }
  assertValidString(value, "DRAFT_CORRUPT", key)
  if (key === "mode" && !VALID_MODES.has(value)) fail("DRAFT_CORRUPT", `Invalid mode: ${value}`)
  if ((key === "status" || key === "interview_status") && !value.trim()) fail("DRAFT_CORRUPT", `${key} cannot be empty`)
  return value
}

function serializeCheckpoint(checkpoint) {
  if (checkpoint === null || typeof checkpoint !== "object" || Array.isArray(checkpoint)) {
    fail("DRAFT_CORRUPT", "Checkpoint must be a JSON object")
  }
  const encoded = canonicalJson(checkpoint)
  if (encoded.includes(CHECKPOINT_BEGIN) || encoded.includes(CHECKPOINT_END)) {
    fail("DRAFT_CORRUPT", "Checkpoint JSON cannot contain checkpoint markers")
  }
  return encoded
}

export function isManagedDraft(input) {
  const text = asText(input)
  if (text.includes(CHECKPOINT_BEGIN) || text.includes(CHECKPOINT_END)) return true
  const lines = splitLinesKeepEol(text)
  if (lines.length === 0 || lines[0].text !== "---") return false
  for (let i = 1; i < lines.length && lines[i].text !== "---"; i++) {
    const match = COL0_FIELD_RE.exec(lines[i].text)
    if (match && MANAGED_FIELDS.includes(match[1])) return true
  }
  return false
}

export function parseDraft(input, options = {}) {
  const lines = splitLinesKeepEol(asText(input))
  const fm = scanFrontmatter(lines)
  const markers = scanMarkers(lines, fm ? fm.end + 1 : 0)
  if (!fm) {
    if (markers.begins.length > 0 || markers.ends.length > 0) fail("DRAFT_CORRUPT", "Checkpoint marker without frontmatter")
    fail("DRAFT_CONFLICT", "File is not a ulw-plan draft (missing frontmatter)")
  }
  const slug = fm.fields.slug
  if (!slug) fail("DRAFT_CORRUPT", "Draft frontmatter missing slug")
  if (options.slug !== undefined && slug !== options.slug) fail("DRAFT_CORRUPT", `Draft slug mismatch: ${slug}`)

  const presentManaged = MANAGED_FIELDS.filter((k) => Object.hasOwn(fm.fields, k))
  const gate = findApprovalGate(lines, fm.end + 1)
  const managed = presentManaged.length > 0 || markers.begins.length > 0 || markers.ends.length > 0

  let checkpoint = null
  if (managed) {
    if (presentManaged.length !== MANAGED_FIELDS.length) fail("DRAFT_CORRUPT", "Managed draft missing required managed fields")
    if (!fm.fields.status) fail("DRAFT_CORRUPT", "Managed draft missing frontmatter status")
    if (markers.begins.length !== 1 || markers.ends.length !== 1 || markers.ends[0] !== markers.begins[0] + 2) {
      fail("DRAFT_CORRUPT", "Managed draft must have exactly one single-line checkpoint block")
    }
    if (gate.heading === -1 || gate.statusLine === -1 || markers.ends[0] >= gate.heading) {
      fail("DRAFT_CORRUPT", "Managed draft checkpoint must precede '## Approval gate' with a status line")
    }
    if (!VALID_MODES.has(fm.fields.mode)) fail("DRAFT_CORRUPT", `Invalid mode: ${fm.fields.mode}`)
    if (!fm.fields.interview_status) fail("DRAFT_CORRUPT", "Managed draft missing interview_status")
    try {
      checkpoint = parseStrictJson(lines[markers.begins[0] + 1].text)
    } catch (err) {
      if (err instanceof SeedError) fail("DRAFT_CORRUPT", `Invalid checkpoint JSON (${err.code}): ${err.message}`)
      throw err
    }
    if (checkpoint === null || typeof checkpoint !== "object" || Array.isArray(checkpoint)) {
      fail("DRAFT_CORRUPT", "Checkpoint JSON must be an object")
    }
  }

  const f = fm.fields
  return {
    managed, slug, status: f.status ?? null, approval_status: gate.statusValue, intent: f.intent ?? null,
    mode: managed ? f.mode : null, interview_status: managed ? f.interview_status : null,
    seed_path: managed && f.seed_path !== "null" ? f.seed_path : null,
    seed_sha256: managed && f.seed_sha256 !== "null" ? f.seed_sha256 : null,
    ambiguity_score: managed ? parseNullableNumber(f.ambiguity_score, "ambiguity_score") : null,
    brownfield_opt_in: managed ? parseBool(f.brownfield_opt_in, "brownfield_opt_in") : null,
    review_required: Object.hasOwn(f, "review_required") ? parseBool(f.review_required, "review_required") : null,
    pending_action: f["pending-action"] ?? null, approach: f.approach ?? null,
    execution_lead: f.execution_lead ?? null, execution_rationale: f.execution_rationale ?? null,
    checkpoint, frontmatter: f,
  }
}

export function renderManagedDraft(options = {}) {
  const {
    slug, mode = "deep-interview", interview_status = "collecting", status = "drafting",
    seed_path = null, seed_sha256 = null, ambiguity_score = null, brownfield_opt_in = false,
    review_required = true, checkpoint = {}, eol = "\n",
  } = options
  validateSlug(slug)
  const st = formatScalar("status", status)
  const vals = { mode, interview_status, seed_path, seed_sha256, ambiguity_score, brownfield_opt_in }
  const managedBlock = MANAGED_FIELDS.map((k) => `${k}: ${formatScalar(k, vals[k])}`).join("\n")
  const reviewBlock = review_required
    ? `review_required: true\nplan_path: .omo/plans/${slug}.md\nplan_sha256: null\nreview_round_id: null\nreview_round_limit: 5\npending-action: write and review .omo/plans/${slug}.md\nreview:\n  plan_reviewer:\n    status: pending\n    workspace_root: null\n    runtime_home: null\n    target: .omo/plans/${slug}.md\n    round_id: null\n    plan_sha256: null\n    launch_id: null\n    session: null\n    result: null`
    : `review_required: false\npending-action: write .omo/plans/${slug}.md`
  const raw = `---\nslug: ${slug}\nstatus: ${st}\nintent: unclear\n${managedBlock}\n${reviewBlock}\napproach: <fill: the approach you intend to plan>\nexecution_lead: <fill: sisyphus|hephaestus|atlas>\nexecution_rationale: <fill: one-line justification>\n---\n\n# Draft: ${slug}\n\n## Affected user and ideal state\n<!-- Who this output touches (a customer, another programmer, a program or agent consuming it - often more than one) and how each uses it today and will use it after. -->\n<!-- IS-n | property of the ideal state: nothing snags, feels odd, regresses, or degrades for them | reason -->\n<!-- GAP-n | difference between IS-n and today | reason | closed by todo(s) -->\n\n## Components (topology ledger)\n<!-- Lock the SHAPE before depth. One row per top-level component that can succeed or fail independently. -->\n<!-- id | outcome (one line) | status: active|deferred | evidence path -->\n\n## Open assumptions (announced defaults)\n<!-- ${UNCLEAR_NOTE} -->\n<!-- assumption | adopted default | rationale | reversible? -->\n\n## Findings (cited - path:lines)\n\n## Decisions (with rationale)\n\n## Scope IN\n\n## Scope OUT (Must NOT have)\n\n## Open questions\n\n${CHECKPOINT_BEGIN}\n${serializeCheckpoint(checkpoint)}\n${CHECKPOINT_END}\n\n## Approval gate\nstatus: ${st}\n<!-- When exploration is exhausted and unknowns are answered, set status: awaiting-approval. -->\n<!-- That durable record is the loop guard: on a later turn read it and resume at the gate instead of re-running exploration. -->\n`
  return eol === "\r\n" ? raw.replace(/\n/g, "\r\n") : raw
}

export function applyDraftPatch(input, patch = {}, options = {}) {
  const text = asText(input)
  if (!parseDraft(text, options).managed) fail("DRAFT_CONFLICT", "Cannot patch an unmanaged draft with patchManagedDraft")
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) fail("DRAFT_CORRUPT", "Draft patch must be an object")
  for (const key of Object.keys(patch)) {
    if (key !== "checkpoint" && !PATCHABLE_KEYS.has(key)) fail("DRAFT_CORRUPT", `Unsupported draft patch key: ${key}`)
  }
  const lines = splitLinesKeepEol(text)
  const fm = scanFrontmatter(lines)
  const defaultEol = lines[0].eol || "\n"
  let fmDelta = 0
  for (const [key, value] of Object.entries(patch)) {
    if (key === "checkpoint" || value === undefined) continue
    const formatted = `${key}: ${formatScalar(key, value)}`
    if (Object.hasOwn(fm.lineIndex, key)) lines[fm.lineIndex[key]].text = formatted
    else lines.splice(fm.end + fmDelta++, 0, { text: formatted, eol: defaultEol })
  }
  const bodyStart = fm.end + fmDelta + 1
  if (patch.checkpoint !== undefined) lines[scanMarkers(lines, bodyStart).begins[0] + 1].text = serializeCheckpoint(patch.checkpoint)
  if (patch.status !== undefined) lines[findApprovalGate(lines, bodyStart).statusLine].text = `status: ${formatScalar("status", patch.status)}`
  return lines.map((l) => l.text + l.eol).join("")
}

export function createManagedDraft(targetPath, options) {
  if (readRegular(targetPath) !== null) fail("DRAFT_CONFLICT", `Draft already exists: ${targetPath}`)
  const text = renderManagedDraft(options)
  const draft = parseDraft(text, { slug: options.slug })
  atomicReplace(targetPath, Buffer.from(text, "utf8"), { expectRawSha256: null, fsOps: options.fsOps })
  return { text, sha256: sha256(text), draft }
}

export function patchManagedDraft(targetPath, patch, options = {}) {
  const bytes = readRegular(targetPath)
  if (bytes === null) fail("DRAFT_CORRUPT", `Managed draft not found: ${targetPath}`)
  const rawSha256 = sha256(bytes)
  if (options.expectRawSha256 !== undefined && rawSha256 !== options.expectRawSha256) {
    fail("DRAFT_CONFLICT", "Draft changed concurrently (CAS sha256 mismatch)")
  }
  const nextText = applyDraftPatch(bytes, patch, { slug: options.slug })
  const draft = parseDraft(nextText, { slug: options.slug })
  atomicReplace(targetPath, Buffer.from(nextText, "utf8"), { expectRawSha256: rawSha256, fsOps: options.fsOps })
  return { text: nextText, sha256: sha256(nextText), draft }
}
