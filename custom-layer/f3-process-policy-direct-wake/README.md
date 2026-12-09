# F3 process policy candidate

This is the #1294 G1 candidate for the accepted r1 plan
`2a4563fe610277b750baf6043f3380d65a7cc7bfbc4c9f34f967e16ed0b42ebc`.
It is not installed or approved for live observation. G2 through G5 remain closed.
The original F3, FAIL/REJECT-B1, game plan 2/8 and SDK 3/15 remain unchanged.

The exact 5.1.60 original `omo-task.js` hash is
`f6deddc72924134b7ddbae9fafdd4912cc79faf151c2921357a1a2c19d640441`.
`qualification.json` pins the engine inputs. `patch.mjs` preserves the four policy
fields at the actual process adapter and connects existing CG startup and argv to
the candidate runtime. Its inverse must restore the whole original hash.

The QA policy keeps the original ten names and adds only `monitor` and
`kill_bash`. Explicit deny semantics are preserved and conflicts reject before a
prompt. The parent supplies a current inventory and resolved model in task-private
environment input; the child must independently attest the effective tools,
model, role bytes and actual session. Inventory assertions alone are not proof.
The capsule writes role and policy files exclusively under the owned state root.
The policy path is removed from the child environment after load.

Native `get_state` establishes child binding before the five-second policy RPC
deadline. Existing model, fallback, variant and extension inputs are retained.
The extension registers no tools. It returns enforced tool-call blocks for shell
effects, foreign or second subscriptions, ended/foreign/all cancellation and
out-of-bound output writes. A normal CREATE watch ends automatically; its ended
state must not require a successful kill.

`probe.mjs` executes the actual extracted adapter and argv builder. The original
currently reproduces all four missing fields. Unit/protocol tests use the actual
CG method, native parser/registry and shipped OMO LSP component. The isolated
subprocess tests use the installed classic RPC entry and native IH transport with
a deterministic local fake provider. They do not invoke a real model, create a
native F3 task or register a real watch.

The test driver replaces the cG lifecycle handle with a bounded test transport
surface. It therefore proves policy propagation and final provider input, not
task-manager allocation, resident automatic wake or live monitor settlement.
Those remain task8/G4 work. Provider mutation rejection is a candidate
qualification result, not a claim that an arbitrary extension is an OS sandbox.

All test processes have private temporary, home, session and cache paths. Real
RPC test processes reject network connection attempts before making them.
`proof-runner.mjs` records raw stdout/stderr, commands, exit codes, process birth
time and nonce, and exit receipts under the dedicated qualification directory.
Tests retain failed attempts and never reinterpret import errors as policy
defects. No dependency installation is required.

The management files `check-patches.mjs`, `PATCHES.md` and
`UPDATE-RULES.ko.md` had existing dirty changes and their current writer was not
attested. They are on HOLD. No registration or inverse-normalization edit has
been applied to them. A candidate verdict must report that boundary explicitly;
it cannot imply global PASS or erase neighboring incomplete evidence.

`management-delta.mjs` contains the exact, unapplied management transformation and
inverse. It refuses any drift from the captured dirty bytes. It is not a writer
handoff and has not changed those files. The actual full before/after checker
returned exit 1 for two already-active unledgered entries; all existing rows and
incomplete reasons stayed unchanged. That failure is preserved, not relabeled 3.

The observer CLI implements preparation and identity binding only. `run` rejects
before starting anything because task8/G4 is outside G1. The oracle accepts
10/30/45 seconds exactly and rejects one nanosecond beyond; it requires the same
observer's raw termination, direct read, native state inspection and settlement
references. Parent cleanup cannot become observer settlement.

The candidate startup request uses the existing 30-second native RPC cold-start
budget, followed by a separate five-second policy receipt deadline. No retry is
added, and the observer's 10/30/45-second criteria do not change.

CLI surfaces:

```text
node probe.mjs --package-root <owned fixture> --expect defect-present --out <new evidence>
node installer.mjs --fixture-root <owned fixture> --apply
node installer.mjs --fixture-root <owned fixture> --remove
node observer-harness.mjs prepare --options <owned options JSON>
node candidate-gate.mjs --qualification <qualification JSON> --out <new result>
node verify-evidence.mjs --qualification <qualification JSON> --run-root <owned run> --check code
```

All CLIs support `--help`. A successful fixture apply is not a live installation;
a strict candidate BLOCK is expected while management ownership or the full
global prerequisite is unresolved. Exact task/session allocation, real CREATE
wake and independent code review have not been performed.

Read `E/G1-ACK.json`, `E/G1-OWNERSHIP.json` and `E/G1-PROGRESS.md` for the current
run, then the final `E/G1-RESULT.json` when it exists. Intermediate test evidence
is not the final implementation handoff.
