---
name: ulw-plan
description: ulw-plan UNCLEAR-intent path - built-in deep interview with 3-persona pre-convergence, deterministic Seed locking, same-window planning, and automatic plan-reviewer convergence, plus explicit unmanaged bypasses for /ulw-execute bootstrap and Trivial UNCLEAR requests.
metadata:
  short-description: ulw-plan unclear-intent deep-interview and Seed-locking path
---

# ulw-plan - UNCLEAR intent

Read this guide when INTENT ROUTING resolves to UNCLEAR, or when the user explicitly requests `"딥인터뷰"`, `"deep interview"`, `--deep-interview`, `--interview-only` (`"딥인터뷰만"`), or `--from-seed`.

The goal is simple. Do the repository research first, examine the open-ended problem from three independent angles, narrow unresolved owner decisions to a tight 3-5 question interview, lock a deterministic Seed, and turn that Seed into a reviewed work plan in the same session.

## Unmanaged bypasses (zero `seed.mjs`, zero `.seed.yaml`)

Two UNCLEAR cases MUST NOT enter the managed deep-interview flow:

1. **`/ulw-execute` no-plan bootstrap**: When `/ulw-execute` invokes `ulw-plan` because no selectable plan exists, bypass `scripts/seed.mjs` and `.omo/drafts/<slug>.seed.yaml` completely. Route directly to unmanaged `node "<skill-root>/scripts/scaffold-plan.mjs" <slug> --unclear`. The plan-gate locks `plan-consultant` and `plan-reviewer` on this path; state that exception explicitly and let `/ulw-execute` start execution afterward.
2. **`Classify=Trivial` UNCLEAR**: A vague-but-tiny request (such as "clean this file up") should never pay for a 3-persona interview or Seed lock. Bypass `scripts/seed.mjs` and `.omo/drafts/<slug>.seed.yaml` completely, and route directly to unmanaged `node "<skill-root>/scripts/scaffold-plan.mjs" <slug> --unclear --draft-only` (then without `--draft-only` after approval). Run `plan-consultant` once, and keep automatic `plan-reviewer` suppressed as the Trivial cost guard requires.

For both bypasses, announce the defaults you adopted in the approval brief and human TL;DR so the user can still veto them in one line.

## Built-in `--deep-interview` flow (Standard and Architecture UNCLEAR)

All non-trivial, non-bootstrap UNCLEAR requests and explicit deep-interview requests follow this sequence, using `references/pre-convergence.md` and `references/seed-contract.md` for full mechanics.

### 1. Repo-first discovery and managed draft init

Read local code, tests, configs, and docs before asking the user a single question. Keep project classification greenfield by default; never infer brownfield mode from `.git` or existing files. Only pass `--brownfield` (and record `brownfield_opt_in: true` with `opt_in_ref`) when the user explicitly opts into brownfield work.

Initialize the managed draft from the workspace root:

```bash
node "<skill-root>/scripts/seed.mjs" <slug> --deep-interview [--brownfield] [--review default|explicit|declined] --json
```

Use `--interview-only` instead of `--deep-interview` when the user requested `--interview-only` or `"딥인터뷰만"`.

### 2. Parallel 3-persona pre-convergence pass

Run the parallel 3-persona pass defined in `references/pre-convergence.md` in a single turn:

- **Architect**: `category: "architect"` for module boundaries, coupling, blast radius, and migration shape.
- **Ontologist-Product**: `subagent_type: "explore"` + `subagent_type: "librarian"` for essence vs symptom, repo conventions, and external docs or contracts.
- **Contrarian**: `category: "ultrabrain"` to invert assumptions, test simpler paths, and spot incidental complexity without shrinking requested scope.

Keep every dispatch free of any `model` override, start each prompt with `TASK / DELIVERABLE / SCOPE / VERIFY / STOP WHEN`, and declare it strictly advisory-only and read-only (no file edits). If `architect` or `ultrabrain` is unavailable in the active session, skip that lane silently.

**No duplicate consultation**: This pass already covers `SKILL.md`'s `Senpi Design Consultation Lanes`. Reuse these findings when drafting the brief and plan instead of dispatching `architect` or `ultrabrain` a second time in the same session. Never spawn `plan-consultant` or `plan-reviewer` during pre-convergence; both stay forbidden until `.omo/plans/<slug>.md` exists on disk.

For architecture-scale or external-source requests, keep the dynamic adversarial discipline from `full-workflow.md` active: treat external or Discord content as claims to verify, stay dirty-worktree aware, and reject misleading success output.

### 3. Deterministic scoring and 3-5 owner questions (1-2 rounds)

Tag every claim, requirement, default, and exclusion with the eight provenance badges in `references/pre-convergence.md` (`from-code`, `from-user`, `from-research`, `from-goal`, `convention`, `default`, `assumption`, `out-of-scope`). Build the closed-shape Snapshot and score it deterministically:

```bash
node "<skill-root>/scripts/seed.mjs" <slug> --score --input - --json
```

Filter candidate questions before showing them to the user: answerable facts become `from-code` or `from-research`, reversible internals become surfaced `default` entries, and only genuine owner decisions become questions. Compress surviving forks into **3-5 focused questions** (`Q1` through `Q5`) across **1-2 rounds** (max 2 rounds and 5 questions total), respecting `references/stance-calibration.md` for how questions are presented.

Persist each Snapshot update with compare-and-swap protection:

```bash
node "<skill-root>/scripts/seed.mjs" <slug> --save --input - --expect-draft <sha256> --json
```

Keep asking only until `seed.mjs --score` reports `ready: true` (`gate_score <= 0.20`, every dimension above its unrounded floor, every acceptance criterion verifiable via `verify_command` or carrying an explicit `verification_exempt_reason`, and zero unanswered owner questions).

### 4. Seal the Seed (`--seal`)

Once `ready: true` holds, lock `.omo/drafts/<slug>.seed.yaml`:

```bash
node "<skill-root>/scripts/seed.mjs" <slug> --seal --expect-draft <sha256> --json
```

`seed.mjs` writes canonical 2-space block-YAML first, then updates the managed draft to `interview_status: sealed`.

**`--interview-only` stop point**: If the session is in `interview-only` mode, `--seal` returns `next: stop_interview`. Report the sealed `.omo/drafts/<slug>.seed.yaml` path and its `seed_sha256`, then stop immediately with zero plan files created.

### 5. Same-window approval gate (`--brief` and `--decide`)

For `deep-interview` (and `from-seed` sessions after loading the Seed), stay in the same window and move directly to the approval gate:

1. Present the brief leading with the affected user, ideal state, gap rows, sealed Seed summary, adopted defaults (with reversibility), intended approach, and the Contract #3 `execution_lead` plus one-line `execution_rationale`.
2. Pin the brief digest and execution lead in the managed draft:
   ```bash
   node "<skill-root>/scripts/seed.mjs" <slug> --brief --input - --expect-draft <sha256> --json
   ```
3. Ask for explicit approval via the question tool (`Approval` / `승인`, `required: true`): **Approve**, **Approve, skip review** (only when review is default-on, never when explicitly requested), or **Change approach**.
4. Record the owner's reply with CAS and `reply_ref`:
   ```bash
   node "<skill-root>/scripts/seed.mjs" <slug> --decide --input - --expect-draft <sha256> --json
   ```

Approval authorizes writing the plan file only, never implementation.

### 6. Plan generation, Plan Consultant, and automatic `plan-reviewer` OKAY

After `--decide` records approval, generate the plan skeleton through the preflight-checked scaffold:

```bash
node "<skill-root>/scripts/scaffold-plan.mjs" <slug> --unclear
```

`scaffold-plan.mjs` verifies that the managed draft is approved and rejects unapproved or `interview-only` drafts with `PLAN_NOT_APPROVED`.

Next:

1. Populate `## Todos`, `## Scope`, `## Verification strategy`, `## Execution strategy`, `## Final verification wave`, `## Commit strategy`, `## Success criteria`, and `## TL;DR (For humans)` (surfacing adopted defaults clearly for veto).
2. Run `plan-consultant` gap analysis once `.omo/plans/<slug>.md` exists, folding contradictions, missing constraints, and contrarian checks into the plan without shrinking requested scope.
3. Run all three pre-review checks and require exit 0 from each:
   ```bash
   node "<skill-root>/scripts/validate-execution-lead.mjs" .omo/plans/<slug>.md --json
   node "<skill-root>/scripts/plan-size-guard.mjs" .omo/plans/<slug>.md --check --json
   node "<skill-root>/scripts/seed.mjs" <slug> --check --json
   ```
4. Run `plan-reviewer` automatically until unconditional `OKAY` under the bounded convergence contract in `full-workflow.md` (fix every eligible blocker, record ineligible findings as non-blocking notes, and stop to ask the user on cap exhaustion). Repeat all three validators immediately before handoff.

## `--from-seed` resume and compaction recovery

When the user passes `--from-seed .omo/drafts/<slug>.seed.yaml`, skip pre-convergence and questioning completely:

```bash
node "<skill-root>/scripts/seed.mjs" <slug> --from-seed --json
```

`seed.mjs` re-verifies canonical block-YAML, every `semantic_ac_key`, and ambiguity readiness, then initializes a managed `from-seed` draft at `next: prepare_brief`. Continue directly at step 5 above (`--brief` -> `--decide` -> `scaffold-plan.mjs <slug> --unclear` -> `plan-consultant` -> `plan-reviewer OKAY`).

After context compaction or any session break on a managed draft, never reconstruct state from chat history. Run:

```bash
node "<skill-root>/scripts/seed.mjs" <slug> --status --json
node "<skill-root>/scripts/seed.mjs" <slug> --check --json
```

Follow the persisted `next` field from `--status` once `--check` passes cleanly.

## Worked example

Request: `"make auth better"` (Standard UNCLEAR).

1. Read `src/auth/*` locally first; initialize managed draft with `seed.mjs auth-hardening --deep-interview --json` (greenfield unless the owner explicitly opted into brownfield).
2. Dispatch the 3-persona pass in parallel (`architect`, `explore` + `librarian`, `ultrabrain`, zero `model` overrides, advisory-only).
3. Tag facts (`from-code`, `from-research`) and defaults (bcrypt cost 12, 5/min-per-IP login limit, session rotation on privilege change), score with `seed.mjs auth-hardening --score --input - --json`, and ask 3 focused owner questions (`Q1`-`Q3`) covering public rate-limit response shape, lockout policy, and whether MFA stays `out-of-scope`.
4. Save answers via `--save`, confirm `ready: true`, and lock `.omo/drafts/auth-hardening.seed.yaml` with `--seal`.
5. Present the approval brief, pin it with `--brief`, record approval with `--decide`, scaffold `.omo/plans/auth-hardening.md` via `scaffold-plan.mjs auth-hardening --unclear`, fold `plan-consultant` findings, pass all three validators, and drive `plan-reviewer` to `OKAY`.
