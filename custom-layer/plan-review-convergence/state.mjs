// allow: SIZE_OK - one atomic ledger store: lock, budget, revision guard and reservation transitions share one state directory.
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { orphanEvidence } from "./orphan.mjs";
import { readPlanBundle } from "./plan-bundle.mjs";

export const SCHEMA = "plan-review-convergence/budget/v1";
export const DEFAULT_BUDGET = null;
export const GUARD_SCHEMA = "plan-review-convergence/revision-guard/v1";
const LOCK_RETRY_MS = 5;
const LOCK_TIMEOUT_MS = 5000;

export function resolveBudget(explicit) {
  if (explicit === undefined || explicit === null) return DEFAULT_BUDGET;
  if (!Number.isInteger(explicit) || explicit < 1 || explicit > 5) {
    throw new Error("INVALID_BUDGET");
  }
  return explicit;
}

/**
 * The stored `B` is not the limit by itself.  Only an explicit owner request
 * (1-5) caps automatic rounds; a default or missing request is unlimited.  A
 * legacy ledger (no source field) keeps its recorded explicit limit, while only
 * its historical default B=5 becomes unlimited.
 */
export function effectiveBudget(state) {
  if (!state) return null;
  const budget = state.B;
  if (budget === null || budget === undefined) return null;
  if (state.firstRequestLimitSource === "owner-request") return budget;
  if (state.firstRequestLimitSource === "default") return null;
  if (Number.isInteger(state.firstRequestLimit)
    && state.firstRequestLimit >= 1
    && state.firstRequestLimit <= 5) {
    return budget;
  }
  return budget === 5 ? null : budget;
}

/**
 * Reviewer-only counters.  A consultation reservation is credited by a later
 * `closeConsultation` revision; the raw `autoUsed`/`roundNo` fields of the
 * historical revisions are never rewritten.  `reserve()` and the gate read this
 * one function so budget checks and round numbering cannot drift.
 */
export function reviewUsage(state) {
  if (!state) return { autoUsed: 0, roundNo: 0, consultAutoCredits: 0, consultRoundCredits: 0 };
  const autoCredits = Number.isInteger(state.consultAutoCredits) && state.consultAutoCredits > 0
    ? state.consultAutoCredits
    : 0;
  const roundCredits = Number.isInteger(state.consultRoundCredits) && state.consultRoundCredits > 0
    ? state.consultRoundCredits
    : 0;
  const autoUsed = Number.isInteger(state.autoUsed) ? state.autoUsed : 0;
  const roundNo = Number.isInteger(state.roundNo) ? state.roundNo : 0;
  return {
    autoUsed: Math.max(0, autoUsed - autoCredits),
    roundNo: Math.max(0, roundNo - roundCredits),
    consultAutoCredits: autoCredits,
    consultRoundCredits: roundCredits,
  };
}

/**
 * One authoritative reservation display map: only `B<n>` -> non-empty string.
 * A malformed or empty map is null, so a closure can never be inferred from it.
 */
export function sanitizeDisplayMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const map = {};
  for (const [key, token] of Object.entries(value)) {
    if (!/^B[1-9]\d*$/u.test(key)) continue;
    if (typeof token !== "string" || token.length === 0) continue;
    map[key] = token;
  }
  return Object.keys(map).length > 0 ? map : null;
}

/** Manual resumes are scoped to one stop revision, not to the whole ledger. */
export function manualUsedForStop(history, stoppedRevision) {
  if (!Number.isInteger(stoppedRevision)) return 0;
  const states = Array.isArray(history) ? history : history ? [history] : [];
  return states.filter((state) => state && state.manualForStop === stoppedRevision).length;
}

export function logicalKey({ workspaceId, workspaceRoot, planPath, cwd }) {
  if (typeof workspaceId !== "string" || workspaceId.trim().length === 0) {
    throw new Error("WORKSPACE_ID_REQUIRED");
  }
  if (typeof planPath !== "string" || planPath.trim().length === 0) {
    throw new Error("PLAN_PATH_REQUIRED");
  }
  const root = resolve(workspaceRoot ?? cwd ?? process.cwd());
  const absolute = isAbsolute(planPath) ? planPath : resolve(cwd ?? root, planPath);
  const relativePath = relative(root, absolute).replaceAll("\\", "/");
  if (relativePath.length === 0 || relativePath.startsWith("..")) {
    throw new Error("PLAN_OUTSIDE_WORKSPACE");
  }
  const canonical = relativePath.replace(/\/+/g, "/").replace(/^\.\//, "");
  return {
    key: `${workspaceId.trim().toLowerCase()}::${canonical.toLowerCase()}`,
    canonical,
    workspaceId,
  };
}

function stateDir(root, key) {
  return join(root, createHash("sha256").update(key).digest("hex").slice(0, 16));
}

function stateFiles(root, key) {
  const dir = stateDir(root, key);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^state-\d+\.json$/u.test(name))
    .sort((left, right) => Number(left.match(/\d+/u)[0]) - Number(right.match(/\d+/u)[0]));
}

function keyId(key) {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function requestLockPath(root, eventId) {
  return join(root, "requests", `${createHash("sha256").update(eventId).digest("hex").slice(0, 24)}.lock`);
}

function guardPath(root, key) {
  return join(root, "revisions", `${keyId(key)}.json`);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function readGuard(root, key) {
  const path = guardPath(root, key);
  if (!existsSync(path)) return null;
  const parsed = readJson(path);
  return parsed && parsed.schema === GUARD_SCHEMA ? parsed : { corrupt: true };
}

function chainSha256(states) {
  return createHash("sha256")
    .update(states.map((state) => JSON.stringify(state)).join("\n"))
    .digest("hex");
}

function stateSha256(state) {
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

/**
 * The independent revision guard lives outside the per-plan ledger directory and
 * outside the workspace anchor, so restoring both of those from an older backup
 * still fails closed.  A lower revision, a different chain at the same revision,
 * or an unreadable guard all deny.
 */
function verifyGuards({ root, key, states = null, anchorPath = null }) {
  const history = states ?? readAll(root, key);
  if (history.length === 0) return null;
  const latest = history[history.length - 1];
  const guard = readGuard(root, key);
  if (guard?.corrupt) return "LEDGER_ROLLBACK";
  if (guard && Number.isInteger(guard.lastRevision)) {
    if (latest.revision < guard.lastRevision) return "LEDGER_ROLLBACK";
    if (latest.revision === guard.lastRevision) {
      if (typeof guard.chainSha256 === "string" && chainSha256(history) !== guard.chainSha256) {
        return "LEDGER_ROLLBACK";
      }
      if (typeof guard.lastStateSha256 === "string" && stateSha256(latest) !== guard.lastStateSha256) {
        return "LEDGER_ROLLBACK";
      }
    }
  }
  const anchorFile = anchorPath ?? latest.anchorPath ?? null;
  if (typeof anchorFile === "string" && anchorFile.length > 0) {
    const anchor = readJson(anchorFile);
    if (anchor && Number.isInteger(anchor.lastRevision) && latest.revision < anchor.lastRevision) {
      return "LEDGER_ROLLBACK";
    }
  }
  return null;
}

function updateGuards(root, key, state) {
  const history = readAll(root, key);
  const states = history.length > 0 ? history : [state];
  const latest = states[states.length - 1];
  const guard = {
    schema: GUARD_SCHEMA,
    W: key,
    lastRevision: latest.revision,
    lastStateSha256: stateSha256(latest),
    chainSha256: chainSha256(states),
    hasStop: states.some((entry) => entry.status === "stopped" || entry.status === "stop-unknown"),
    updatedAt: new Date().toISOString(),
  };
  mkdirSync(join(root, "revisions"), { recursive: true });
  writeFileSync(guardPath(root, key), `${JSON.stringify(guard)}\n`);
  if (typeof state.anchorPath === "string" && state.anchorPath.length > 0) {
    const anchor = readJson(state.anchorPath);
    const nextAnchor = {
      schema: "plan-review-convergence/ledger-anchor/v1",
      W: key,
      createdAt: anchor?.createdAt ?? new Date().toISOString(),
      firstRequestEventId: state.firstRequestEventId ?? anchor?.firstRequestEventId ?? null,
      firstRequestPromptSha256: state.firstRequestPromptSha256 ?? anchor?.firstRequestPromptSha256 ?? null,
      firstRequestSource: state.firstRequestSource ?? anchor?.firstRequestSource ?? null,
      lastRevision: guard.lastRevision,
      chainSha256: guard.chainSha256,
      hasStop: guard.hasStop,
      updatedAt: guard.updatedAt,
    };
    mkdirSync(dirname(state.anchorPath), { recursive: true });
    writeFileSync(state.anchorPath, `${JSON.stringify(nextAnchor)}\n`);
  }
}

function hasBackupHistory(dir, depth = 0) {
  if (depth > 4) return false;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (/\.bak/iu.test(entry.name)) return true;
    if (entry.isDirectory() && hasBackupHistory(join(dir, entry.name), depth + 1)) return true;
  }
  return false;
}

function findRequestLedger(root, eventId) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = join(root, entry.name, "state-0.json");
    if (!existsSync(file)) continue;
    const state = readJson(file);
    if (state && state.firstRequestEventId === eventId) return state;
  }
  return null;
}

function validate(state, key, revision) {
  if (!state || state.schema !== SCHEMA || state.W !== key) throw new Error("STATE_INVALID");
  if (state.revision !== revision) throw new Error("STATE_REVISION_MISMATCH");
  if (state.B !== null && (!Number.isInteger(state.B) || state.B < 1 || state.B > 5)) {
    throw new Error("STATE_INVALID");
  }
  if (!Number.isInteger(state.U) || state.U < 0) throw new Error("STATE_INVALID");
  if (!Number.isInteger(state.autoUsed) || state.autoUsed < 0) throw new Error("STATE_INVALID");
  if (!Number.isInteger(state.manualUsed) || state.manualUsed < 0) throw new Error("STATE_INVALID");
  return state;
}

function readAll(root, key) {
  const states = [];
  for (const name of stateFiles(root, key)) {
    const revision = Number(name.match(/\d+/u)[0]);
    const path = join(stateDir(root, key), name);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new Error("STATE_CORRUPT");
    }
    states.push(validate(parsed, key, revision));
  }
  return states;
}

export function readState(root, key) {
  const states = readAll(root, key);
  return states.length === 0 ? null : states[states.length - 1];
}

function withFileLock(lockPath, fn) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd;
  for (;;) {
    try {
      fd = openSync(lockPath, "wx");
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (Date.now() > deadline) throw new Error("LOCK_TIMEOUT");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    rmSync(lockPath, { force: true });
  }
}

function withLock(root, key, fn) {
  return withFileLock(join(stateDir(root, key), ".lock"), fn);
}

function writeRevision(root, key, state) {
  const path = join(stateDir(root, key), `state-${state.revision}.json`);
  writeFileSync(path, `${JSON.stringify(state)}\n`, { flag: "wx" });
  updateGuards(root, key, state);
  return state;
}

export function initialize(args) {
  const { root, workspaceId, workspaceRoot, planPath, cwd } = args;
  const { key } = logicalKey({ workspaceId, workspaceRoot, planPath, cwd });
  const eventId = typeof args.firstRequest?.eventId === "string" && args.firstRequest.eventId.length > 0
    ? args.firstRequest.eventId
    : null;
  // Two slugs that claim the same owner request race on a request-scoped lock
  // before either can create a state-0 ledger.  One plan wins; the other is a
  // duplicate request, not a second budget.
  if (eventId) {
    return withFileLock(requestLockPath(root, eventId), () => initializeLocked(args, key));
  }
  return initializeLocked(args, key);
}

function initializeLocked(args, key) {
  const {
    root,
    planSha256,
    explicitLimit,
    draftLimit,
    firstRequest,
    anchorRoot = null,
  } = args;
  const budget = resolveBudget(explicitLimit);
  const anchorPath = anchorRoot ? join(anchorRoot, `${keyId(key)}.json`) : null;
  const eventId = typeof firstRequest?.eventId === "string" && firstRequest.eventId.length > 0
    ? firstRequest.eventId
    : null;
  if (eventId) {
    const duplicate = findRequestLedger(root, eventId);
    if (duplicate && duplicate.W !== key) {
      return { ok: false, reason: "DUPLICATE_REQUEST_PLAN", W: duplicate.W };
    }
  }
  return withLock(root, key, () => {
    const existing = readState(root, key);
    if (existing) {
      const rollback = verifyGuards({ root, key, anchorPath });
      if (rollback) return { ok: false, reason: rollback, state: existing };
      return { ok: true, state: existing, created: false };
    }
    const anchor = anchorPath ? readJson(anchorPath) : null;
    const guard = readGuard(root, key);
    if (anchor || guard) {
      // The workspace anchor (or the independent revision record) survives a
      // deleted state root.  A missing ledger with either is deletion, not a
      // first run; never grant a fresh budget from it.
      return { ok: false, reason: "LEDGER_DELETED", anchor };
    }
    // A ledger may only be created from an observed host spawn: the caller must
    // present the request bytes it saw (role, plan path, digest, parent session).
    // A deleted ledger can then only be replaced by another real request, never
    // by an agent restart that fabricates a fresh budget.
    if (!firstRequest || typeof firstRequest.eventId !== "string" || firstRequest.eventId.length === 0) {
      return { ok: false, reason: "FIRST_REQUEST_REQUIRED" };
    }
    if (typeof firstRequest.promptSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(firstRequest.promptSha256)) {
      return { ok: false, reason: "FIRST_REQUEST_INVALID" };
    }
    // Backups are only suspicious when no valid ledger exists to continue.
    if (hasBackupHistory(root)) {
      return { ok: false, reason: "LEDGER_BACKUP_HISTORY" };
    }
    const state = {
      schema: SCHEMA,
      W: key,
      B: budget,
      U: 0,
      autoUsed: 0,
      manualUsed: 0,
      revision: 0,
      status: "ready",
      stopReason: null,
      stopRevision: null,
      roundNo: null,
      planSha256: planSha256 ?? null,
      launchKey: null,
      childReceiptId: null,
      usedOwnerEventIds: [],
      firstRequestEventId: firstRequest.eventId,
      firstRequestPromptSha256: firstRequest.promptSha256,
      firstRequestSource: firstRequest.source ?? null,
      firstRequestLimit: firstRequest.limit?.explicit ?? null,
      firstRequestLimitSource: firstRequest.limit?.source ?? "default",
      firstRequestLimitToken: firstRequest.limit?.values?.[0]?.token ?? null,
      firstRequestSessionFile: firstRequest.sessionFile ?? null,
      anchorPath,
      launchNonce: null,
      reservedAt: null,
      stoppedAt: null,
      reviewedBodySha256: null,
      reviewedSnapshotRef: null,
      manualForStop: null,
    };
    // A draft's review_round_limit is deliberately ignored; only the
    // host-verified explicit 1-5 request limit can lower B.
    void draftLimit;
    writeRevision(root, key, state);
    return { ok: true, state, created: true };
  });
}

function currentGuard(root, key, history) {
  const guard = readGuard(root, key);
  const state = history.at(-1);
  return guard?.W === key && guard.lastRevision === state.revision
    && guard.lastStateSha256 === stateSha256(state) && guard.chainSha256 === chainSha256(history)
    && !verifyGuards({ root, key, states: history });
}

export function reconcileOrphan(expected, context) {
  const { root } = context;
  const key = expected.W;
  return withLock(root, key, () => {
    const history = readAll(root, key);
    const state = history.at(-1);
    if (!state || !currentGuard(root, key, history)) return { ok: false, reason: "LEDGER_ROLLBACK" };
    if (state.status !== "reserved" || stateSha256(state) !== stateSha256(expected)) {
      return { ok: false, reason: "REVISION_MISMATCH" };
    }
    const evidence = orphanEvidence(state, context);
    if (!evidence.ok) return evidence;
    const next = {
      ...state,
      revision: state.revision + 1,
      status: "stopped",
      stopReason: "ORPHANED_LAUNCH",
      stopRevision: state.revision + 1,
      stoppedAt: new Date().toISOString(),
      orphanProof: evidence.proof,
    };
    return { ok: true, state: writeRevision(root, key, next) };
  });
}

export function reserve({
  root,
  workspaceId,
  workspaceRoot,
  planPath,
  cwd,
  planSha256,
  roundNo,
  launchKey,
  kind = "auto",
  ownerEventId,
  orphanAuth,
  allowStopped = false,
  expectedRevision,
  reviewedBodySha256,
  reviewedSnapshotRef,
  displayMap = null,
  beforeWrite,
  afterWrite,
}) {
  // `roundNo` is accepted for API compatibility; reviewer-only history is
  // authoritative and a caller cannot reintroduce a consultation-inflated round.
  void roundNo;
  const { key } = logicalKey({ workspaceId, workspaceRoot, planPath, cwd });
  if (typeof launchKey !== "string" || launchKey.length === 0) throw new Error("LAUNCH_KEY_REQUIRED");
  return withLock(root, key, () => {
    const history = readAll(root, key);
    if (history.length === 0) return { ok: false, reason: "NO_STATE" };
    const state = history[history.length - 1];
    const rollback = verifyGuards({ root, key, states: history, anchorPath: state.anchorPath ?? null });
    if (rollback) return { ok: false, reason: rollback, state };
    const budget = effectiveBudget(state);
    const usage = reviewUsage(state);
    if (Number.isInteger(expectedRevision) && state.revision !== expectedRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", state };
    }
    const existing = history.find((entry) => entry.launchKey === launchKey);
    if (existing) {
      // The same run key is a replay, not permission to launch again.  The old
      // `ok:true` made a duplicate notification look like a fresh allowance.
      return { ok: false, reason: "DUPLICATE_LAUNCH", state: existing, duplicate: true };
    }
    if (state.status === "reserved" && !state.childReceiptId) {
      return { ok: false, reason: "UNRESOLVED_LAUNCH", state };
    }
    if (state.status === "stop-unknown") {
      return { ok: false, reason: "STATE_STOPPED" };
    }
    if (state.status === "stopped" && !(kind === "manual" && allowStopped === true)) {
      return { ok: false, reason: "STATE_STOPPED" };
    }
    if (kind === "auto") {
      // A default or missing owner limit is unlimited; only an explicit 1-5
      // request (or a legacy recorded explicit limit) can exhaust the budget.
      if (budget !== null && usage.autoUsed >= budget) return { ok: false, reason: "BUDGET_EXHAUSTED" };
    } else if (kind === "manual") {
      if (!ownerEventId) return { ok: false, reason: "OWNER_EVENT_REQUIRED" };
      if (state.usedOwnerEventIds.includes(ownerEventId)) return { ok: false, reason: "OWNER_EVENT_REUSED" };
      if (state.status === "stopped" && state.stopReason === "ORPHANED_LAUNCH") {
        if (!currentGuard(root, key, history) || expectedRevision !== state.revision
          || state.stopRevision !== state.revision || !/^q_[a-f0-9]{24}$/u.test(orphanAuth?.questionId)) {
          return { ok: false, reason: "ORPHAN_AUTH_INVALID" };
        }
        const question = readJson(join(root, "resume-questions", `${orphanAuth.questionId}.json`));
        if (question?.status !== "answered" || question.W !== key || question.answerEventId !== ownerEventId
          || question.stoppedRevision !== state.revision || question.currentSha !== planSha256
          || question.remainingReason !== "ORPHANED_LAUNCH" || question.reviewedSha !== state.planSha256
          || !(Date.parse(question.createdAt) >= Date.parse(state.stoppedAt))
          || !(Date.parse(question.answeredAt) >= Date.parse(question.createdAt))) {
          return { ok: false, reason: "ORPHAN_AUTH_INVALID" };
        }
        const check = orphanEvidence(state, { ...orphanAuth, root, planPath, workspaceRoot });
        if (!check.ok || JSON.stringify(check.proof) !== JSON.stringify(state.orphanProof)) {
          return { ok: false, reason: "ORPHAN_EVIDENCE_CHANGED" };
        }
        try {
          if (readPlanBundle(planPath).sha256 !== planSha256) return { ok: false, reason: "HASH_DRIFT" };
        } catch (error) {
          if (error.code) return { ok: false, reason: "HASH_DRIFT" };
          throw error;
        }
      }
      // A ledger that ever recorded stop-scoped manual accounting is not
      // legacy.  When a rejected or inconclusive manual round leaves
      // stopRevision null, the current revision is the next stop revision:
      // each stop gets its own approval, so the next reservation must not fall
      // back to the global one-shot just because manualUsed >= 1.
      const stopScoped = history.some((entry) =>
        entry && (Number.isInteger(entry.manualForStop) || Number.isInteger(entry.stopRevision)));
      const stopRevision = Number.isInteger(state.stopRevision)
        ? state.stopRevision
        : (stopScoped ? state.revision : null);
      if (stopRevision !== null) {
        if (manualUsedForStop(history, stopRevision) >= 1) {
          return { ok: false, reason: "MANUAL_EXHAUSTED" };
        }
      } else if (state.manualUsed >= 1) {
        // Legacy ledger without any stop-scoped manual accounting keeps the old
        // global one-shot.
        return { ok: false, reason: "MANUAL_EXHAUSTED" };
      }
    } else {
      return { ok: false, reason: "INVALID_KIND" };
    }
    beforeWrite?.(state);
    const next = {
      ...state,
      revision: state.revision + 1,
      U: state.U + 1,
      // Reviewer-only accounting: reviewUsage() removed any consultation credit,
      // and this write materializes the corrected values for later readers.
      autoUsed: usage.autoUsed + (kind === "auto" ? 1 : 0),
      manualUsed: state.manualUsed + (kind === "manual" ? 1 : 0),
      status: "reserved",
      orphanRetry: state.status === "stopped" && state.stopReason === "ORPHANED_LAUNCH",
      ...(state.orphanProof ? { orphanProof: null, stopReason: null, stopRevision: null, stoppedAt: null } : {}),
      lastKind: kind,
      roundNo: usage.roundNo + 1,
      consultation: false,
      consultationLaunchKey: null,
      consultTaskId: null,
      consultClosedAt: null,
      consultEvidence: null,
      consultAutoCredits: 0,
      consultRoundCredits: 0,
      displayMap: sanitizeDisplayMap(displayMap),
      planSha256: planSha256 ?? state.planSha256,
      launchKey,
      // One fresh launch nonce per reservation: the round prompt carries it and
      // the host's task record must carry the same token to bind this launch.
      launchNonce: randomUUID(),
      childReceiptId: null,
      reservedAt: new Date().toISOString(),
      reviewedBodySha256: reviewedBodySha256 ?? state.reviewedBodySha256 ?? null,
      reviewedSnapshotRef: reviewedSnapshotRef ?? state.reviewedSnapshotRef ?? null,
      usedOwnerEventIds: kind === "manual"
        ? [...state.usedOwnerEventIds, ownerEventId]
        : state.usedOwnerEventIds,
      manualForStop: kind === "manual"
        ? (Number.isInteger(state.stopRevision) ? state.stopRevision : state.revision)
        : (state.manualForStop ?? null),
    };
    writeRevision(root, key, next);
    afterWrite?.(next);
    return { ok: true, state: next };
  });
}

/**
 * Close a reservation that trusted host evidence shows was a consultation, not
 * a review.  The append-only history is preserved: this writes one new revision
 * with the consultation marker and a single credit, and deliberately leaves
 * `childReceiptId` null so no review receipt can ever be read from it.
 */
export function closeConsultation({ root, key, launchKey, consultTaskId, expectedRevision, evidence = null }) {
  if (typeof launchKey !== "string" || launchKey.length === 0) throw new Error("LAUNCH_KEY_REQUIRED");
  if (typeof consultTaskId !== "string" || consultTaskId.length === 0) {
    throw new Error("CONSULT_TASK_REQUIRED");
  }
  return withLock(root, key, () => {
    const history = readAll(root, key);
    if (history.length === 0) return { ok: false, reason: "NO_STATE" };
    const state = history[history.length - 1];
    if (state.consultation === true && state.consultationLaunchKey === launchKey) {
      return { ok: true, state, duplicate: true };
    }
    if (Number.isInteger(expectedRevision) && state.revision !== expectedRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", state };
    }
    if (state.launchKey !== launchKey) return { ok: false, reason: "UNKNOWN_LAUNCH", state };
    if (state.status !== "reserved") return { ok: false, reason: "NO_RESERVATION", state };
    if (state.childReceiptId) return { ok: false, reason: "REVIEW_RECEIPT_PRESENT", state };
    const autoCredit = state.lastKind === "manual" ? 0 : 1;
    const roundCredit = Number.isInteger(state.roundNo) ? 1 : 0;
    const next = {
      ...state,
      revision: state.revision + 1,
      status: "consult-closed",
      consultation: true,
      consultationLaunchKey: launchKey,
      consultTaskId,
      consultClosedAt: new Date().toISOString(),
      consultEvidence: evidence,
      // No review receipt: the consultation task id is audit data only.
      childReceiptId: null,
      consultAutoCredits: (Number.isInteger(state.consultAutoCredits) ? state.consultAutoCredits : 0) + autoCredit,
      consultRoundCredits: (Number.isInteger(state.consultRoundCredits) ? state.consultRoundCredits : 0) + roundCredit,
    };
    writeRevision(root, key, next);
    return { ok: true, state: next };
  });
}

// The caller must already hold withStateLock(root, key); this lets a receipt
// compatibility check and the completion commit share one serialized section.
export function completeByKeyLocked({ root, key, launchKey, childReceiptId, expectedRevision }) {
  if (typeof launchKey !== "string" || launchKey.length === 0) throw new Error("LAUNCH_KEY_REQUIRED");
  if (typeof childReceiptId !== "string" || childReceiptId.length === 0) {
    throw new Error("CHILD_RECEIPT_REQUIRED");
  }
  const history = readAll(root, key);
  const matches = history.filter((state) => state.launchKey === launchKey);
  if (matches.length === 0) return { ok: false, reason: "UNKNOWN_LAUNCH" };
  const completed = [...matches].reverse().find((state) => state.childReceiptId);
  if (completed) {
    // The same launch can only be bound to one child.  A different child id is
    // a conflict, not an idempotent retry.
    if (completed.childReceiptId !== childReceiptId) {
      return { ok: false, reason: "CHILD_RECEIPT_CONFLICT", state: completed };
    }
    // A retry of a historical launch must not publish into a newer launch's
    // world; only the newest state may be treated as the current receipt.
    const latest = history[history.length - 1];
    if (latest.launchKey !== launchKey) {
      return { ok: false, reason: "STALE_LAUNCH", state: latest };
    }
    return { ok: true, state: completed, duplicate: true };
  }
  const state = history[history.length - 1];
  if (Number.isInteger(expectedRevision) && state.revision !== expectedRevision) {
    return { ok: false, reason: "REVISION_MISMATCH", state };
  }
  if (state.launchKey !== launchKey) {
    return { ok: false, reason: "UNKNOWN_LAUNCH", state };
  }
  if (state.status !== "reserved") return { ok: false, reason: "STATE_NOT_RESERVED", state };
  const rollback = verifyGuards({ root, key, states: history });
  if (rollback) return { ok: false, reason: rollback, state };
  const next = {
    ...state,
    revision: state.revision + 1,
    status: "completed",
    childReceiptId,
  };
  writeRevision(root, key, next);
  return { ok: true, state: next };
}

export function completeByKey(args) {
  return withLock(args.root, args.key, () => completeByKeyLocked(args));
}

export function complete({ root, workspaceId, workspaceRoot, planPath, cwd, launchKey, childReceiptId, expectedRevision }) {
  const { key } = logicalKey({ workspaceId, workspaceRoot, planPath, cwd });
  return completeByKey({ root, key, launchKey, childReceiptId, expectedRevision });
}

export function withStateLock({ root, key }, fn) {
  return withLock(root, key, fn);
}

export function markStop({ root, workspaceId, workspaceRoot, planPath, cwd, reason, expectedRevision }) {
  if (reason === "ORPHANED_LAUNCH") return { ok: false, reason: "ORPHAN_EVIDENCE_REQUIRED" };
  const { key } = logicalKey({ workspaceId, workspaceRoot, planPath, cwd });
  return withLock(root, key, () => {
    const state = readState(root, key);
    if (!state) return { ok: false, reason: "NO_STATE" };
    if (Number.isInteger(expectedRevision) && state.revision !== expectedRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", state };
    }
    const next = {
      ...state,
      revision: state.revision + 1,
      status: reason === "STOP_UNKNOWN" ? "stop-unknown" : "stopped",
      stopReason: reason,
      stopRevision: state.revision + 1,
      stoppedAt: new Date().toISOString(),
    };
    writeRevision(root, key, next);
    return { ok: true, state: next };
  });
}
