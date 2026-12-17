import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { paths } from "../deltas/ulw-plan/scripts/seed-files.mjs"
import { SeedError, canonicalJson, sha256 } from "../deltas/ulw-plan/scripts/seed-json.mjs"
import {
  CHECKPOINT_BEGIN,
  CHECKPOINT_END,
  MANAGED_FIELDS,
  createManagedDraft,
  isManagedDraft,
  parseDraft,
  patchManagedDraft,
  renderManagedDraft,
} from "../deltas/ulw-plan/scripts/seed-draft.mjs"

const OVERLAY_CLI = fileURLToPath(new URL("../overlay.mjs", import.meta.url))
const BASELINE_C_OVERLAY = "C:/Users/USER/orca/projects/piomo-orchestration-source/custom-layer/ulw-three-role-skills/overlay.mjs"

function makeWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), "ulw-seed-draft-test-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function buildTemplates(sandbox, cliPath, tag) {
  const outDir = join(sandbox, `built-${tag}`)
  const res = spawnSync(process.execPath, [cliPath, "--build", outDir, "--only", "ulw-plan", "--json"], {
    encoding: "utf8",
    timeout: 20000,
  })
  assert.equal(res.status, 0, res.stderr || res.stdout)
  return join(outDir, "ulw-plan", "scripts", "plan-templates.mjs")
}

function assertErrorCode(fn, code, label) {
  assert.throws(
    fn,
    (err) => err instanceof SeedError && err.code === code,
    label ?? `expected SeedError(${code})`,
  )
}

function sampleCheckpoint() {
  return {
    goal: "한국어 지원 CLI 구축",
    acceptance_criteria: [
      {
        description: "CLI outputs valid JSON",
        verify_command: "node --test",
        expected_artifacts: ["dist/out.json", "./user guide.md"],
        output_assertion: "PASS",
        verification_exempt_reason: null,
      },
      {
        description: "Manual visual review",
        verify_command: null,
        expected_artifacts: [],
        output_assertion: null,
        verification_exempt_reason: "Subjective layout check",
      },
    ],
    ledger: {
      round: 1,
      questions: [{ id: "Q1", round: 1, prompt: "Target runtime?", answer: "Node 24" }],
    },
  }
}

test("plan-templates.mjs keeps exact exports and legacy CLEAR bytes while updating UNCLEAR note and aligning with renderManagedDraft", async (t) => {
  const sandbox = makeWorkspace(t)
  const wtTemplates = await import(pathToFileURL(buildTemplates(sandbox, OVERLAY_CLI, "wt")).href)
  const baseTemplates = await import(pathToFileURL(buildTemplates(sandbox, BASELINE_C_OVERLAY, "c")).href)

  assert.deepEqual(Object.keys(wtTemplates).sort(), Object.keys(baseTemplates).sort())
  assert.deepEqual(Object.keys(wtTemplates).sort(), [
    "FINAL_VERIFICATION_ITEMS",
    "PLAN_SECTION_HEADERS",
    "buildDraft",
    "buildPhaseHeader",
    "buildPhaseMapSection",
    "buildPlanSkeleton",
  ])

  // Legacy CLEAR and unspecified outputs remain 100% byte-identical
  assert.equal(wtTemplates.buildDraft("demo", "clear"), baseTemplates.buildDraft("demo", "clear"))
  assert.equal(
    wtTemplates.buildDraft("demo", "clear", { reviewRequired: true }),
    baseTemplates.buildDraft("demo", "clear", { reviewRequired: true }),
  )
  assert.equal(wtTemplates.buildDraft("demo", "unspecified"), baseTemplates.buildDraft("demo", "unspecified"))
  assert.equal(wtTemplates.buildPlanSkeleton("demo", "clear"), baseTemplates.buildPlanSkeleton("demo", "clear"))

  // UNCLEAR note updated and matches renderManagedDraft base byte-for-byte once managed/checkpoint lines are stripped
  const unclearDraft = wtTemplates.buildDraft("demo", "unclear", { reviewRequired: true })
  assert.notEqual(unclearDraft, baseTemplates.buildDraft("demo", "unclear", { reviewRequired: true }))
  assert.equal(unclearDraft.includes("defaults are adopted (not asked)"), false)
  assert.equal(unclearDraft.includes("3-persona pre-convergence"), true)

  const managedLines = renderManagedDraft({ slug: "demo", review_required: true }).split("\n")
  const intentIdx = managedLines.indexOf("intent: unclear")
  const beginIdx = managedLines.indexOf(CHECKPOINT_BEGIN)
  const stripped = [
    ...managedLines.slice(0, intentIdx + 1),
    ...managedLines.slice(intentIdx + 1 + MANAGED_FIELDS.length, beginIdx),
    ...managedLines.slice(beginIdx + 4),
  ].join("\n")
  assert.equal(stripped, unclearDraft)
})

test("createManagedDraft inserts 6 col-0 fields after intent and 1 compact JSON checkpoint before Approval gate", (t) => {
  const ws = makeWorkspace(t)
  const { draft: draftPath } = paths(ws, "demo-seed")
  const checkpoint = sampleCheckpoint()

  const created = createManagedDraft(draftPath, {
    slug: "demo-seed",
    mode: "deep-interview",
    interview_status: "collecting",
    brownfield_opt_in: true,
    checkpoint,
  })

  const raw = readFileSync(draftPath, "utf8")
  assert.equal(raw, created.text)
  assert.equal(isManagedDraft(raw), true)

  const lines = raw.split("\n")
  const intentIdx = lines.indexOf("intent: unclear")
  assert.ok(intentIdx > 0)
  assert.deepEqual(
    lines.slice(intentIdx + 1, intentIdx + 1 + MANAGED_FIELDS.length),
    [
      "mode: deep-interview",
      "interview_status: collecting",
      "seed_path: null",
      "seed_sha256: null",
      "ambiguity_score: null",
      "brownfield_opt_in: true",
    ],
  )

  const beginIdx = lines.indexOf(CHECKPOINT_BEGIN)
  const endIdx = lines.indexOf(CHECKPOINT_END)
  const gateIdx = lines.indexOf("## Approval gate")
  assert.equal(endIdx, beginIdx + 2)
  assert.ok(endIdx < gateIdx)

  const parsed = parseDraft(raw, { slug: "demo-seed" })
  assert.equal(parsed.managed, true)
  assert.equal(parsed.slug, "demo-seed")
  assert.equal(parsed.status, "drafting")
  assert.equal(parsed.approval_status, "drafting")
  assert.equal(parsed.mode, "deep-interview")
  assert.equal(parsed.interview_status, "collecting")
  assert.equal(parsed.brownfield_opt_in, true)
  assert.equal(Object.getPrototypeOf(parsed.checkpoint), null)
  assert.equal(canonicalJson(parsed.checkpoint), canonicalJson(checkpoint))
  assert.equal(parsed.checkpoint.acceptance_criteria[0].verify_command, "node --test")
  assert.equal(parsed.checkpoint.acceptance_criteria[1].verification_exempt_reason, "Subjective layout check")
  assert.equal(parsed.checkpoint.ledger.questions[0].id, "Q1")
})

test("patchManagedDraft preserves all PRC frontmatter keys, review.plan_reviewer.*, untouched body, and CRLF while syncing status", (t) => {
  const ws = makeWorkspace(t)
  const { draft: draftPath } = paths(ws, "prc-keep")
  mkdirSync(join(ws, ".omo", "drafts"), { recursive: true })

  const prcBlock = [
    "review_required: true",
    "plan_path: .omo/plans/prc-keep.md",
    "plan_sha256: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "review_round_id: r2-20261217",
    "review_round_limit: 5",
    "round_status: active",
    "pending-action: review .omo/plans/prc-keep.md",
    "review:",
    "  plan_reviewer:",
    "    status: in_flight",
    "    workspace_root: C:/Users/USER/ws",
    "    runtime_home: null",
    "    target: .omo/plans/prc-keep.md",
    "    round_id: r2-20261217",
    "    plan_sha256: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "    launch_id: st_launch_01",
    "    session: st_sess_01",
    "    result: null",
    "    history:",
    "      - round_id: r1-20261217",
    "        result: REJECT",
  ].join("\r\n")

  const baseCrlf = renderManagedDraft({
    slug: "prc-keep",
    mode: "deep-interview",
    interview_status: "ready",
    review_required: true,
    checkpoint: sampleCheckpoint(),
    eol: "\r\n",
  })
  const injected = baseCrlf
    .replace(/review_required: true[\s\S]*?result: null/, prcBlock)
    .replace("## Findings (cited - path:lines)\r\n", "## Findings (cited - path:lines)\r\n- Keep custom Korean finding: 가나다\r\n")

  writeFileSync(draftPath, injected, "utf8")
  const seedHash = "a".repeat(64)
  const nextCheckpoint = { ...sampleCheckpoint(), sealed: true }

  const patched = patchManagedDraft(
    draftPath,
    {
      status: "awaiting-approval",
      interview_status: "sealed",
      seed_path: ".omo/drafts/prc-keep.seed.yaml",
      seed_sha256: seedHash,
      ambiguity_score: 0.14,
      approach: "Single overlay pure ESM approach",
      execution_lead: "atlas",
      execution_rationale: "Multi-wave verification across scripts.",
      checkpoint: nextCheckpoint,
    },
    { slug: "prc-keep" },
  )

  const disk = readFileSync(draftPath, "utf8")
  assert.equal(disk, patched.text)
  assert.equal(disk.includes(`${prcBlock}\r\n`), true)
  assert.equal(disk.includes("- Keep custom Korean finding: 가나다\r\n"), true)
  assert.equal(/(?<!\r)\n/.test(disk), false)
  assert.equal(patched.draft.status, "awaiting-approval")
  assert.equal(patched.draft.approval_status, "awaiting-approval")
  assert.equal(patched.draft.interview_status, "sealed")
  assert.equal(patched.draft.seed_path, ".omo/drafts/prc-keep.seed.yaml")
  assert.equal(patched.draft.seed_sha256, seedHash)
  assert.equal(patched.draft.ambiguity_score, 0.14)
  assert.equal(patched.draft.checkpoint.sealed, true)
  assert.equal(patched.draft.frontmatter.round_status, "active")
  assert.equal(patched.draft.frontmatter.review_round_id, "r2-20261217")
})

test("unmanaged legacy draft is never parsed as YAML body and patchManagedDraft refuses with DRAFT_CONFLICT and 0 writes", (t) => {
  const ws = makeWorkspace(t)
  const { draft: draftPath } = paths(ws, "legacy-clear")
  mkdirSync(join(ws, ".omo", "drafts"), { recursive: true })
  const legacy = [
    "---",
    "slug: legacy-clear",
    "status: drafting",
    "intent: clear",
    "review_required: false",
    "pending-action: write .omo/plans/legacy-clear.md",
    "---",
    "",
    "# Draft: legacy-clear",
    "",
    "---",
    "not: [valid: yaml",
    "\tindented: tab",
    "## Approval gate",
    "status: drafting",
    "",
  ].join("\n")
  writeFileSync(draftPath, legacy, "utf8")
  const beforeHash = sha256(readFileSync(draftPath))

  assert.equal(isManagedDraft(legacy), false)
  const parsed = parseDraft(legacy, { slug: "legacy-clear" })
  assert.equal(parsed.managed, false)
  assert.equal(parsed.checkpoint, null)
  assert.equal(parsed.intent, "clear")

  assertErrorCode(
    () => patchManagedDraft(draftPath, { status: "ready" }, { slug: "legacy-clear" }),
    "DRAFT_CONFLICT",
  )
  assert.equal(sha256(readFileSync(draftPath)), beforeHash)
})

test("rejects duplicate markers, truncated frontmatter, slug mismatch, bad checkpoint JSON, foreign draft, and CAS drift with 0 writes", (t) => {
  const ws = makeWorkspace(t)
  const validManaged = renderManagedDraft({ slug: "bad-case", checkpoint: sampleCheckpoint() })
  const validLines = validManaged.split("\n")
  const ckLine = validLines[validLines.indexOf(CHECKPOINT_BEGIN) + 1]

  const corruptCases = [
    ["dup-begin-marker", validManaged.replace(CHECKPOINT_BEGIN, `${CHECKPOINT_BEGIN}\n${CHECKPOINT_BEGIN}`)],
    ["dup-end-marker", validManaged.replace(CHECKPOINT_END, `${CHECKPOINT_END}\n${CHECKPOINT_END}`)],
    ["truncated-frontmatter", "---\nslug: bad-case\nstatus: drafting\nmode: deep-interview\n"],
    ["slug-mismatch", validManaged.replace("slug: bad-case", "slug: other-slug")],
    [
      "dup-json-key-in-checkpoint",
      validManaged.replace(
        `${CHECKPOINT_BEGIN}\n${ckLine}\n${CHECKPOINT_END}`,
        `${CHECKPOINT_BEGIN}\n{"a":1,"\\u0061":2}\n${CHECKPOINT_END}`,
      ),
    ],
    ["missing-managed-field", validManaged.replace("brownfield_opt_in: false\n", "")],
    [
      "checkpoint-after-gate",
      `${validManaged.replace(`${CHECKPOINT_BEGIN}\n${ckLine}\n${CHECKPOINT_END}\n\n`, "")}\n${CHECKPOINT_BEGIN}\n{}\n${CHECKPOINT_END}\n`,
    ],
  ]

  mkdirSync(join(ws, ".omo", "drafts"), { recursive: true })
  for (const [label, content] of corruptCases) {
    const { draft: p } = paths(ws, "bad-case")
    writeFileSync(p, content, "utf8")
    const before = sha256(readFileSync(p))
    assertErrorCode(() => patchManagedDraft(p, { interview_status: "ready" }, { slug: "bad-case" }), "DRAFT_CORRUPT", label)
    assert.equal(sha256(readFileSync(p)), before, `${label} must perform 0 writes`)
  }

  // Foreign draft (no frontmatter): rejected with DRAFT_CONFLICT & 0 writes on both create and patch
  const { draft: foreignPath } = paths(ws, "foreign-doc")
  writeFileSync(foreignPath, "# Foreign markdown\nNot a ulw-plan draft.\n", "utf8")
  const foreignBefore = sha256(readFileSync(foreignPath))
  assertErrorCode(() => createManagedDraft(foreignPath, { slug: "foreign-doc" }), "DRAFT_CONFLICT", "create over foreign")
  assertErrorCode(() => patchManagedDraft(foreignPath, { status: "ready" }, { slug: "foreign-doc" }), "DRAFT_CONFLICT", "patch foreign")
  assert.equal(sha256(readFileSync(foreignPath)), foreignBefore)

  // CAS sha256 mismatch on patchManagedDraft -> DRAFT_CONFLICT & 0 writes
  const { draft: casPath } = paths(ws, "cas-test")
  createManagedDraft(casPath, { slug: "cas-test", checkpoint: sampleCheckpoint() })
  const casBefore = sha256(readFileSync(casPath))
  assertErrorCode(
    () => patchManagedDraft(casPath, { status: "ready" }, { slug: "cas-test", expectRawSha256: "0".repeat(64) }),
    "DRAFT_CONFLICT",
    "CAS mismatch",
  )
  assert.equal(sha256(readFileSync(casPath)), casBefore)
})
