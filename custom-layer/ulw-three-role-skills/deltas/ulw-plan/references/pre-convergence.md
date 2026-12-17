---
name: ulw-plan-pre-convergence
description: Pre-convergence workflow for open-ended ulw-plan requests. Covers repo-first discovery, explicit brownfield opt-in, the parallel 3-persona advisory pass, provenance badges, and compressing forks into 3-5 owner questions.
metadata:
  short-description: Pre-convergence discovery and 3-persona interview guide
---

# ulw-plan Pre-Convergence Guide

Read this guide when `ulw-plan` enters the open-ended deep-interview path (`--deep-interview` or `--interview-only`). Pre-convergence turns a fuzzy goal into a small, concrete set of owner decisions before `seed.mjs` seals the specification.

The goal is simple. Do the research homework first, examine the problem from three independent angles, and only spend the user's attention on forks that actually change what gets built.

## 1. Repo-First Discovery and Explicit Brownfield Opt-In

Read local files before asking the user a single question. Code, tests, configs, and existing docs already answer most factual questions about stack, layout, and conventions. Asking the user what already exists in the repository wastes their time and shifts the planner's job onto them.

Keep project classification separate from directory inspection. Never infer brownfield mode from the presence of `.git`, a `package.json`, or existing files in the working directory. Scratch folders, monorepo subdirectories, and standalone tools often live inside a git repository even when the user wants a clean greenfield design.

Treat every request as greenfield by default. Switch to brownfield mode only when the user explicitly opts in, such as passing `--brownfield` or stating clearly that the work modifies or integrates with an existing codebase. Record that choice in the interview snapshot with `brownfield_opt_in: true` and an `opt_in_ref` pointing to the user's statement. That way the ambiguity scorer only applies brownfield weights and context checks when the owner actually asked for brownfield work.

## 2. Parallel 3-Persona Advisory Pass

Once initial repo discovery maps the relevant files, launch three independent advisory perspectives in parallel in a single turn. Running them together gives you structural, ontological, and adversarial angles without adding serial latency.

Use these exact routing selectors and keep every call free of any `model` override so each lane runs on its configured routing chain:

| Persona | Selector | Focus |
| --- | --- | --- |
| Architect | `category:"architect"` | Structural root causes, module boundaries, coupling, blast radius, and minimal migration paths |
| Ontologist-Product | `subagent_type:"explore"` + `subagent_type:"librarian"` | Essence vs symptom, hidden prerequisites, repo conventions (`explore`), and external docs or contracts (`librarian`) |
| Contrarian | `category:"ultrabrain"` | Invert key assumptions, test whether the problem statement is right, weigh doing nothing or a simpler path, and flag incidental complexity without shrinking requested scope |

If `architect` or `ultrabrain` is not listed in the active session's available categories, skip that unavailable lane quietly instead of forcing a different category or overriding a model.

### Advisory-Only Prompt Contract

Every persona dispatch is strictly read-only. Start each prompt with these five headers so the child stays bounded and returns structured claims rather than edits:

```text
TASK: <persona role and specific question to analyze>
DELIVERABLE: <concise advisory text: findings, risks, and concrete decision forks>
SCOPE: <exact paths, modules, or external docs to inspect; advisory-only, read-only, no file edits>
VERIFY: <evidence each claim must cite, such as file paths and line ranges or doc URLs>
STOP WHEN: <observable condition where analysis is sufficient to return>
```

Treat every persona response as a claim until you verify it against the repository or primary documentation. Never let a persona edit files or make final product choices on the user's behalf.

### Plan-Gated Reviewer Boundary

Do not spawn `plan-consultant` or `plan-reviewer` during pre-convergence. Neither agent is allowed before `.omo/plans/<slug>.md` exists on disk. Pre-convergence is for discovery and decision gathering; gap analysis and high-accuracy plan review belong strictly to the post-approval planning phase after the plan file is written.

## 3. Provenance Badges

Tag every claim, requirement, default, and exclusion with one of eight provenance badges. Separating observed facts from owner decisions keeps adopted observations from quietly turning into unapproved requirements.

| Badge | Meaning | When to use |
| --- | --- | --- |
| `from-code` | Fact verified directly in local files | Existing APIs, schemas, patterns, or constraints; cite `path#Lstart-Lend` in brownfield mode |
| `from-user` | Explicit decision or preference stated by the owner | Requirements, trade-off choices, explicit approvals, or brownfield opt-in |
| `from-research` | Fact from external documentation or specs | Third-party API limits, library behavior, or standards gathered via `librarian` |
| `from-goal` | Directly entailed by the user's stated objective | Core deliverables that must hold for the goal itself to be true |
| `convention` | Established repo or ecosystem convention | Formatting, naming, or test layout already followed in the codebase |
| `default` | Reversible best-practice choice adopted by the planner | Safe internal defaults that can be changed cheaply later |
| `assumption` | Unverified hypothesis that still carries risk | Gaps that need confirmation if they affect architecture or verification |
| `out-of-scope` | Explicit non-goal or deferred capability | Adjacent features intentionally excluded to prevent scope creep |

Facts (`from-code` and `from-research`) inform your questions, but a fact alone is not a requirement. Promote an item to a hard requirement or acceptance criterion only when it traces to `from-user`, `from-goal`, or a surfaced `default` the owner accepted.

## 4. Compressing Forks into 3-5 Owner Questions

After the 3-persona pass returns, synthesize all findings into a short list of unresolved decision forks. Filter every candidate question before showing it to the user:

1. **Answerable from evidence**: If reading one more file or doc settles it, check the source and record `from-code` or `from-research` instead of asking.
2. **Reversible internal detail**: If the choice does not change external behavior, data shape, or cost, adopt a clean `default`, record its reversibility, and skip the question.
3. **Genuine owner decision**: Keep the question when it affects an irreversible or destructive action, public config or schema shape, external dependencies or spend, scale or capacity targets, audience or compliance limits, or ownership and verification boundaries.

Compress the surviving forks into **3-5 focused questions** (`Q1` through `Q5`) across **1-2 rounds** (at most 2 rounds and 5 questions total). Keep each question to one or two plain sentences that state the concrete options and your recommended default.

### Breadth, Hard Facts, and Closure

Keep every active track visible when a request spans multiple deliverables so the interview does not tunnel into one subtopic and leave the rest vague. Before closing pre-convergence and running `seed.mjs --seal`, verify that concrete values are pinned rather than placeholders:

- Referenced repositories, directories, or data sources have real paths.
- External services have a clear access story or are marked `out-of-scope`.
- Each acceptance criterion has an observable outcome plus a concrete verification command, exact portable artifact path, or explicit exemption reason.

Stop asking once no remaining uncertainty would materially change implementation. A low ambiguity score is permission to audit closure, not a reason to keep polishing wording. When the owner's answers close the material forks, save the snapshot with `seed.mjs --save`, seal the Seed with `seed.mjs --seal`, and move cleanly to the approval brief (or stop if `--interview-only` was requested).
