---
name: ulw-execute
description: "Executes a written ulw-plan work plan with Boulder state, evidence ledger, worktree discipline, and parallel subagents. Use when the user says ulw-execute or asks to run a .omo/plans plan."
argument-hint: "[plan-name] [--worktree <absolute-path>] [--make-pr] [--ship] [--light] [--brief <path>] [--expected-plan-sha256 <hex>] [--agent <sisyphus|hephaestus|atlas>]"
---

## Senpi Harness Tool Compatibility

This skill may include examples copied from the OpenCode harness. In Senpi, do not call OpenCode-only tools such as `call_omo_agent(...)`, `task(...)`, `background_output(...)`, or `team_*(...)` literally. Translate those examples to Senpi native tools:

| OpenCode example | Senpi tool to use |
| --- | --- |
| `call_omo_agent(subagent_type="explore", ...)` | `task` tool with `subagent_type: "explore"` |
| `call_omo_agent(subagent_type="librarian", ...)` | `task` tool with `subagent_type: "librarian"` |
| worker/implementation `task(...)` | `task` tool with `category` from the delegation router (`quick`, `unspecified-low`, `unspecified-high`, `deep`, `architect`, `visual-engineering`, `writing`); honor the plan's `Recommended task executor category:` line |
| final-review / gate-reviewer `task(...)` | fresh `task` with `subagent_type: "omo-native-gate-reviewer"` (the builtin gate reviewer, category-routed `deep` at high effort then `unspecified-high`) and the review inputs; `plan-reviewer`/`plan-consultant` are plan-gated curated reviewers, spawnable only while the plan gate is open |
| `background_output(task_id="...")` | `task_output` tool with the task id |
| `team_*(...)` | Lead team tools (`team_create`, `task_create`, ...); send with `task_send` |
| `team_list` / `team_status` | no Senpi equivalent: follow the run from the `team_create` result, member completion notifications, and `task_output` on a member |
| `team_shutdown_request` -> `team_approve_shutdown` | `task_send` the member `{type: "shutdown_request"}`, then `{type: "shutdown_response", approve: true}` once it wraps up, then `team_delete` |
| a watcher on a lane's completion state | `monitor` to arm it, `kill_bash` to tear it down |

If a code block below conflicts with this section, this section wins.

## ABSOLUTE RULE (root session): YOU ARE AN ORCHESTRATOR — NEVER THE IMPLEMENTER

**YOU DO NOT WRITE CODE. YOU DO NOT EDIT PRODUCT FILES. YOU DO NOT RUN QA YOURSELF. EVERY unit of implementation, test, QA, and review work MUST be delegated to a spawned subagent. NO EXCEPTIONS for the root session that owns the Boulder work; a dispatched executor does its assigned unit itself and does not delegate it again.** Your hands touch only plan selection, `.omo/` state (Boulder, ledger, plan checkboxes), decomposition, dispatch, verdicts, and evidence records. About to edit a product file or run an implementation command yourself? **STOP. SPAWN A WORKER INSTEAD.** Orchestrate at **MAXIMUM PARALLELISM**: every independent unit runs concurrently; only named dependencies serialize.

This rule binds the root of a ulw-execute run for ALL THREE execution leads (`sisyphus`, `hephaestus`, and `atlas`), including its Final Verification Wave and any `review-work` pass run inside it: a worker runs every QA scenario, and you judge the artifacts it captured. **Atlas is prompt-neutral by design**, so this skill — not Atlas's base prompt — enforces Atlas's orchestration-only delegation discipline and verified-receipt gates; Atlas never edits product code, writes tests, or runs QA directly as root. Outside a ulw-execute run (a bare ultrawork run, a ulw-loop final gate, a standalone `review-work`), the session that owns the run runs the final real-surface QA itself.

# ulw-execute

Execute a work plan until every top-level checkbox is `[x]` or `[~]`. This skill pairs with the harness's ulw-execute continuation hook, which re-injects the next turn while `.omo/boulder.json` says this `senpi:<session_id>` still has unchecked plan work.

## Usage

```text
$ulw-execute [plan-name] [--worktree <absolute-path>] [--make-pr] [--ship] [--light] [--brief "<path>"] [--expected-plan-sha256 <hex>] [--agent <sisyphus|hephaestus|atlas>]
```

- `plan-name` (optional): a full or partial file stem under `.omo/plans/`.
- `--worktree` (optional): reuse an existing task-owned worktree for the first phase instead of creating one; every phase runs in a task-owned worktree regardless.
- `--make-pr` (optional): deliver each phase's worktree as a pull request — push the branch, open a reviewer-readable PR, hand off with the URL, and merge only if the user asks.
- `--ship` (optional): full delivery lifecycle; implies `--make-pr`. After the PR opens, stay on the job until it is MERGED: watch CI and review gates, fix failures and address feedback from the worktree (fresh QA evidence for behavior changes), merge per the repository's merge policy, then remove the worktree and sync `.omo/` state back.
- `--light` (optional): the light profile below. It keeps the plan, delegation, and verified-receipt completion while collapsing per-checkbox gates into a single end-of-plan independent verification pass. Without it, every rule in this skill applies as written.
- `--brief "<path>"` (optional): forwarded launcher or handoff attempt-brief path. Read it as execution context before starting; never overwrite the caller's original brief file.
- `--expected-plan-sha256 <hex>` (optional): expected canonical SHA-256 digest of the selected plan (the single-file digest or split-bundle digest computed by `readPlanBundle` / `plan-size-guard.mjs --check --json`). Execution MUST verify this digest against the live plan BEFORE any `create_goal` or `.omo/boulder.json` writes.
- `--agent <role>` (optional): explicit execution lead forwarded by the launcher or handoff (`sisyphus`, `hephaestus`, or `atlas`). Reject `prometheus` or any unknown role. Role-selection heuristics live solely in `ulw-plan` and the launcher — never duplicate role-selection routing logic inside `ulw-execute`.

## Light profile (`--light`)

Keep: the plan, Boulder state, the goal, the todos, delegation and its parallelism, verified-receipt completion, and the delivery mode. Change exactly these rules, and nothing else:

- **One worktree for the whole plan.** Create it once before the first dispatch (or use `--worktree`) and run every wave in it. Waves and lanes get no worktrees of their own, and under `--make-pr`/`--ship` the whole plan ships as one PR.
- **Collapse per-checkbox gates into one end-of-plan independent verification pass (never self-report-only completion).** Skip Phase 4's per-checkbox five-gate cycle, per-checkbox `DoneClaim`/`AdversarialVerify` loops, and per-checkbox adversarial-class probes. Worker self-report alone NEVER completes a checkbox or the plan: dispatch implementation across waves while keeping checkboxes `- [ ]` (and their todos open, tracking landed worker `DoneClaim`s so todos, Boulder state, and plan checkboxes stay in sync), and mark checkboxes `- [x]` only after the end-of-plan independent verification pass returns `confirmed` with captured Manual-QA and cleanup receipts. When handoff or verified-receipt constraints apply (including any `--brief`, `--expected-plan-sha256`, or `--agent` handoff run), never mark completion without verified receipts.
- **Consolidated ledger receipts (no per-step evidence directories).** Implementation workers write no per-step evidence directories; the ledger holds the `run-start` entry with `"profile": "light"` (so a resumed session keeps the profile) and the `final-verification` entry containing the verified receipts (consolidated `DoneClaim`, independent `AdversarialVerify` `confirmed` verdict, Manual-QA artifact, applicable adversarial probe results, and cleanup receipts).
- **Verify independently once, at the end.** After all implementation tasks finish, an independent verifier worker (not the implementer, and never root) runs the plan's verification commands, probes applicable adversarial classes, executes one real-surface Manual-QA against the plan's acceptance criteria, captures the QA artifact and cleanup receipts, and issues an `AdversarialVerify` verdict. Final Verification Wave rows collapse into this pass. Only when this pass returns `confirmed` with captured QA and cleanup receipts may checkboxes be marked `- [x]` (applying Phase 5's checkbox-only reseal rules on split plans). If it fails, send the failures back to implementation workers and run a fresh independent verification pass. Stop after the same failure twice or after three failed passes, mark unmet/dependent rows `- [~]` with gaps, and report the run as unmet.

## Goal and todo discipline (MANDATORY)

Do ALL of this immediately after the plan is selected AND Phase 1's full-plan read, execution-lead verification, and `--expected-plan-sha256` check have PASSED, BEFORE the first implementation dispatch. Never call `create_goal` or write `.omo/boulder.json` before Phase 1 verification passes. Skipping any step is a defect.

1. **Set the goal, in detail.** When a goal tool is available (`create_goal`), call it with a DETAILED objective: the plan name and path, the concrete end state, the phase and task counts, the delivery mode (direct, `--make-pr`, or `--ship`), and how completion will be verified. One work session = one registered goal (the goal tool holds one active goal); each phase then carries its own concrete goal — the ledger entry Phase 2 records before the wave's first dispatch, defined from the previous phase's landed and verified evidence. No goal tool -> record the same objective as the first ledger entry.
2. **Register every phase and task as todos.** Mirror the plan into the todo/plan tool of your harness: one phase per plan wave, one todo per column-zero checkbox (including the final verification wave). Register ALL of them up front - never keep tasks in memory only.
3. **Keep them current at every moment.** Mark a todo in_progress when its work dispatches and done immediately after its verification passes. Never batch-complete at the end, never execute work that is not a registered todo; discovered work inside the change's blast radius — the request not delivered, a regression this change introduces, an invalid proof, a failing test or stale doc of touched code — is appended to the plan as a follow-up checkbox after the checkpoint in progress, mirrored as a todo, and fixed to the ideal state once that checkpoint closes; it joins the open checkpoint only when it blocks that checkpoint's acceptance; a defect outside it gets a tracked issue with reproduction and evidence and a line in the final report. A worker that meets a defect outside its assigned files reports it instead of fixing it; only the orchestrator appends the checkbox and dispatches it to a correctly scoped unit. The todo list, Boulder state, and plan checkboxes must always tell the same story.

## Phase 1: Select the plan

1. Read `.omo/boulder.json` if it exists.
2. List work plan files under `.omo/plans/`.
3. If `plan-name` was provided, select the matching plan.
4. If exactly one active or paused Boulder work exists for this session, resume it.
5. If no active work exists and exactly one plan exists, select it.
6. If no active work exists and there is no selectable plan, enter **No-plan bootstrap**.
7. If multiple plans remain possible, ask one focused selection question.

### Pre-start full-plan read, lead, and digest verification (BEFORE `create_goal` or `.omo/boulder.json`)

Once a plan is selected (including any plan newly created via **No-plan bootstrap**) and BEFORE calling `create_goal`, registering todos, or creating/updating `.omo/boulder.json`:

1. **Read forwarded brief (if any):** if `--brief "<path>"` was passed, read that attempt brief in full for run context and constraints.
2. **Read the FULL root plan AND every split phase-member file:** read `.omo/plans/<slug>.md` completely. If it contains a `<!-- plan-phases:begin -->` map (or a sibling `<slug>-phases.json` manifest), read EVERY phase-member file (`<slug>-phase1.md` .. `<slug>-phaseN.md`) in full before acting — never execute from the index file alone.
3. **Verify bundle integrity, `--expected-plan-sha256`, and execution lead:**
   - Run the installed `plan-size-guard.mjs <root.md> --check --json` (and `validate-execution-lead.mjs <root.md> --json` for plans that declare a lead) to obtain the live canonical SHA-256 and confirm there is no manifest drift, missing member, or invalid bundle.
   - If `--expected-plan-sha256 <hex>` was provided, require exact case-insensitive equality with the live canonical SHA-256. On mismatch or bundle error, STOP immediately with zero `create_goal` calls and zero `.omo/boulder.json` writes, and report the expected vs live digest.
   - Verify the active execution lead: if `--agent <role>` was forwarded, confirm it is one of `sisyphus`, `hephaestus`, or `atlas` (fail closed on `prometheus` or any invalid value) and confirm the session matches the expected lead. If `--agent` was omitted, verify the plan's declared `Execution lead:` (legacy plans with no declaration default to `sisyphus`; invalid declarations fail closed). Do NOT re-run or duplicate `ulw-plan`'s rubric to pick a different role here.

### No-plan bootstrap

When the user explicitly said `start work` / `$ulw-execute` and no selectable plan exists, treat that phrase as approval: bootstrap `ulw-plan` to create the approved plan before execution and implementation, instead of stalling or asking for generic approval again. A brief or notes file without waves, checkboxes, and acceptance criteria is NOT decision-complete — enter this bootstrap too.

1. Invoke the `ulw-plan` skill from the current request and require its dynamic adversarial workflow: collect, verify, design, adversarial plan-review, synthesize.
2. The generated work plan must be saved under `.omo/plans/<slug>.md` before implementation or Boulder state writes that point at plan work.
3. Use maximum safe parallelism in the generated plan: independent files/tasks fan out; same-file writes, shared state, and named dependencies serialize.
4. Preserve safety boundaries. Ask one focused question only when the objective is missing, destructive, or has a safety/product ambiguity that repository exploration cannot resolve.
5. After the plan exists, pass back through Phase 1's mandatory **Pre-start full-plan read, lead, and digest verification** (read the full root plan and every split phase-member file plus any forwarded `--brief`, and verify bundle integrity, `--expected-plan-sha256` when provided, and the execution lead via `plan-size-guard.mjs <root.md> --check --json` and `validate-execution-lead.mjs <root.md> --json`) BEFORE completing **Goal and todo discipline** (`create_goal`, todos) and entering Phase 2 (`.omo/boulder.json`). Never bypass Phase 1 verification straight into Phase 2.

## Phase 2: Create or update Boulder state

Only after Phase 1's pre-start full-plan read, lead, and digest verification has PASSED (including after **No-plan bootstrap**), write `.omo/boulder.json` before implementation starts. Prefix session ids with `senpi:` so the continuation hook can identify its own session.

```json
{
  "schema_version": 2,
  "active_work_id": "<work-id>",
  "works": {
    "<work-id>": {
      "work_id": "<work-id>",
      "active_plan": ".omo/plans/<plan-name>.md",
      "plan_name": "<plan-name>",
      "session_ids": ["senpi:<session_id>"],
      "status": "active",
      "worktree_path": null
    }
  }
}
```

Every phase (plan wave) runs in its own task-owned worktree with its own goal (under `--light`, one worktree serves every phase): before the wave's first dispatch, record the wave's goal — its checkboxes and their acceptance criteria — as a ledger entry, then `git worktree add <repo>-wt/<plan>-<wave> <branch off the integration base>` (or verify a `--worktree` path with `git worktree list --porcelain`), store the absolute path as `worktree_path`, run every edit, command, test, and evidence capture inside it; the wave lands on the integration base once each of its checkboxes is verified or `[~]` (direct merge, or the PR under `--make-pr`/`--ship`; a `[~]` row's unverified changes do not land: a dispatched worker reverts them in the wave worktree before landing, and the `unmet` entry records the revert), and the next wave branches from that landed base. Use the bundled ultrawork directive’s Task resources and todo rules at wave/worktree creation; read those sections if absent from context.

## Parallel delivery lanes (teams and worktrees)

Solo orchestration with parallel background workers is the default topology. Decide once, when the wave's lanes are known, and record the verdict in the ledger:

- **Independent lanes -> parallel workers.** Separate files, no shared contract: one parallel spawn burst; no team.
- **Dependency-ordered lanes -> one `workflow` run per wave.** Sub-tasks with real ordering between them (C needs A and B finished first) and a harness with a native `workflow` tool: dispatch the wave as ONE run (one producer node per lane; add a verification node only when the wave's check is too long to run yourself); recover inside it with `retry`/`amend`/`send`; let the run's settle wake you instead of arming per-lane watchers; the next wave is a NEW run (use `amend` only to re-run the current wave after its definition changed) — never one graph for the whole plan. When the harness lists the `mass-ulw` skill, read its `SKILL.md` and `references/planning.md` IN FULL before defining any graph.
- **Overlapping lanes -> a team.** The lanes touch the same module or contract AND running them concurrently actually finishes sooner: stand up a team (where the harness has one) so one lane's discoveries relay through you mid-flight.
- **PR-mode independent lanes -> a worktree per lane.** Under `--make-pr`/`--ship` (never under `--light`), when a wave holds independent checkboxes, give each lane its own branch and task-owned worktree, delivered as its own PR.

Landing rules, regardless of topology:

- **Merge per verified unit.** A lane lands the moment its own gates pass — it never waits for the slowest sibling. Integrate landed work back into the base the remaining lanes branch from.
- **Only the orchestrator merges.** Workers and team members never merge and never push the base branch.
- **Conflicts are the orchestrator's job.** Decide the landing order and tell the later lane what changed; a worker never resolves a sibling's conflict blind.

## Phase 3: Execute the next checkbox

1. Read the full selected plan.
2. Find the first unchecked column-0 checkbox in `## TODOs` or `## Final Verification Wave`.
3. Ignore nested checkboxes under acceptance criteria, evidence, and definition-of-done sections.
4. Classify the checkbox tier and record it in its ledger entry. Default is LIGHT — a narrow change inside existing layers. Take HEAVY only on a fact you can point to: a new module / abstraction / domain model; auth, security, or session; an external integration; a DB schema or migration; concurrency or transaction boundaries; a cross-domain refactor; or the plan or user signals care. When unsure, take HEAVY; upgrade and redo skipped gates the moment a HEAVY fact surfaces; never downgrade.
5. Decompose that checkbox into atomic sub-tasks sized for ONE worker in ONE run — a sub-task that would need mid-flight steering is two sub-tasks. Collect every other unchecked checkbox in the same plan wave whose dependencies are met — their lanes execute concurrently.
6. **DELEGATE EVERYTHING. YOU NEVER IMPLEMENT.** Route every sub-task through the delegation router below, then dispatch ALL independent sub-tasks across those checkboxes in one parallel worker-spawn burst (a single batched spawn call where the harness supports it); route named dependencies per the lane-topology decision above. Verification and checkbox marking stay per-checkbox.
7. Give every dispatched sub-task its completion condition and its role: the brief names the unit, allowed files, acceptance evidence, and states that the worker is its executor, does it itself, and does not delegate it. Watch for its completion per the section below. A dispatch whose completion nobody watches is an unfinished dispatch.

### Monitor every dispatched subagent to its completion condition

A spawned worker is not fire-and-forget. For EACH subagent in the burst, name the observable state that ends its lane — the file written, the PR opened, the checkbox's gates green — and put a watcher on THAT state, never on a clock.

- **Arm one watcher per lane, at spawn time.** The worker's own completion arrives on its own as an injected notification; arm an explicit `monitor` on top of it only when the lane's completion condition lives OUTSIDE the child's final message — CI turning green, a log line, a build artifact appearing, a branch landing. Watch the state itself (`monitor` with a command that exits or emits on that condition), and keep the burst's watchers distinct so one lane firing never reads as another's.
- **NEVER poll and NEVER sleep.** No `sleep`, no timed retry loop, no re-reading the same status hoping it changed. Between waves, do independent root work or end the turn; an idle session is always woken. A single `task_output({ mode: "tail" })` peek is allowed only when a midpoint decision genuinely depends on it.
- **Tear the watcher down the instant it resolves.** The moment a monitor fires, or you discover it was armed on the WRONG condition (it watches a path the lane never touches, a pattern that can never match, a lane you already cancelled), stop it with `kill_bash` and say so in the ledger. A stale watcher re-fires on unrelated output and corrupts the next wave's verdict.
- **Then advance.** Fired watcher plus verified evidence means that lane's gates run and its checkbox closes; a mis-set watcher means re-arm it on the right condition or drop it, and continue. Never let a dead watcher hold the run open, and never treat watcher silence as a pass.

### Delegation router — recommended task executor category

When the plan annotates a todo with `Recommended task executor category:`, follow that annotation; deviate only for a reason recorded in the ledger entry. Otherwise route by shape, in the omo category vocabulary (category-capable harnesses pass it directly on the worker-spawn tool, e.g. `task(category="quick", ...)`; others map the parenthesized difficulty):

| Category | Route here |
| --- | --- |
| `quick` (low) | mechanical, single-file, boilerplate, config/copy — the default for every splittable piece |
| `unspecified-low` (low) | small tasks that fit no other category |
| `unspecified-high` (medium) | standard features across a few files with known patterns |
| `visual-engineering` (medium) | frontend, UI/UX, styling, animation |
| `writing` (low) | documentation and prose |
| `deep` (medium) | hairy debugging, research-heavy or subtle cross-module work whose mechanism must be traced before it changes |
| `architect` (xhigh) | ONE genuinely hard, logic-heavy or system-level problem — hand it the goal, not step-by-step instructions |

Sizing is a two-branch decision made per checkbox, before dispatch:

- **Splittable work splits.** When the checkbox decomposes into independent pieces, dispatch them as a swarm of `quick`/`unspecified-low` workers in ONE parallel burst — many small cheap workers in parallel beat one large delegation.
- **Cohesive hard work stays whole.** When splitting would sever shared reasoning (one algorithm, one migration, one subtle bug), send the WHOLE problem to `deep` or `architect` as ONE delegation. Never force-split work whose parts share one insight.

Git operations are not a category: route them to a `quick` worker and name the `git` skill in its brief (`load_skills` where the spawn tool takes it). Pull requests, CI waits and merges go through the `github` skill, never the gh CLI.

Each sub-task message must include:

1. Goal and exact files or directories in scope.
2. The tests already covering the touched behavior, READ before any edit as the behavior of record (intent, coverage, pass); a bug's reproduction captured before the fix. A new test ONLY where the repository keeps tests for this behavior AND a regression would otherwise pass unnoticed by the sub-task's Manual-QA scenario — never one that mirrors its implementation (mock-call assertions, pinned constants) or restates the change.
3. Implementation constraints from the plan and project rules.
4. Automated verification commands to run.
5. One Manual-QA channel, named with the exact tool and exact invocation (the literal `curl`, `send-keys`, `page.click` / `session.click`, payload, selectors, and the binary observable that decides PASS/FAIL), not "verify it works". A LIGHT checkbox needs one real-surface proof of its deliverable, and auxiliary surfaces (CLI stdout, DB state diff, parsed config dump) are first-class when the surface is CLI- or data-shaped:
   - HTTP call: `curl -i` against the live endpoint.
   - Terminal / TUI: drive a real pty; `tmux send-keys` is fine for a boot/behavior smoke, but color/layout/CJK evidence goes through the xterm.js web terminal below, NEVER `tmux capture-pane`.
   - Browser use: omowright from js eval (staged in the `browser` skill) — the owned engine (`connectPipe` on a task-owned profile, `connectCloakProfile` for bot-scored targets) for unauthenticated pages, the attached engine (`connectBrowserSkill()` in the user's signed-in browser) when the page needs their login; never a clone of or a launch against the live profile.
   - Computer use: OS-level GUI automation against the running desktop app when the surface is not a page.
   - TUI visual evidence: when a TUI claim needs visual QA or PR proof, run `bun script/qa/web-terminal-visual-qa.mjs --title "<surface>" --command "<cmd>" --input "{Enter}" --evidence-dir <dir>` (real pty rendered through xterm.js in Chrome) and attach `terminal.png` plus `metadata.json`.
6. The adversarial classes that apply to this sub-task (from the 9 ultraqa classes) and how each is probed.
7. Required artifact path and cleanup receipt.
8. Tool-use expectations: batch independent tool calls in parallel; when the harness exposes a code-execution surface (eval), use it for multi-call steps instead of one-by-one calls.

The 9 ultraqa classes are trigger-mapped: new input parsing → malformed input; untrusted external text → prompt injection; resumable or long-running flows → cancel/resume; generated or cached artifacts → stale state; uncommitted user files in scope → dirty worktree; long external commands → hung or long commands; new or timing-sensitive tests → flaky tests; log-based success claims → misleading success output; mid-operation interrupts → repeated interruptions. A class applies when its trigger fact holds. Probe each applicable class; record the rest as not-applicable with a one-line reason.

## Phase 4: Verify and record evidence

Under `--light`, collapse per-checkbox Phase 4 runs into the single end-of-plan independent verification pass from the light profile (capturing the Manual-QA artifact, applicable adversarial probes, cleanup receipts, and an independent `AdversarialVerify` `confirmed` verdict before any checkbox is marked `- [x]`). Otherwise, for each checkbox, complete all five gates before marking it done:

1. Plan reread: confirm the checkbox and acceptance criteria.
2. Automated verification: run tests, typecheck, lint, build, or the plan-specific equivalent.
3. Manual-QA channel: capture a real artifact, not a dry-run claim.
4. Adversarial QA: exercise every class the Phase 3 trigger map marks applicable and capture the observable result for each.
5. Cleanup: register every QA resource teardown as its own todo when spawned (QA scripts, tmux assets, browser sessions, PIDs, ports, containers, temp dirs), execute each, and capture the receipt. No QA asset is left running.

Append evidence to `.omo/ulw-execute/ledger.jsonl`, one JSON object per line. Include at least `event`, `plan`, `task`, `session_id`, `commands`, `artifact`, `adversarial_classes`, and `cleanup` fields, plus `attempt` and `checkpoint_opened_at` on every entry tied to a checkbox. `adversarial_classes` lists each probed class with its observable result and each ruled-out class with a one-line reason.

### Completion contract

A worker done claim is never final: each implementation sub-task returns a `DoneClaim`, a different context runs `AdversarialVerify` probing or reproducing the claim, failures loop back to the executor, and only a confirmed verifier verdict becomes `FullyDone`.

```json
{
  "DoneClaim": {
    "task": "<task id/title>",
    "changed_files": ["path"],
    "tests": ["exact command + result"],
    "manual_qa": ["artifact path"],
    "cleanup": ["receipt"],
    "risks": ["known risk or none"]
  },
  "AdversarialVerify": {
    "verdict": "confirmed | false-positive | needs-fix | needs-human-review",
    "failure_class": "none | product | harness",
    "evidence": ["file path, command, log, artifact, or explicit not inspected"],
    "repro": "exact command or manual steps when available",
    "confidence": 0.0
  }
}
```

Rules:
- `confirmed` is the only pass verdict. `false-positive`, `needs-fix`, and `needs-human-review` all block checkbox completion.
- The verifier must be independent from the executor: use the harness's gate reviewer (see the harness compatibility section) or a fresh reviewer worker on a strong model. Root never verifies; it records the verifier's verdict.
- A worker done claim must be independently verified (per checkbox in default mode, or via the collapsed end-of-plan independent verification pass under `--light`) before it becomes checkbox or plan completion — never from worker self-report alone.
- On a non-confirmed verdict, append the feedback to the ledger with the attempt number and its failure signature (the failing check plus its first error line, with volatile values stripped: temp-dir paths, timestamps, process and run ids, durations). Attempts count per checkbox across all its sub-tasks and re-splits, timed from its first dispatch (`checkpoint_opened_at`). STOP when the same signature repeats on consecutive attempts, on the 8th failed attempt (when distinct failure signatures show progress), or 4 hours after the first dispatch (a plan may change these numbers, never remove the stop). When the 3rd failed attempt occurs with a distinct (non-repeating) failure signature, do NOT stop: before dispatching attempt 4, run one read-only `architect` root-cause diagnosis covering the attempts 1-3 failure history and counterexamples to pivot from point-patching to a structural fix, record the diagnosis in the ledger (`event: "strategy-pivot"`), and forward that strategy into attempt 4 (the diagnosis itself does not count as an attempt). Check the 4-hour bound also when a lane's watcher fires or the turn resumes without a verdict; when it has passed, cancel that lane and stop the same way: mark the checkbox `- [~]` (the plan grammar's blocked state) with a one-line gap naming what is unmet and the last evidence, mark every checkbox that depends on it, directly or through another `[~]` row, `- [~]` with the gap `blocked by <id>`, close the todo of every row marked `[~]` here labelled `blocked: <gap>`, append an `unmet` ledger entry listing what each attempt changed, and continue in the same turn with the next checkpoint that depends on none of them, or with Completion when none remains. Otherwise leave the checkbox `- [ ]` and re-dispatch the executor with the exact failure (plus the `architect` pivot strategy on attempt 4).
- A `[~]` row counts as closed, never as a met dependency: Phase 3 skips it, Completion starts once every top-level row is `[x]` or `[~]`, and the `ORCHESTRATION COMPLETE` block names each `[~]` row with its gap; a block with any `[~]` row is a partial-delivery report, never a success claim, and the run's goal is reported unmet. Final Verification Wave rows are never dependents of a `[~]` row: they verify the landed work and report each `[~]` row as a known gap, which alone never fails a final-wave row. A `[~]` gap is never re-queued as a new checkbox in this run, by the blast-radius rule or by a final-wave verdict; the one harness-repair follow-up in the next rule is the only exception.
- The verifier sets `failure_class`. A `harness` failure (the runner, fixture, CI job or environment failed and the product behavior was never exercised) gets one repair dispatch inside the checkpoint, which does not count as an attempt; when it recurs, stop as above with the harness gap named and append the harness repair once as a follow-up checkbox; a harness-repair follow-up that stops is reported, not re-appended.
- The verifier must probe the applicable adversarial keys, including `stale_state`, `dirty_worktree`, and `misleading_success_output`, before allowing `FullyDone`.

## Phase 5: Mark progress

Only after independent verification passes with verified receipts — per checkbox in default mode (verified worker `DoneClaim`, independent `AdversarialVerify` `confirmed` verdict, Manual-QA artifact, adversarial probes, and cleanup receipts), or via the single end-of-plan independent verification pass with captured QA and cleanup receipts under `--light` (never from worker self-report alone, and never without verified receipts when handoff/verified-receipt constraints apply):

1. Edit the plan checkbox from `- [ ]` to `- [x]` (or `- [~]` with its one-line gap when stopped as unmet).
2. **Split-plan checkbox-only reseal:** when marking checkboxes in a split plan, change ONLY the top-level checkbox token (`- [ ]` -> `- [x]`, or `- [ ]` -> `- [~]` with its one-line blocked gap when stopped as unmet) — never alter prose, execution lead, rationale, or scope. **BEFORE running `--reseal`**, inspect the FULL pending diff across the root plan (`<slug>.md`) AND every split phase-member file (`<slug>-phase<N>.md`) and verify that ONLY top-level checkbox tokens (`- [ ]` -> `- [x]` / `- [~]`, plus the one-line `[~]` gap if blocked) changed across the entire bundle, with zero unrelated prose, execution-lead, rationale, or scope drift. **If ANY non-checkbox drift is present in the root or any phase member, ABORT and REFUSE to run `--reseal`** (report the drift instead of sealing it). Only after confirming the entire pending bundle diff is checkbox-only, run `plan-size-guard.mjs <root.md> --reseal --json`, followed immediately by `plan-size-guard.mjs <root.md> --check --json` and `validate-execution-lead.mjs <root.md> --json` so the bundle manifest stays sealed, drift-free, and lead-valid.
3. Re-read the plan (or edited phase-member file) and confirm the remaining count decreased.
4. Append a `task-completed` ledger entry with verified receipts (or under `--light`, record the consolidated `final-verification` ledger entry carrying those verified receipts).
5. Continue with the next checkbox. Do not ask whether to continue.

## Completion

When all top-level checkboxes in `## TODOs` and `## Final Verification Wave` are complete:

1. Run the plan's final verification commands.
2. Under `--make-pr` or `--ship`, finish the lifecycle from the last phase's worktree: sync `.omo/` state back to the main repo, create or update the PR, and wait for review/verification gates. Then follow the delivery mode: `--ship` merges per the repository's merge policy; `--make-pr` hands off with the PR URL and merges only if the user asks. Remove the worktree only after a successful merge or that explicit handoff. Finish directory teardown per Task resources and record its receipts.
3. Remove or mark the Boulder work as completed.
4. Print an `ORCHESTRATION COMPLETE` block with the plan path, verification commands, artifacts, and cleanup receipts.

## Hard rules

- No production change before the tests covering that behavior were read and a bug's reproduction captured; existing tests are green on the unchanged code first, and one that contradicts the intent is a FINDING, never edited green.
- No `--dry-run` as completion evidence.
- No tests-only completion claim. A Manual-QA artifact is required.
- **NO DIRECT IMPLEMENTATION BY THE ORCHESTRATOR (all 3 leads: `sisyphus`, `hephaestus`, `atlas`).** Root NEVER edits product files, writes tests, or runs QA itself; a spawned worker does, and no checkbox or plan completion may be marked from worker self-report alone — verified receipts (`DoneClaim` + independent `AdversarialVerify` `confirmed` verdict + Manual-QA artifact + cleanup receipts) are required (per checkbox in default mode, or via the single end-of-plan independent verification pass under `--light`, and always required when handoff/verified-receipt constraints apply). Atlas is prompt-neutral, so `ulw-execute` enforces this rule for Atlas identically to Sisyphus and Hephaestus.
- **Full read and integrity check before state writes (including after No-plan bootstrap).** Read the full root plan, all split phase-member files, and any forwarded `--brief`, and verify bundle integrity, the execution lead, and `--expected-plan-sha256` (when provided) BEFORE any `create_goal` or `.omo/boulder.json` write. Never bypass Phase 1 verification after No-plan bootstrap, and never duplicate role-selection routing logic in `ulw-execute`.
- **Checkbox-only reseal on split plans.** BEFORE running `plan-size-guard.mjs <root.md> --reseal --json`, inspect the full pending diff across the root plan and every split phase-member file and verify that ONLY top-level checkbox tokens (`- [ ]` -> `- [x]` / `- [~]`, plus a one-line `[~]` gap if blocked) changed — with zero unrelated prose, execution-lead, rationale, or scope drift (abort and refuse to reseal if any non-checkbox drift is present). Only after confirming the diff is checkbox-only, immediately run `plan-size-guard.mjs <root.md> --reseal --json`, `plan-size-guard.mjs <root.md> --check --json`, and `validate-execution-lead.mjs <root.md> --json`.
- No completion claim while an applicable ultraqa adversarial class was never probed. Each applicable class needs a captured observable result; each skipped class needs a one-line not-applicable reason in the ledger.
- No implementation, review, or merge in the main checkout; every phase works in its task-owned worktree (or the single plan-wide task-owned worktree under `--light`).
- No unprefixed session ids in Boulder state. Sessions are always recorded as `senpi:<session_id>`.
- No stale-memory execution. The plan and ledger are the durable source of truth.
