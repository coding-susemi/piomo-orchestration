---
name: ulw-plan-seed-contract
description: Deterministic Seed specification and CLI contract for ulw-plan. Covers seed.mjs operations, exit codes 0-5, JSON envelopes, canonical block-YAML, ambiguity scoring, the 3-mode state machine, compaction resume, and optional oracle_bind_seed hash verification.
metadata:
  short-description: seed.mjs CLI, block-YAML, ambiguity, and state-machine contract
---

# ulw-plan Seed Contract

This document defines the deterministic contract for `scripts/seed.mjs` and `.omo/drafts/<slug>.seed.yaml`. Every managed deep-interview session runs through `seed.mjs` so scoring, state transitions, and YAML serialization stay identical across Node and Bun on Windows and POSIX.

## 1. `seed.mjs` CLI Operations and Flags

Invoke `node "<skill-root>/scripts/seed.mjs" <slug> <op> [options]` from the workspace root. Slugs must match `^[a-z0-9][a-z0-9-]{0,79}$` and cannot use Windows reserved stems or `-phase<N>` suffixes.

### Supported Operations

| Operation | Purpose |
| --- | --- |
| `--score` | Validate a Snapshot JSON payload and compute deterministic ambiguity scores and blockers without writing files |
| `--deep-interview` | Initialize a managed draft in `deep-interview` mode (rejects an existing conflicting draft; identical repeat is a no-op) |
| `--interview-only` | Initialize a managed draft in `interview-only` mode so sealing stops cleanly without creating a plan |
| `--save` | Validate and persist an updated Snapshot plus monotonic owner-question ledger into the managed draft |
| `--seal` | Verify readiness, write `.omo/drafts/<slug>.seed.yaml` first, then update the managed draft to `sealed` |
| `--status` | Read current managed state (`mode`, `interview_status`, `seed_path`, `seed_sha256`, `next`) without modifying files |
| `--check` | Re-validate draft checkpoint, Seed canonical YAML, `semantic_ac_key` digests, and binding integrity |
| `--from-seed` | Resume an existing `.omo/drafts/<slug>.seed.yaml` into a managed `from-seed` draft at `next: prepare_brief` |
| `--brief` | Pin the approval brief digest (`brief_sha256`) and validated `execution_lead` / `execution_rationale` on a sealed draft |
| `--decide` | Record the owner's gate decision (`approve`, `approve-skip-review`, or `change`) with CAS and `reply_ref` |

Pass `--help` to print CLI usage and flag summaries.

### Common Flags

- `--input -|<relpath>`: Read JSON payload from streaming `process.stdin` (`-`) or a workspace-relative file path. Input is capped incrementally at 1 MiB for Windows Node and Bun parity.
- `--expect-draft <64hex>`: Compare-and-swap guard requiring the managed draft's current SHA-256 to match before mutating it.
- `--brownfield`: Explicitly opt into brownfield scoring during initialization.
- `--review default|explicit|declined`: Set the plan-reviewer policy origin recorded in the managed draft.
- `--json`: Emit machine-readable JSON on stdout. The CLI pre-parses `--json` before validating other arguments so even malformed invocations return a valid JSON envelope.

## 2. Exit Codes and JSON Envelope

Every `seed.mjs` invocation exits with a code from `0` through `5`:

| Code | Meaning | Typical error codes |
| --- | --- | --- |
| `0` | Success (validation passed or transition completed) | none |
| `1` | CLI usage error, flag conflict, or malformed input | `INVALID_ARGS`, `INVALID_JSON`, `TOO_LARGE`, `INVALID_SLUG` |
| `2` | Gate or schema check not ready | `AMBIGUITY_HIGH`, `DIMENSION_FLOOR`, `AC_UNVERIFIABLE`, `OWNER_UNANSWERED`, `INVALID_SCHEMA`, `REVIEW_REQUIRED`, `PLAN_NOT_APPROVED` |
| `3` | State, ledger, YAML, or binding conflict | `DRAFT_CONFLICT`, `DRAFT_CORRUPT`, `SEED_CONFLICT`, `STALE_SEED`, `ORPHAN_SEED`, `SEED_MISSING`, `SEED_PATH_MISMATCH`, `AC_KEY_MISMATCH`, `NONCANONICAL_YAML`, `QUESTION_LEDGER` |
| `4` | Cooperative lock held by another writer | `LOCKED` |
| `5` | Confinement, file-type, or I/O failure | `UNSAFE_PATH`, `NOT_REGULAR`, `IO_ERROR` |

### Fixed-Key JSON Envelope

With `--json`, `seed.mjs` writes a single fixed-key JSON object to stdout and keeps stderr silent. Envelopes never include timestamps, absolute host paths, or stack traces, keeping stdout byte-identical across Node and Bun.

```json
{
  "ok": true,
  "exit_code": 0,
  "command": "status",
  "slug": "example-slug",
  "mode": "deep-interview",
  "interview_status": "sealed",
  "next": "prepare_brief",
  "errors": [],
  "warnings": [],
  "data": {}
}
```

## 3. Canonical Block-YAML Seed Format

`.omo/drafts/<slug>.seed.yaml` uses a strict 2-space block-YAML subset with zero external dependencies. Keeping serialization canonical ensures byte-for-byte reproducibility and clean interoperability with Oracle's `parseSeed`.

### Syntax and Confinement Rules

- **Indentation and keys**: 2-space `Map(n)` and `Seq(n)` blocks only; mapping keys must match `[a-z][a-z0-9_]*` with no duplicate keys.
- **Allowed atoms**: JSON double-quoted strings, `true`, `false`, `null`, `[]`, and nonnegative finite decimals (`-0` normalized to `0`, no scientific notation).
- **Encoding**: UTF-8 without BOM, LF line endings, and exactly one trailing LF.
- **Forbidden constructs**: Empty `{}` objects anywhere (never emit a bare `key:` that parses as `null`), JSON roots, flow collections, plain or single-quoted strings, comments, anchors, aliases, tags, directives, multi-document markers, block scalars (`|` or `>`), tabs, CRLF, blank lines, and trailing spaces.
- **Size and depth caps**: 1 MiB JSON input, 2 MiB Seed YAML, 4 MiB managed draft, and maximum nesting depth of 32.
- **Filesystem safety**: All paths stay confined under the realpath-resolved workspace root. Reads verify regular files (`nlink === 1n`, rejecting symlinks, junctions, and directories), writes hold a cooperative `.<slug>.seed.lock` without timeout stealing, and replacements use same-directory temp files with `fsync` and atomic rename.

### Required Structure, Sequence Provenance, and AC Keys

Every sealed Seed includes `goal`, `constraints`, `acceptance_criteria`, `ontology_schema`, `evaluation_principles`, `exit_conditions`, `brownfield_context`, `ulw_interview`, and `metadata`:

- **Sequence provenance (no `{}`)**: Record `provenance` as a YAML sequence of objects `[{pointer, badge, ref, reversible}]` sorted lexicographically by `pointer`, covering every required JSON Pointer 1:1. Using a sequence avoids map-key escaping and eliminates empty `{}` blocks.
- **Closed 6-field `acceptance_criteria`**: Each entry contains exactly `description`, `verify_command`, `expected_artifacts`, `output_assertion`, `verification_exempt_reason`, and `semantic_ac_key`. Omit `text` and `id` so Oracle's `parseSeed` projects `AC1..ACn` directly from `description`.
- **Deterministic `semantic_ac_key`**: Computed as `ac_` plus the first 16 hex characters of SHA-256 over canonical JSON `{"description":...,"expected_artifacts":...,"output_assertion":...,"verify_command":...}`.
- **Deterministic `metadata`**: Fixed fields `{version: "1.0.0", interview_id: "ulw-plan:<slug>", ambiguity_score: <gate_score>, gate_forced: false, generation_mode: "normal", degraded: false, unresolved_slots: []}` with zero timestamps, UUIDs, or self-hashes.

## 4. Deterministic Ambiguity Rules

The scorer in `ambiguity.mjs` evaluates a closed-shape Snapshot without ever inspecting `.git` or the current working directory.

| Mode | Dimension weights | Unrounded floors |
| --- | --- | --- |
| Greenfield (default) | `[0.40, 0.30, 0.30]` (goal, constraints, success criteria) | `[0.75, 0.65, 0.70]` |
| Explicit brownfield (`brownfield_opt_in: true`) | `[0.35, 0.25, 0.25, 0.15]` (adds context clarity) | `[0.75, 0.65, 0.70, 0.60]` |

- **Exact arithmetic**: Weighted sums use Neumaier compensated summation, and rounding uses binary64 half-to-even `round4` so tie cases match across runtimes.
- **Floor and blocker rules**: Any dimension below its unrounded floor raises `DIMENSION_FLOOR`. Any acceptance criterion without a valid `verify_command` or explicit `verification_exempt_reason` blocks with `AC_UNVERIFIABLE`; `expected_artifacts` alone never satisfies the gate; an explicit exemption emits a non-blocking `AC_EXEMPT` warning. Any unanswered owner question blocks with `OWNER_UNANSWERED`.
- **Gate score**: `MISSING_RESPONSE_AMBIGUITY_FLOOR` is `0.21`. When any blocker is present, `gate_score = max(overall_score, 0.21)`; otherwise `gate_score = overall_score`.
- **Readiness**: `ready` is `true` only when `gate_score <= 0.20` and `blockers.length === 0`.

## 5. Three-Mode State Machine and Managed Draft

`seed.mjs` manages three explicit modes recorded in the draft's col-0 frontmatter (`mode`, `interview_status`, `seed_path`, `seed_sha256`, `ambiguity_score`, `brownfield_opt_in`) alongside one compact JSON checkpoint inside `<!-- ulw-interview:v1:begin -->` and `<!-- ulw-interview:v1:end -->`. Patching the managed draft syncs top and bottom `status:` fields while preserving all plan-review-convergence frontmatter keys (`plan_path`, `plan_sha256`, `review_round_id`, `review_round_limit`, `round_status`, `pending-action`, and `review.plan_reviewer.*`).

1. **`deep-interview`**:
   - `--deep-interview` initializes the draft (`collecting`).
   - `--save` enforces a monotonic question ledger (no deleting, reordering, or mutating `(id, round, prompt)`, at most 1 new round per save, max 2 rounds and 5 questions total) and derives `collecting`, `waiting-owner`, `blocked`, or `ready`.
   - `--seal` requires `ready`, writes `.omo/drafts/<slug>.seed.yaml` first, updates the draft to `sealed`, and returns `next: prepare_brief`. If a crash occurs after writing the Seed but before updating the draft, re-running `--seal` with the identical Seed completes via `finish_seal`; a different Seed fails with `SEED_CONFLICT`.
   - `--brief` validates `execution_lead` and `execution_rationale` (rejecting embedded newlines) and computes `brief_sha256` over `[1, slug, seed_sha256, approach, execution_lead, execution_rationale, review_origin]`.
   - `--decide` records `approve`, `approve-skip-review`, or `change` with `brief_sha256` and `reply_ref`, blocking `approve-skip-review` with `REVIEW_REQUIRED` whenever review is `explicit` or already launched.
   - `scaffold-plan.mjs <slug> --unclear` checks approval preflight before writing `.omo/plans/<slug>.md`, rejecting unapproved drafts with `PLAN_NOT_APPROVED` while leaving unmanaged drafts and `/ulw-execute` bootstrap flows untouched.

2. **`interview-only`**:
   - Follows the same `--save` and `--seal` rules, then halts at `interview_status: sealed` with `next: stop_interview` and zero plan files.
   - Calling `scaffold-plan.mjs` against an `interview-only` draft fails with `PLAN_NOT_APPROVED`.

3. **`from-seed`**:
   - `--from-seed` reads `.omo/drafts/<slug>.seed.yaml`, re-validates all five AC verification fields, recomputes every `semantic_ac_key`, checks ambiguity readiness and canonical byte equality, and initializes a managed `from-seed` draft at `next: prepare_brief` with zero re-interviewing.
   - Any tampered YAML or drifted key fails fast with `NONCANONICAL_YAML`, `AC_KEY_MISMATCH`, or `STALE_SEED`.

## 6. Compaction Resume (`--status` -> `--check`)

Never reconstruct interview state from conversation memory after context compaction or a session break. Run two read-only checks in order:

```bash
node "<skill-root>/scripts/seed.mjs" <slug> --status --json
node "<skill-root>/scripts/seed.mjs" <slug> --check --json
```

Use `--status` first to read `mode`, `interview_status`, `seed_path`, `seed_sha256`, and `next`. Whenever `seed_path` is set, or before running `--brief`, `--decide`, or `scaffold-plan.mjs`, run `--check` to confirm the draft and `.seed.yaml` still match with zero `ORPHAN_SEED`, `SEED_MISSING`, `SEED_PATH_MISMATCH`, or `STALE_SEED` errors.

## 7. Optional Lead `oracle_bind_seed` Hash Check

When a downstream lead or orchestrator binds the sealed Seed to an active oracle job using `oracle_bind_seed({ seed_yaml })`, verify the returned receipt before trusting oracle verdicts:

1. Read `seed_sha256` from `seed.mjs <slug> --status --json`.
2. Pass the exact contents of `.omo/drafts/<slug>.seed.yaml` to `oracle_bind_seed`.
3. Confirm that `details.hash === seed_sha256` and `details.source === "main_supplied"`.

If `details.hash` differs or `details.source` is not `"main_supplied"`, an earlier tool result in the session branch shadowed the supplied YAML. Open a clean session or fresh branch and re-bind so the oracle yardstick matches the sealed Seed byte for byte.
