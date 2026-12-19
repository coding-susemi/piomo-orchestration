// allow: SIZE_OK - one receipt/evidence binder: snapshot, task record, child read and ledger must agree on the same bytes.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative, resolve } from "node:path";
import { bindReceipt, CONSULTATION_ROLE, isConsultationRole, REVIEW_ROLES, sha256Bytes } from "./receipt.mjs";
import { ConvergenceLedger } from "./convergence.mjs";
import { snapshotMembers } from "./plan-bundle.mjs";
import { leadSubmissionPath, readLeadSubmission } from "./lead-submission.mjs";
import { closeConsultation, completeByKeyLocked, readState, sanitizeDisplayMap, withStateLock } from "./state.mjs";

// A reservation is a review launch, so the transcript link and the host-record
// fallback both bind only the exact reserved reviewer role.  A consultation is
// never a review candidate even though the receipt binder admits both roles.
const RESERVED_REVIEWER_ROLE = "plan-reviewer";
const REVIEWER_ONLY_ROLES = new Set([RESERVED_REVIEWER_ROLE]);
// The host may record the task call slightly before the reservation commits;
// only the call timestamp may look back.  Record creation stays at `since`.
const LAUNCH_CALL_LOOKBACK_MS = 10 * 60 * 1000;

export const SNAPSHOT_SCHEMA = "plan-review-convergence/reviewed-snapshot/v1";
export const RECEIPT_SCHEMA = "plan-review-convergence/reviewed-receipt/v1";

function validatePersistedReceipt(document, { launchKey, snapshotRef, snapshotSha256, taskId }) {
  if (!document || typeof document !== "object") return "RECEIPT_UNREADABLE";
  if (document.schema !== RECEIPT_SCHEMA) return "RECEIPT_UNREADABLE";
  if (!document.receipt || typeof document.receipt !== "object") return "RECEIPT_UNREADABLE";
  if (document.launchKey !== launchKey
    || document.snapshotRef !== snapshotRef
    || document.snapshotSha256 !== snapshotSha256) {
    return "RECEIPT_CONFLICT";
  }
  if (document.receipt.taskId !== taskId) return "RECEIPT_CONFLICT";
  return null;
}

// A failed identity check means the record cannot close the reservation at all;
// an evidence/verdict failure by a verified child can close it as INCONCLUSIVE.
const IDENTITY_FAILURES = new Set([
  "MISSING_TASK",
  "TASK_MISMATCH",
  "CHILD_SESSION_MISSING",
  "CHILD_SESSION_MISMATCH",
  "CHILD_SESSION_IS_PARENT",
  "PARENT_SESSION_MISMATCH",
  "EXECUTION_MODE_MISSING",
  "REVIEWER_ROLE_MISMATCH",
  "TASK_NOT_TERMINAL",
  "ROUND_MISMATCH",
  "RUNTIME_MISMATCH",
  "UNSAFE_READ",
]);

function sessionHeaderId(file) {
  try {
    const header = JSON.parse(readFileSync(file, "utf8").split(/\r?\n/u, 1)[0]);
    return header?.type === "session" && typeof header.id === "string" ? header.id : null;
  } catch {
    return null;
  }
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function taskRecordPaths(agentDir, workspaceRoot = null, includePublishing = false) {
  const roots = [];
  if (typeof agentDir === "string" && agentDir.length > 0) {
    const projects = join(agentDir, "projects");
    if (existsSync(projects)) {
      for (const project of readdirSync(projects, { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        roots.push(join(projects, project.name, "senpi-task", "tasks"));
      }
    }
  }
  if (typeof workspaceRoot === "string" && workspaceRoot.length > 0) {
    roots.push(join(workspaceRoot, ".omo", "senpi-task", "tasks"));
  }
  const seen = new Set();
  const paths = [];
  for (const tasks of roots) {
    if (!existsSync(tasks)) continue;
    for (const entry of readdirSync(tasks, { withFileTypes: true })) {
      if (!entry.isFile() || !(entry.name.endsWith(".json")
        || (includePublishing && /^st_[a-z0-9]+\.json\.\d+\.[a-f0-9]{8}\.tmp$/iu.test(entry.name)))) continue;
      const full = join(tasks, entry.name);
      const key = normalizePath(resolve(full));
      if (seen.has(key)) continue;
      seen.add(key);
      paths.push(full);
    }
  }
  return paths;
}

// The producer writes one creation timestamp (`created_at`), one start
// timestamp (`started_at`) and one terminal timestamp (`terminal_at`).  Only
// `created_at` is the record-creation cutoff; no alias is accepted.
function parseCutoffMs(since) {
  if (typeof since !== "string" || since.trim().length === 0) return null;
  const value = Date.parse(since);
  return Number.isFinite(value) ? value : null;
}

// The host mints short task ids (`st_<8 hex>`) from the launch time, not from a
// global counter, so two projects can hold a record with the same id.  A bare
// id is therefore not a key across the shared agent directory; the producer
// identity (launch parent session, and the root when known) binds the record.
// A record from another project must never stand in for a missing local one.
function findTaskRecordState(agentDir, taskId, workspaceRoot = null, identity = null) {
  if (typeof taskId !== "string" || taskId.length === 0) {
    return { record: null, unreadable: false, foreign: 0, ambiguous: false };
  }
  const matches = [];
  let unreadable = false;
  for (const path of taskRecordPaths(agentDir, workspaceRoot)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      if (parsed?.task_id === taskId) matches.push(parsed);
    } catch {
      // A file named for this task that cannot be parsed makes the observation
      // incomplete; an unrelated unreadable file is not this task's evidence.
      if (String(path).includes(taskId)) unreadable = true;
    }
  }
  const parentSessionId = typeof identity?.parentSessionId === "string" && identity.parentSessionId.length > 0
    ? identity.parentSessionId
    : null;
  const rootSessionId = typeof identity?.rootSessionId === "string" && identity.rootSessionId.length > 0
    ? identity.rootSessionId
    : null;
  if (!parentSessionId) {
    // No producer identity: a repeated short id is ambiguous, so only a single
    // record may answer it.  Two records fail closed instead of picking one.
    return matches.length === 1
      ? { record: matches[0], unreadable, foreign: 0, ambiguous: false }
      : { record: null, unreadable, foreign: matches.length, ambiguous: matches.length > 1 };
  }
  const bound = matches.filter((record) => record
    && record.parent_session_id === parentSessionId
    && (!rootSessionId || !record.root_session_id || record.root_session_id === rootSessionId));
  if (bound.length === 1) {
    return { record: bound[0], unreadable, foreign: matches.length - 1, ambiguous: false };
  }
  return { record: null, unreadable, foreign: matches.length, ambiguous: bound.length > 1 };
}

export function findTaskRecord(agentDir, taskId, workspaceRoot = null, identity = null) {
  return findTaskRecordState(agentDir, taskId, workspaceRoot, identity).record;
}

function readTaskRecords(agentDir, workspaceRoot = null) {
  const records = [];
  let unreadable = 0;
  for (const path of taskRecordPaths(agentDir, workspaceRoot)) {
    try {
      const record = JSON.parse(readFileSync(path, "utf8"));
      if (record && typeof record === "object" && !Array.isArray(record)) records.push(record);
      else unreadable += 1;
    } catch {
      // Every task record is a possible nonce candidate: one unreadable file
      // makes the fallback observation incomplete, never proven absence.
      unreadable += 1;
    }
  }
  return { records, unreadable };
}

/**
 * Producer-backed observation contract shared by the direct and nonce links.
 *
 * A record is RELEVANT only when it carries the reservation's own link (the
 * launch nonce or the launched task id).  A relevant record is COMPLETE only
 * when the host-written identity is exact (role + parent), its `created_at` is
 * at or after the reservation cutoff, and it is terminal with a child session.
 *
 * A relevant record that is unreadable, missing, non-terminal, time-invalid or
 * identity-contradictory is UNRESOLVED and blocks a unique success.  A record
 * positively outside the link is AFFIRMED IRRELEVANT and may be ignored: a
 * different nonce/task id, a known consultation role carrying a reviewer nonce,
 * or an older direct task created before the reservation.  No unique record
 * wins while any unresolved relevant evidence exists.
 */
function observationOutcome({ complete, unresolved, absent }) {
  if (unresolved.length > 0) {
    const first = unresolved[0];
    return {
      ok: false,
      reason: first.reason,
      classification: first.classification,
      taskIds: first.taskIds ?? null,
    };
  }
  if (complete.length > 1) {
    return {
      ok: false,
      reason: "AMBIGUOUS_LAUNCH",
      classification: "ambiguous",
      taskIds: complete.map((record) => record.task_id),
    };
  }
  if (complete.length === 1) return { ok: true, record: complete[0] };
  return absent;
}

/**
 * The deterministic host-record fallback for a reservation that carries a
 * launch nonce.  It matches only the exact reserved role, the launch parent and
 * the creation cutoff, and the host-written spawn prompt must contain the exact
 * `PRC-LAUNCH: <nonce>` token.  Every other nonce-bearing record keeps its own
 * classification (filtered, unresolved, uncertain) instead of collapsing to
 * absence.  A missing or invalid cutoff refuses before any record is matched.
 */
export function matchLaunchNonce(records, { nonce, parentSessionId, since, reviewerRole = RESERVED_REVIEWER_ROLE } = {}) {
  if (typeof nonce !== "string" || nonce.length === 0) {
    return {
      ok: false,
      reason: "LAUNCH_LINK_MISSING",
      classification: "absent",
      observed: { recordsScanned: 0, nonceCarriers: 0, eligible: 0 },
    };
  }
  const sinceMs = parseCutoffMs(since);
  if (sinceMs === null) {
    return {
      ok: false,
      reason: "LAUNCH_CUTOFF_INVALID",
      classification: "unreadable",
      observed: { recordsScanned: 0, nonceCarriers: 0, eligible: 0 },
    };
  }
  const pattern = new RegExp(`(?:^|\\n)PRC-LAUNCH:\\s*${escapeRegExp(nonce)}(?=$|\\s)`, "u");
  const observed = {
    recordsScanned: 0,
    nonceCarriers: 0,
    wrongRole: 0,
    unverifiedRole: 0,
    wrongParent: 0,
    invalidCreatedAt: 0,
    beforeReservation: 0,
    notTerminal: 0,
    incomplete: 0,
    eligible: 0,
  };
  const complete = [];
  const unresolved = [];
  let wrongRole = 0;
  for (const record of Array.isArray(records) ? records : []) {
    observed.recordsScanned += 1;
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      observed.incomplete += 1;
      continue;
    }
    const prompt = typeof record.spawn_spec?.prompt === "string" ? record.spawn_spec.prompt : "";
    if (!pattern.test(prompt)) continue;
    observed.nonceCarriers += 1;
    const role = decodeDispatchField(record, "agent_type");
    if (role.state !== DISPATCH_VALID) {
      // Omitted or malformed role evidence on a nonce carrier is unresolved; it
      // is not a known consultation role.
      observed.unverifiedRole += 1;
      unresolved.push({ reason: "LAUNCH_ROLE_UNVERIFIED", classification: "uncertain" });
      continue;
    }
    if (role.token !== reviewerRole) {
      // A present valid token for another role is a known other role (for
      // example plan-consultant) and stays affirmed unrelated to the reviewer.
      observed.wrongRole += 1;
      wrongRole += 1;
      continue;
    }
    if (record.parent_session_id !== parentSessionId) {
      observed.wrongParent += 1;
      unresolved.push({ reason: "LAUNCH_PARENT_MISMATCH", classification: "uncertain" });
      continue;
    }
    const created = record.created_at ? Date.parse(record.created_at) : Number.NaN;
    if (!Number.isFinite(created)) {
      observed.invalidCreatedAt += 1;
      unresolved.push({ reason: "LAUNCH_TASK_TIME_INVALID", classification: "uncertain" });
      continue;
    }
    if (created < sinceMs) {
      // The nonce is generated at reservation time, so a carrier created before
      // the cutoff is contradictory evidence, not an older launch.
      observed.beforeReservation += 1;
      unresolved.push({ reason: "LAUNCH_TASK_BEFORE_RESERVATION", classification: "filtered" });
      continue;
    }
    if (record.status !== "completed"
      || typeof record.child_session_id !== "string"
      || record.child_session_id.length === 0
      || typeof record.terminal_at !== "string"
      || !Number.isFinite(Date.parse(record.terminal_at))) {
      observed.notTerminal += 1;
      unresolved.push({ reason: "LAUNCH_TASK_NOT_TERMINAL", classification: "unresolved" });
      continue;
    }
    observed.eligible += 1;
    complete.push(record);
  }
  const outcome = observationOutcome({
    complete,
    unresolved,
    absent: wrongRole > 0
      ? { reason: "LAUNCH_ROLE_MISMATCH", classification: "uncertain" }
      : { reason: "LAUNCH_LINK_MISSING", classification: "absent" },
  });
  if (outcome.ok) return { ok: true, record: outcome.record, classification: "nonce", observed };
  return { ...outcome, observed };
}

function normalizePath(value) {
  return String(value).replaceAll("\\", "/").toLowerCase();
}

/**
 * The host writes the child transcript under the project that owns the task.
 * The task id is the directory key; a filename/header match is the fallback for
 * a moved project tree.  This is the only source of a child read event.
 */
export function childSessionFiles(agentDir, taskId, childSessionId, workspaceRoot = null) {
  const roots = [];
  if (typeof agentDir === "string" && agentDir.length > 0) {
    const projects = join(agentDir, "projects");
    if (existsSync(projects)) roots.push(projects);
  }
  if (typeof workspaceRoot === "string" && workspaceRoot.length > 0) {
    const children = join(workspaceRoot, ".omo", "senpi-task", "children");
    if (existsSync(children)) roots.push(children);
  }
  if (roots.length === 0) return [];
  const paths = [];
  const seen = new Set();
  // The host nests the child transcript under projects/<project>/senpi-task/
  // children/<task>/sessions/<task>/...; a fixed depth cap silently loses real
  // sessions, so walk iteratively.  Dirent symlinks are not followed.
  const walk = (start) => {
    const stack = [start];
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(path);
          continue;
        }
        if (!entry.name.endsWith(".jsonl")) continue;
        if (taskId && !path.includes(`${taskId}`)) continue;
        if (childSessionId && !path.includes(childSessionId)) {
          let header = null;
          try { header = JSON.parse(readFileSync(path, "utf8").split(/\r?\n/u, 1)[0]); } catch { header = null; }
          if (header?.type !== "session" || header?.id !== childSessionId) continue;
        }
        const key = normalizePath(resolve(path));
        if (!seen.has(key)) {
          seen.add(key);
          paths.push(path);
        }
      }
    }
  };
  for (const root of roots) walk(root);
  return paths;
}

function canonicalReadPath(value, baseDir) {
  if (typeof value !== "string" || value.length === 0) return null;
  if (!baseDir) return normalizePath(value);
  try {
    return normalizePath(resolve(baseDir, value));
  } catch {
    return normalizePath(value);
  }
}

function messageText(entry) {
  const content = entry?.message?.content;
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.flatMap((part) => (part?.type === "text" ? [part.text] : [])).join("\n")
      : "";
}

/**
 * Producer-backed result boundary.
 *
 * Prerequisites applied before any accepting exit: a successful toolResult
 * envelope (role, toolName, string toolCallId, not isError); a known dispatch
 * shape (single relevant, batch relevant, or an uncertain call with a retained
 * single/batch/unknown shape); an attributable identity (top-level id for a
 * single result, per-item id for a batch item; the batch top-level id is never
 * used); and a source-backed result pattern (exact mode:"spawn"; denied/error
 * alone is not no-spawn; only the confirmed pre-start statuses are no-spawn).
 *
 * Legacy text is direct-only: a relevant single call with details actually
 * absent.  It is never available to a batch or an uncertain call.
 */
const PRE_START_NO_SPAWN_STATUSES = new Set(["cancelled", "invalid_arguments", "denied", "plan_error", "residency_denied"]);
const SPAWN_STATUSES = new Set(["pending", "running", "paused", "completed", "cancelled", "interrupted", "lost"]);

function positiveSpawnStatus(status) {
  return typeof status === "string" && SPAWN_STATUSES.has(status);
}

function batchItemAttribution(item, dispatch, sole) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const hasCategory = Object.prototype.hasOwnProperty.call(item, "category");
  const hasSubagent = Object.prototype.hasOwnProperty.call(item, "subagent_type");
  if (hasCategory) return false;
  if (hasSubagent) return item.subagent_type === dispatch.relevantToken;
  // A sole item with no supplied dispatch metadata is the only attributable
  // item in a one-item batch; a multi-item item must name the relevant role.
  return sole;
}

function classifyBatchResult(rawDetails, dispatch) {
  if (!rawDetails || typeof rawDetails !== "object" || Array.isArray(rawDetails)) {
    return { disposition: "unresolved", reason: "LAUNCH_RESULT_INCOMPLETE" };
  }
  if (rawDetails.mode !== "spawn") return { disposition: "unresolved", reason: "LAUNCH_RESULT_INCOMPLETE" };
  if (!Array.isArray(rawDetails.items)) return { disposition: "unresolved", reason: "LAUNCH_RESULT_INCOMPLETE" };
  if (rawDetails.items.length !== dispatch.itemCount) {
    return { disposition: "unresolved", reason: "LAUNCH_BATCH_ATTRIBUTION_UNCERTAIN" };
  }
  const matches = rawDetails.items.filter((item) => batchItemAttribution(item, dispatch, dispatch.itemCount === 1));
  if (matches.length !== 1) {
    return { disposition: "unresolved", reason: "LAUNCH_BATCH_ATTRIBUTION_UNCERTAIN" };
  }
  const item = matches[0];
  if (validTaskId(item.task_id) && positiveSpawnStatus(item.status)) {
    return { disposition: "launched", taskId: item.task_id };
  }
  return { disposition: "unresolved", reason: "LAUNCH_RESULT_INCOMPLETE" };
}

function classifyUncertainResult(rawDetails, call) {
  // An uncertain call has one safe accepting exit: a single structured,
  // exact-spawn pre-start refusal.  No legacy text and no launched candidate.
  if (call.shape !== "single") return { disposition: "unresolved", reason: "LAUNCH_DISPATCH_UNCERTAIN" };
  if (!rawDetails || typeof rawDetails !== "object" || Array.isArray(rawDetails)) {
    return { disposition: "unresolved", reason: "LAUNCH_DISPATCH_UNCERTAIN" };
  }
  if (rawDetails.mode !== "spawn") return { disposition: "unresolved", reason: "LAUNCH_DISPATCH_UNCERTAIN" };
  if (Object.prototype.hasOwnProperty.call(rawDetails, "items")) {
    return { disposition: "unresolved", reason: "LAUNCH_DISPATCH_UNCERTAIN" };
  }
  if (rawDetails.task_id === "" && PRE_START_NO_SPAWN_STATUSES.has(rawDetails.status)) {
    return { disposition: "no-spawn" };
  }
  return { disposition: "unresolved", reason: "LAUNCH_DISPATCH_UNCERTAIN" };
}

function resultEnvelopeValid(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  if (message.role !== undefined && message.role !== "toolResult") return false;
  if (message.toolName !== undefined && message.toolName !== "task") return false;
  if (typeof message.toolCallId !== "string" || message.toolCallId.length === 0) return false;
  if (Object.prototype.hasOwnProperty.call(message, "isError") && message.isError !== false) return false;
  return true;
}

function legacyTextResult(message) {
  const text = messageText({ message }).trim();
  const ids = [];
  const markerRe = /\[task_id:\s*([^\s\]]+)\s+-\s+continue with task_send\(to="([^"]+)"[^\]]*\]/gu;
  for (const match of text.matchAll(markerRe)) {
    if (match[1] === match[2]) ids.push(match[1]);
  }
  const startedRe = /^Started task\s+(.+?)\s+\(([^)]*)\)(?=[\s\S]*?Completion is automatically delivered\.)/gmu;
  for (const match of text.matchAll(startedRe)) {
    const parts = match[2].split(",").map((part) => part.trim()).filter(Boolean);
    if (parts.length === 1 && /^[a-z_]+$/u.test(parts[0])) {
      ids.push(match[1]);
    } else if (parts.length === 2 && /^[a-z_]+$/u.test(parts[1])) {
      ids.push(parts[0]);
    }
  }
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 1) return { disposition: "launched", taskId: unique[0] };
  if (unique.length > 1) return { disposition: "unresolved", reason: "LAUNCH_RESULT_AMBIGUOUS" };
  return { disposition: "unresolved", reason: "LAUNCH_RESULT_INCOMPLETE" };
}

/**
 * Apply the common boundary prerequisites, then the branch-specific pattern.
 * An errored or malformed envelope is unresolved before any inner disposition.
 */
function classifyTaskResult(message, call = null) {
  if (!resultEnvelopeValid(message)) {
    return { disposition: "unresolved", reason: "LAUNCH_RESULT_INCOMPLETE" };
  }
  const hasDetails = Object.prototype.hasOwnProperty.call(message, "details");
  const rawDetails = hasDetails ? message.details : undefined;
  if (call?.kind === "uncertain") return classifyUncertainResult(rawDetails, call);
  if (call?.dispatch?.batch) return classifyBatchResult(rawDetails, call.dispatch);
  if (rawDetails === undefined) {
    // Direct-only legacy text requires a known relevant single shape.
    if (call?.kind !== "relevant" || call?.dispatch?.batch !== false) {
      return { disposition: "unresolved", reason: "LAUNCH_RESULT_INCOMPLETE" };
    }
    return legacyTextResult(message);
  }
  if (!rawDetails || typeof rawDetails !== "object" || Array.isArray(rawDetails)) {
    return { disposition: "unresolved", reason: "LAUNCH_RESULT_INCOMPLETE" };
  }
  const details = rawDetails;
  // A single dispatch cannot accept a batch-shaped result as a single entry.
  if (Object.prototype.hasOwnProperty.call(details, "items")) {
    return { disposition: "unresolved", reason: "LAUNCH_RESULT_INCOMPLETE" };
  }
  // Exact spawn mode is the source-backed structured shape.  Mode-absent
  // structured compatibility is not claimed.
  if (details.mode !== "spawn") {
    return { disposition: "unresolved", reason: "LAUNCH_RESULT_INCOMPLETE" };
  }
  const validId = validTaskId(details.task_id);
  if (validId && positiveSpawnStatus(details.status)) {
    return { disposition: "launched", taskId: validId };
  }
  if (details.task_id === "" && PRE_START_NO_SPAWN_STATUSES.has(details.status)) {
    return { disposition: "no-spawn" };
  }
  return { disposition: "unresolved", reason: "LAUNCH_RESULT_INCOMPLETE" };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function hasPathToken(text, path) {
  if (!path) return false;
  // A complete path token, not a substring: plan.md must not match plan.md.bak,
  // and a workspace-relative suffix must not match inside a foreign absolute path.
  return new RegExp(`(?:^|[^a-z0-9_.\\/-])${escapeRegExp(path)}(?=$|[^a-z0-9_.\\/-])`, "u").test(text);
}

function mentionPlan(text, planPath, workspaceRoot) {
  if (typeof text !== "string" || text.length === 0) return false;
  const normalizedText = normalizePath(text);
  if (hasPathToken(normalizedText, normalizePath(planPath))) return true;
  if (!workspaceRoot) return false;
  const rel = normalizePath(relative(workspaceRoot, planPath));
  return Boolean(rel && !rel.startsWith("..") && !/^[a-z]:/u.test(rel) && hasPathToken(normalizedText, rel));
}

function sessionFileFor(agentDir, sessionId) {
  if (!agentDir || !sessionId) return null;
  const root = resolve(agentDir, "sessions");
  let found = null;
  // Session shards can be grouped under several host-created directories.
  // A fixed depth cap loses a real transcript, so walk iteratively.
  const stack = [root];
  while (stack.length > 0 && !found) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const path = resolve(dir, entry.name);
      if (entry.isDirectory()) { stack.push(path); continue; }
      if (!entry.name.endsWith(".jsonl")) continue;
      // The header is the identity; a filename that merely contains the id is
      // not the launch transcript.
      try {
        const header = JSON.parse(readFileSync(path, "utf8").split(/\r?\n/u, 1)[0]);
        if (header?.type === "session" && header?.id === sessionId) { found = path; break; }
      } catch {
        // A session being written is not the launch transcript yet.
      }
    }
  }
  return found;
}

const TASK_DISPATCH_TOKEN_RE = /^[A-Za-z][A-Za-z0-9._-]*$/u;
const TASK_ID_RE = /^st_[0-9a-z][0-9a-z_]*$/u;
function validTaskId(value) {
  return typeof value === "string" && TASK_ID_RE.test(value) ? value : null;
}
const DISPATCH_ABSENT = "absent";
const DISPATCH_VALID = "valid";
const DISPATCH_INVALID = "invalid";

/**
 * One explicit decode for a dispatch field, reused for the batch root and every
 * item.  The local producer emits an exact agent/category token and omits the
 * unused optional; it does not normalize an absent optional to null or "".  So:
 *   absent  = no own property (the only state that may inherit)
 *   valid   = own string exactly matching the dispatch token grammar
 *   invalid = own property with any other value (empty/whitespace string,
 *             non-string, null, malformed token)
 * No trim or truthiness coercion: a supplied invalid value never becomes absent.
 */
function decodeDispatchField(container, field) {
  if (!Object.prototype.hasOwnProperty.call(container, field)) return { state: DISPATCH_ABSENT };
  const value = container[field];
  if (typeof value === "string" && TASK_DISPATCH_TOKEN_RE.test(value)) {
    return { state: DISPATCH_VALID, token: value };
  }
  return { state: DISPATCH_INVALID, valueType: typeof value };
}

function classifyTaskItem(item, roles) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { kind: "uncertain", reason: "TASK_ITEM_INVALID" };
  }
  const role = decodeDispatchField(item, "subagent_type");
  const category = decodeDispatchField(item, "category");
  const prompt = typeof item.prompt === "string" ? item.prompt : typeof item.path === "string" ? item.path : "";
  if (role.state === DISPATCH_INVALID || category.state === DISPATCH_INVALID) {
    return { kind: "uncertain", prompt, reason: "TASK_DISPATCH_INVALID" };
  }
  if (role.state === DISPATCH_VALID && category.state === DISPATCH_VALID) {
    return { kind: "uncertain", prompt, reason: "TASK_DISPATCH_AMBIGUOUS" };
  }
  if (role.state === DISPATCH_VALID) {
    return roles.has(role.token)
      ? { kind: "relevant", prompt, reason: "TASK_ROLE_RELEVANT", role: role.token }
      : { kind: "irrelevant", prompt, reason: "TASK_ROLE_OTHER", role: role.token };
  }
  if (category.state === DISPATCH_VALID) {
    return { kind: "irrelevant", prompt, reason: "TASK_CATEGORY_ONLY" };
  }
  return { kind: "inherit", prompt };
}

/**
 * Producer-backed task-event classification.  The `task` tool supports a single
 * `subagent_type`, a single `category`, or a `tasks` batch whose items may
 * inherit the top-level dispatch.  A relevant event names one of the caller's
 * roles; a clearly irrelevant event names another specific role or a category;
 * anything incomplete (missing dispatch, a supplied invalid field, both dispatch
 * kinds, malformed token, invalid/empty batch, multiple relevant items) is
 * uncertain and must fail the strict consultation close.
 */
function classifyTaskDispatch(args, roles) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { classification: "uncertain", reason: "TASK_ARGS_INVALID" };
  }
  const topRole = decodeDispatchField(args, "subagent_type");
  const topCategory = decodeDispatchField(args, "category");
  const topPrompt = typeof args.prompt === "string" ? args.prompt : typeof args.path === "string" ? args.path : "";
  if (topRole.state === DISPATCH_INVALID || topCategory.state === DISPATCH_INVALID) {
    return { classification: "uncertain", reason: "TASK_DISPATCH_INVALID" };
  }
  if (topRole.state === DISPATCH_VALID && topCategory.state === DISPATCH_VALID) {
    return { classification: "uncertain", reason: "TASK_DISPATCH_AMBIGUOUS" };
  }
  const inheritedKind = topRole.state === DISPATCH_VALID ? "role" : topCategory.state === DISPATCH_VALID ? "category" : null;
  const inheritedToken = topRole.state === DISPATCH_VALID ? topRole.token : topCategory.state === DISPATCH_VALID ? topCategory.token : null;
  if (!Object.prototype.hasOwnProperty.call(args, "tasks")) {
    if (!inheritedKind) return { classification: "uncertain", reason: "TASK_DISPATCH_MISSING" };
    if (inheritedKind === "role") {
      return roles.has(inheritedToken)
        ? {
          classification: "relevant",
          relevant: 1,
          prompt: topPrompt,
          reason: "TASK_ROLE_RELEVANT",
          batch: false,
          itemCount: 1,
          relevantIndex: 0,
          relevantKind: "role",
          relevantToken: inheritedToken,
        }
        : { classification: "irrelevant", irrelevant: 1, prompt: topPrompt, reason: "TASK_ROLE_OTHER" };
    }
    return { classification: "irrelevant", irrelevant: 1, prompt: topPrompt, reason: "TASK_CATEGORY_ONLY" };
  }
  if (!Array.isArray(args.tasks)) return { classification: "uncertain", reason: "TASK_BATCH_INVALID" };
  if (args.tasks.length === 0) return { classification: "uncertain", reason: "TASK_BATCH_EMPTY" };
  let relevant = 0;
  let irrelevant = 0;
  let uncertain = 0;
  let relevantPrompt = "";
  let relevantIndex = -1;
  let relevantToken = null;
  for (const [index, item] of args.tasks.entries()) {
    const result = classifyTaskItem(item, roles);
    if (result.kind === "uncertain") { uncertain += 1; continue; }
    if (result.kind === "inherit") {
      if (!inheritedKind) { uncertain += 1; continue; }
      if (inheritedKind === "role" && roles.has(inheritedToken)) {
        relevant += 1;
        if (relevantIndex < 0) relevantIndex = index;
        if (relevantToken === null) relevantToken = inheritedToken;
        if (!relevantPrompt) relevantPrompt = result.prompt || topPrompt;
      } else {
        irrelevant += 1;
      }
      continue;
    }
    if (result.kind === "relevant") {
      relevant += 1;
      if (relevantIndex < 0) relevantIndex = index;
      if (relevantToken === null) relevantToken = result.role ?? null;
      if (!relevantPrompt) relevantPrompt = result.prompt || topPrompt;
      continue;
    }
    irrelevant += 1;
  }
  if (relevant > 1) {
    return { classification: "uncertain", relevant, irrelevant, uncertain: uncertain + 1, reason: "TASK_BATCH_MULTI_RELEVANT" };
  }
  if (relevant === 1) {
    return {
      classification: "relevant",
      relevant,
      irrelevant,
      uncertain,
      prompt: relevantPrompt,
      reason: "TASK_BATCH_RELEVANT",
      batch: true,
      itemCount: args.tasks.length,
      relevantIndex,
      relevantKind: "role",
      relevantToken,
    };
  }
  if (uncertain > 0) {
    return { classification: "uncertain", relevant, irrelevant, uncertain, reason: "TASK_BATCH_UNCERTAIN" };
  }
  return { classification: "irrelevant", relevant: 0, irrelevant, uncertain: 0, reason: "TASK_BATCH_IRRELEVANT" };
}

/**
 * The parent transcript records the lead's own `task` call (with the plan path it
 * asked for) and the host's result row naming the spawned task.  That pair is the
 * launch-to-task link for a background reviewer whose child prompt the host
 * rendered from another path.
 *
 * Classification (on success and failure):
 *   unique           exactly one completed matching record
 *   absent           no relevant or uncertain task event (clearly unrelated work allowed)
 *   filtered         a relevant task event did not match the plan/time window
 *   unresolved       a relevant link exists but no completed valid record
 *   ambiguous        more than one completed matching record
 *   uncertain        a recognized task event's dispatch identity is incomplete
 *   unreadable       a nonblank record could not be parsed, so the scan is incomplete
 *   session_missing  transcript missing, unreadable, or wrong parent header
 * Only `absent` is positive absence; `uncertain` and `unreadable` mean the scan
 * is incomplete and must not be read as non-participation either.
 */
export function findLaunchedReviewer({ agentDir, sessionFile = null, parentSessionId, planPath, since, workspaceRoot = null, roles = REVIEW_ROLES, sessionContents = null, launchNonce = null, reviewerRole = null }) {
  // The launch parent's own transcript is the only valid source.  A caller may
  // pass the current owner session; that is not the launch parent after a
  // cross-session handoff, so verify the header before trusting it.
  let file = sessionFile ?? null;
  if (file && sessionHeaderId(file) !== parentSessionId) file = null;
  file ??= sessionFileFor(agentDir, parentSessionId);
  if (!file) return { ok: false, reason: "LAUNCH_SESSION_MISSING", classification: "session_missing" };
  const sinceMs = parseCutoffMs(since);
  if (sinceMs === null) {
    return {
      ok: false,
      reason: "LAUNCH_CUTOFF_INVALID",
      classification: "unreadable",
      observed: { roleCalls: 0, filteredCalls: 0, matchedCalls: 0, launched: 0, uncertainCalls: 0, irrelevantCalls: 0, unreadable: 0 },
    };
  }
  let lines;
  if (typeof sessionContents === "string") {
    lines = sessionContents.split(/\r?\n/u);
  } else {
    try { lines = readFileSync(file, "utf8").split(/\r?\n/u); } catch {
      return { ok: false, reason: "LAUNCH_SESSION_MISSING", classification: "session_missing" };
    }
  }
  const effectiveRoles = reviewerRole ? new Set([reviewerRole]) : roles;
  const calls = new Map();
  const uncertainCallMap = new Map();
  const transcriptUnresolved = [];
  const launched = [];
  let roleCalls = 0;
  let filteredCalls = 0;
  let unreadableRecords = 0;
  let uncertainCalls = 0;
  let irrelevantCalls = 0;
  let noSpawnCalls = 0;
  let malformedCalls = 0;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { unreadableRecords += 1; continue; }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) { unreadableRecords += 1; continue; }
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (!message || typeof message !== "object" || Array.isArray(message)) { unreadableRecords += 1; continue; }
    if (message.role === "assistant" && !Array.isArray(message.content)) { unreadableRecords += 1; continue; }
    if (message.role === "toolResult" && typeof message.toolCallId !== "string") { unreadableRecords += 1; continue; }
    const timestamp = Date.parse(entry.timestamp ?? "");
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type !== "toolCall" || part?.name !== "task") continue;
        // Classify the producer's task event before any role filter.  A task
        // with an incomplete dispatch identity is uncertain, not irrelevant.
        if (typeof part.id !== "string" || part.id.length === 0) {
          malformedCalls += 1;
          transcriptUnresolved.push({ reason: "LAUNCH_CALL_ID_MISSING", classification: "unresolved", lineIndex: index, deferable: true });
          continue;
        }
        const shape = part.arguments && typeof part.arguments === "object" && !Array.isArray(part.arguments)
          ? Object.prototype.hasOwnProperty.call(part.arguments, "tasks") ? "batch" : "single"
          : "unknown";
        const dispatch = classifyTaskDispatch(part.arguments, effectiveRoles);
        if (dispatch.classification === "uncertain") {
          uncertainCalls += 1;
          uncertainCallMap.set(part.id, { kind: "uncertain", shape, lineIndex: index, result: "pending", reason: dispatch.reason ?? "TASK_DISPATCH_UNCERTAIN" });
          continue;
        }
        if (dispatch.classification === "irrelevant") { irrelevantCalls += 1; continue; }
        if (dispatch.classification !== "relevant") {
          uncertainCalls += 1;
          uncertainCallMap.set(part.id, { kind: "uncertain", shape, lineIndex: index, result: "pending", reason: dispatch.reason ?? "TASK_DISPATCH_UNCERTAIN" });
          continue;
        }
        roleCalls += 1;
        uncertainCalls += dispatch.uncertain ?? 0;
        if ((dispatch.uncertain ?? 0) > 0) {
          transcriptUnresolved.push({ reason: "LAUNCH_DISPATCH_UNCERTAIN", classification: "uncertain", lineIndex: index, deferable: true });
        }
        irrelevantCalls += dispatch.irrelevant ?? 0;
        const prompt = typeof dispatch.prompt === "string" ? dispatch.prompt : "";
        if (prompt.length === 0) {
          transcriptUnresolved.push({ reason: "LAUNCH_CALL_PROMPT_MISSING", classification: "unresolved", lineIndex: index, deferable: true });
          continue;
        }
        if (!mentionPlan(prompt, planPath, workspaceRoot)) {
          filteredCalls += 1;
          continue;
        }
        if (!Number.isFinite(timestamp)) {
          transcriptUnresolved.push({ reason: "LAUNCH_CALL_TIME_INVALID", classification: "uncertain", lineIndex: index, deferable: true });
          continue;
        }
        if (timestamp < sinceMs - LAUNCH_CALL_LOOKBACK_MS) {
          filteredCalls += 1;
          continue;
        }
        calls.set(part.id, { kind: "relevant", lineIndex: index, timestamp, result: "pending", dispatch });
      }
    }
    if (message.role === "toolResult" && message.toolName === "task") {
      const relevantCall = calls.get(message.toolCallId);
      const uncertainCall = uncertainCallMap.get(message.toolCallId);
      if (!relevantCall && !uncertainCall) continue;
      const result = classifyTaskResult(message, relevantCall ?? uncertainCall);
      if (relevantCall) {
        if (relevantCall.result !== "pending") continue;
        relevantCall.result = result.disposition;
        relevantCall.reason = result.reason ?? null;
        if (result.disposition === "launched") {
          launched.push({ ...relevantCall, taskId: result.taskId, resultLineIndex: index });
        } else if (result.disposition === "no-spawn") {
          noSpawnCalls += 1;
        }
        continue;
      }
      if (uncertainCall.result !== "pending") continue;
      uncertainCall.result = result.disposition;
      uncertainCall.reason = result.reason ?? null;
      if (result.disposition === "no-spawn") {
        noSpawnCalls += 1;
      }
    }
  }
  const pendingCalls = [...calls.values()].filter((call) => call.result === "pending").length;
  const incompleteCalls = [...calls.values()].filter((call) => call.result === "unresolved").length;
  const unresolvedUncertainCalls = [...uncertainCallMap.values()].filter((call) => call.result !== "no-spawn").length;
  if (unreadableRecords > 0) {
    transcriptUnresolved.push({ reason: "LAUNCH_EVIDENCE_UNREADABLE", classification: "unreadable" });
  }
  for (const call of calls.values()) {
    if (call.result === "pending") {
      transcriptUnresolved.push({ reason: "LAUNCH_RESULT_PENDING", classification: "unresolved", lineIndex: call.lineIndex, deferable: true });
    } else if (call.result === "unresolved") {
      const reason = call.reason ?? "LAUNCH_RESULT_INCOMPLETE";
      transcriptUnresolved.push({
        reason,
        classification: reason === "LAUNCH_RESULT_INCOMPLETE" ? "unresolved" : "uncertain",
        lineIndex: call.lineIndex,
        deferable: true,
      });
    }
  }
  for (const call of uncertainCallMap.values()) {
    if (call.result !== "no-spawn") {
      transcriptUnresolved.push({ reason: "LAUNCH_DISPATCH_UNCERTAIN", classification: "uncertain", lineIndex: call.lineIndex, deferable: true });
    }
  }
  if (launched.length === 0) {
    const observed = {
      roleCalls,
      filteredCalls,
      matchedCalls: calls.size,
      launched: 0,
      uncertainCalls,
      irrelevantCalls,
      noSpawnCalls,
      pendingCalls,
      incompleteCalls,
      unresolvedUncertainCalls,
      malformedCalls,
      unreadable: unreadableRecords,
    };
    const directOutcome = observationOutcome({
      complete: [],
      unresolved: transcriptUnresolved,
      absent: {
        reason: "LAUNCH_LINK_MISSING",
        classification: filteredCalls > 0 ? "filtered" : "absent",
      },
    });
    if (directOutcome.classification !== "absent") return { ...directOutcome, observed };
    // A launch nonce is the only fallback link.  A reservation without a nonce
    // has no affirmative host-record link in the pinned producer, so it stays
    // unbound instead of guessing from path/time/role proximity.
    if (typeof launchNonce === "string" && launchNonce.length > 0) {
      const taskEvidence = readTaskRecords(agentDir, workspaceRoot);
      if (taskEvidence.unreadable > 0) {
        return {
          ok: false,
          reason: "LAUNCH_EVIDENCE_UNREADABLE",
          classification: "unreadable",
          observed: { ...observed, fallbackRecords: taskEvidence.records.length, unreadableTaskRecords: taskEvidence.unreadable },
        };
      }
      const matched = matchLaunchNonce(taskEvidence.records, {
        nonce: launchNonce,
        parentSessionId,
        since,
        reviewerRole: reviewerRole ?? RESERVED_REVIEWER_ROLE,
      });
      const fallbackObserved = { ...observed, fallbackRecords: taskEvidence.records.length, recordObserved: matched.observed ?? null };
      if (matched.ok) {
        return { ok: true, record: matched.record, sessionFile: file, classification: "nonce", observed: fallbackObserved };
      }
      return {
        ok: false,
        reason: matched.reason,
        classification: matched.classification ?? "unresolved",
        taskIds: matched.taskIds ?? null,
        observed: fallbackObserved,
      };
    }
    return { ...directOutcome, observed };
  }
  launched.sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0));
  const complete = [];
  const completeResultLines = [];
  const unresolved = [...transcriptUnresolved];
  const observedRecords = [];
  const recordFailures = {
    unreadable: 0,
    missing: 0,
    foreign: 0,
    parent: 0,
    role: 0,
    notTerminal: 0,
    createdInvalid: 0,
    beforeReservation: 0,
  };
  const seen = new Set();
  for (const launch of launched) {
    if (seen.has(launch.taskId)) continue;
    seen.add(launch.taskId);
    const found = findTaskRecordState(agentDir, launch.taskId, workspaceRoot, { parentSessionId });
    if (found.unreadable) {
      recordFailures.unreadable += 1;
      observedRecords.push({ taskId: launch.taskId, status: null, reason: "RECORD_UNREADABLE" });
      unresolved.push({ reason: "LAUNCH_EVIDENCE_UNREADABLE", classification: "unreadable", lineIndex: launch.lineIndex });
      continue;
    }
    const record = found.record;
    if (!record) {
      // Same-id records from another project are not this launch's evidence.
      // They are reported, but they cannot become a parent mismatch.
      if (found.foreign > 0) {
        recordFailures.foreign += 1;
        observedRecords.push({ taskId: launch.taskId, status: null, reason: found.ambiguous ? "RECORD_AMBIGUOUS" : "RECORD_FOREIGN" });
      } else {
        recordFailures.missing += 1;
        observedRecords.push({ taskId: launch.taskId, status: null, reason: "RECORD_MISSING" });
      }
      unresolved.push({ reason: "LAUNCH_TASK_NOT_FOUND", classification: "unresolved", lineIndex: launch.lineIndex });
      continue;
    }
    observedRecords.push({
      taskId: record.task_id ?? launch.taskId,
      status: record.status ?? null,
      agentType: record.agent_type ?? null,
      parentSessionId: record.parent_session_id ?? null,
    });
    if (record.parent_session_id !== parentSessionId) {
      recordFailures.parent += 1;
      unresolved.push({ reason: "LAUNCH_PARENT_MISMATCH", classification: "uncertain", lineIndex: launch.lineIndex });
      continue;
    }
    if (!effectiveRoles.has(String(record.agent_type))) {
      recordFailures.role += 1;
      unresolved.push({ reason: "LAUNCH_ROLE_MISMATCH", classification: "uncertain", lineIndex: launch.lineIndex });
      continue;
    }
    if (record.status !== "completed" || !record.child_session_id || !record.terminal_at) {
      recordFailures.notTerminal += 1;
      unresolved.push({ reason: "LAUNCH_TASK_NOT_TERMINAL", classification: "unresolved", lineIndex: launch.lineIndex });
      continue;
    }
    const created = record.created_at ? Date.parse(record.created_at) : Number.NaN;
    if (!Number.isFinite(created)) {
      recordFailures.createdInvalid += 1;
      unresolved.push({ reason: "LAUNCH_TASK_TIME_INVALID", classification: "uncertain", lineIndex: launch.lineIndex });
      continue;
    }
    if (created < sinceMs) {
      // A direct launched task created before the reservation is an older task
      // called inside the lookback; it is affirmed irrelevant to this launch.
      recordFailures.beforeReservation += 1;
      continue;
    }
    complete.push(record);
    completeResultLines.push(launch.resultLineIndex);
  }
  const settledLine = completeResultLines.length > 0 ? Math.min(...completeResultLines) : null;
  // The host records the next task call before this gate runs, so a call after
  // an already completed launch belongs to a later round.  It cannot be evidence
  // about the reserved launch and must not turn a bound receipt into pending.
  const relevantUnresolved = settledLine === null
    ? unresolved
    : unresolved.filter((entry) => entry.deferable !== true || !Number.isInteger(entry.lineIndex) || entry.lineIndex < settledLine);
  const ignoredLaterCalls = unresolved.length - relevantUnresolved.length;
  const failureObserved = {
    roleCalls,
    filteredCalls,
    matchedCalls: calls.size,
    launched: launched.length,
    uncertainCalls,
    irrelevantCalls,
    noSpawnCalls,
    pendingCalls,
    incompleteCalls,
    unresolvedUncertainCalls,
    malformedCalls,
    unreadable: unreadableRecords,
    records: observedRecords,
    recordFailures,
    ignoredLaterCalls,
  };
  const outcome = observationOutcome({
    complete,
    unresolved: relevantUnresolved,
    absent: recordFailures.beforeReservation > 0
      ? { reason: "LAUNCH_TASK_BEFORE_RESERVATION", classification: "filtered" }
      : { reason: "LAUNCH_TASK_NOT_FOUND", classification: "unresolved" },
  });
  if (outcome.ok) {
    return {
      ok: true,
      record: outcome.record,
      sessionFile: file,
      classification: "unique",
      observed: failureObserved,
    };
  }
  return { ...outcome, observed: failureObserved };
}

/**
 * A task record alone is not proof of a host child: the child session header is
 * the host-written identity (session id, spawn task id, parent session).  A
 * workspace record without that header is not allowed to bind a receipt.
 */
export function verifyChildSessionProvenance({ agentDir, taskRecord, workspaceRoot = null }) {
  if (!taskRecord || typeof taskRecord.task_id !== "string") {
    return { ok: false, reason: "CHILD_SESSION_FILE_MISSING" };
  }
  const files = childSessionFiles(agentDir, taskRecord.task_id, taskRecord.child_session_id ?? null, workspaceRoot);
  if (files.length === 0) return { ok: false, reason: "CHILD_SESSION_FILE_MISSING" };
  for (const file of files) {
    let header;
    try {
      header = JSON.parse(readFileSync(file, "utf8").split(/\r?\n/u, 1)[0]);
    } catch {
      continue;
    }
    if (header?.type !== "session" || header?.id !== taskRecord.child_session_id) continue;
    const spawnedBy = header.spawnedBy ?? {};
    if (spawnedBy.taskId !== taskRecord.task_id) continue;
    if (spawnedBy.parentSessionId !== taskRecord.parent_session_id) continue;
    if (taskRecord.root_session_id && spawnedBy.rootSessionId && spawnedBy.rootSessionId !== taskRecord.root_session_id) continue;
    return { ok: true, file, cwd: header.cwd ?? taskRecord.cwd ?? null };
  }
  return { ok: false, reason: "CHILD_SESSION_PROVENANCE_MISMATCH" };
}

// The host appends its remaining-lines notice as a separate model-facing text
// part.  That part is host metadata, not file bytes: hashing it as content
// makes a complete multi-chunk read fail even though the reviewer read the
// whole file.  A footer-shaped line inside the content part stays file bytes.
const HOST_READ_FOOTER = /^\[(?:(?:Showing lines \d+-\d+ of (\d+)(?: \([^)]*\))?)|(?:(\d+) more lines in file))\. Use offset=(\d+) to continue\.\]$/u;

function splitReadResult(parts) {
  const texts = Array.isArray(parts) ? parts.filter((part) => part?.type === "text") : [];
  const last = texts.at(-1);
  const match = last && last.audience ? HOST_READ_FOOTER.exec(String(last.text ?? "").trim()) : null;
  if (!match) return { text: texts.map((part) => part.text ?? "").join("\n"), footer: null };
  return {
    text: texts.slice(0, -1).map((part) => part.text ?? "").join("\n"),
    footer: {
      total: match[1] ? Number(match[1]) : null,
      more: match[2] ? Number(match[2]) : null,
      nextOffset: Number(match[3]),
    },
  };
}

function countChunkLines(content) {
  const parts = content.split(/\r?\n/u);
  if (parts.at(-1) === "") parts.pop();
  return parts.length;
}

function parseReadChunk(text, offset, truncation = null, footer = null) {
  if (truncation && truncation.truncated === true) {
    // The host's own truncation metadata distinguishes a real truncation from a
    // plan that merely ends in footer-shaped text.
    const content = typeof truncation.content === "string" ? truncation.content : text;
    const outputLines = Number(truncation.outputLines);
    const totalLines = Number(truncation.totalLines);
    const lineCount = Number.isFinite(outputLines) && outputLines > 0
      ? outputLines
      : countChunkLines(content);
    const end = offset + lineCount - 1;
    return {
      content,
      end,
      total: Number.isFinite(totalLines) ? totalLines : null,
      complete: Number.isFinite(totalLines) ? end >= totalLines : false,
      footer: true,
      truncated: true,
    };
  }
  // No host truncation metadata: the result body (the separate footer part has
  // already been removed) is the exact requested bytes.  A footer-derived total
  // is the only coverage signal; the bytes still decide the hash.
  const content = text;
  const end = offset + countChunkLines(content) - 1;
  const total = footer ? (footer.total ?? footer.nextOffset - 1 + footer.more) : null;
  return {
    content,
    end,
    total: Number.isFinite(total) ? total : null,
    complete: footer ? (Number.isFinite(total) ? end >= total : false) : true,
    footer: Boolean(footer),
    truncated: false,
  };
}

const MAX_COVERING_CHAIN_STEPS = 4096;

function findCoveringReadChain(groupChunks, expectedSha, variantsFor) {
  if (!Array.isArray(groupChunks) || groupChunks.length === 0) return null;

  // Deduplicate identical chunks (same line range, completion, total, and bytes)
  // while preserving deterministic earliest-call order so repeated spot-checks
  // cannot multiply the search space.
  const ordered = [...groupChunks].sort((left, right) =>
    left.offset - right.offset
    || left.callLineIndex - right.callLineIndex
    || left.resultLineIndex - right.resultLineIndex);
  const byOffset = new Map();
  const seen = new Set();
  for (const chunk of ordered) {
    if (!Number.isInteger(chunk.offset) || chunk.offset < 1) continue;
    if (!Number.isInteger(chunk.end) || chunk.end < chunk.offset) continue;
    const dedupKey = [
      chunk.offset,
      chunk.end,
      chunk.complete ? 1 : 0,
      Number.isFinite(chunk.total) ? chunk.total : "",
      sha256Bytes(Buffer.from(chunk.content, "utf8")),
    ].join(":");
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const bucket = byOffset.get(chunk.offset) ?? [];
    bucket.push(chunk);
    byOffset.set(chunk.offset, bucket);
  }
  if (!byOffset.has(1)) return null;

  // Backward reachability over strictly contiguous (offset -> end + 1) edges
  // prunes partial spot-checks that can never terminate at a complete chunk.
  const reverse = new Map();
  const reachable = new Set();
  const queue = [];
  for (const [offset, bucket] of byOffset) {
    for (const chunk of bucket) {
      if (chunk.complete && !reachable.has(offset)) {
        reachable.add(offset);
        queue.push(offset);
      }
      const nextOffset = chunk.end + 1;
      const preds = reverse.get(nextOffset) ?? [];
      preds.push(offset);
      reverse.set(nextOffset, preds);
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const target = queue[head];
    for (const prev of reverse.get(target) ?? []) {
      if (!reachable.has(prev)) {
        reachable.add(prev);
        queue.push(prev);
      }
    }
  }
  if (!reachable.has(1)) return null;

  const matchesSnapshot = (chain) => {
    const joinedDirect = chain.map((chunk) => chunk.content).join("");
    const joinedLf = chain.map((chunk) => chunk.content).join("\n");
    const joinedCrlf = chain.map((chunk) => chunk.content).join("\r\n");
    const variants = [
      ...variantsFor(joinedDirect),
      ...variantsFor(joinedLf),
      joinedCrlf,
      `${joinedCrlf}\n`,
      `${joinedLf}\n`,
    ];
    return variants.some((text) => sha256Bytes(Buffer.from(text, "utf8")) === expectedSha);
  };

  let steps = 0;
  const chain = [];
  const search = (offset, runningTotal) => {
    const bucket = byOffset.get(offset);
    if (!bucket) return null;
    for (const chunk of bucket) {
      if (steps >= MAX_COVERING_CHAIN_STEPS) return null;
      steps += 1;
      const chunkTotal = Number.isFinite(chunk.total) ? chunk.total : null;
      if (chunkTotal !== null && runningTotal !== null && chunkTotal !== runningTotal) continue;
      const nextTotal = runningTotal ?? chunkTotal;
      chain.push(chunk);

      // The footer's "more lines" count can include the final phantom line, so
      // allow one line of slack; the joined bytes must still hash to the
      // snapshot, which is the actual proof of complete coverage.
      if (chunk.complete && (nextTotal === null || chunk.end + 1 >= nextTotal) && matchesSnapshot(chain)) {
        return [...chain];
      }

      const nextOffset = chunk.end + 1;
      if (reachable.has(nextOffset)) {
        const found = search(nextOffset, nextTotal);
        if (found) return found;
      }
      chain.pop();
    }
    return null;
  };

  return search(1, null);
}

/**
 * Recover the reviewer's own read from the child transcript.  The host returns a
 * file in line-addressed chunks and appends a "[Showing lines ...]" footer to a
 * truncated chunk; the same file can appear once as an absolute path and once as
 * a workspace-relative path.  A read is bound by content: the chunks of one
 * canonical file are joined in offset order (host chunk bodies may or may not
 * keep the trailing newline, so direct and newline joins are both tried), the
 * host's separate footer part is removed, and the bytes must hash to the
 * frozen snapshot.  The prompt's path string is not evidence.  When the host
 * leaves no usable read, the caller closes the approval as UNSUPPORTED_BY_HOST
 * instead of inventing one.
 */
export function readChildSessionRead({ agentDir, taskRecord, planPath, expectedSha, workspaceRoot = null, exactPath = false }) {
  const provenance = verifyChildSessionProvenance({ agentDir, taskRecord, workspaceRoot });
  if (!provenance.ok) return { ok: false, reason: provenance.reason };
  const baseDir = provenance.cwd ?? workspaceRoot ?? taskRecord.cwd ?? null;
  const wanted = canonicalReadPath(planPath, baseDir);
  const groups = new Map();
  const calls = new Map();
  const results = new Map();
  let lines;
  try { lines = readFileSync(provenance.file, "utf8").split(/\r?\n/u); } catch {
    return { ok: false, reason: "CHILD_SESSION_FILE_MISSING" };
  }
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== "message") continue;
    const message = entry.message ?? {};
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type !== "toolCall" || part?.name !== "read") continue;
        const key = canonicalReadPath(part.arguments?.path, baseDir);
        if (!key || (exactPath && key !== wanted)) continue;
        const rawOffset = Number(part.arguments?.offset);
        calls.set(part.id, {
          key,
          path: part.arguments.path,
          offset: Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 1,
          lineIndex: index,
          eventId: sha256Bytes(Buffer.from(line, "utf8")),
        });
      }
    }
    if (message.role === "toolResult" && calls.has(message.toolCallId) && message.toolName === "read" && message.isError !== true) {
      const parts = Array.isArray(message.content) ? message.content : [];
      const read = splitReadResult(parts);
      results.set(message.toolCallId, {
        lineIndex: index,
        eventId: sha256Bytes(Buffer.from(line, "utf8")),
        text: read.text,
        footer: read.footer,
        truncation: message.details?.truncation ?? null,
      });
    }
  }
  if (calls.size === 0) return { ok: false, reason: "CHILD_READ_EVENT_MISSING" };
  for (const [callId, call] of calls) {
    const result = results.get(callId);
    if (!result) continue;
    const parsed = parseReadChunk(result.text, call.offset, result.truncation, result.footer);
    const group = groups.get(call.key) ?? { path: call.path, chunks: [] };
    group.chunks.push({
      path: call.path,
      offset: call.offset,
      end: parsed.end,
      total: parsed.total,
      complete: parsed.complete,
      footer: parsed.footer,
      truncated: parsed.truncated === true,
      content: parsed.content,
      raw: result.text,
      callEventId: call.eventId,
      resultEventId: result.eventId,
      callLineIndex: call.lineIndex,
      resultLineIndex: result.lineIndex,
    });
    groups.set(call.key, group);
  }
  const variantsFor = (text) => (text.includes("\r\n") ? [text, text.replaceAll("\r\n", "\n")] : [text]);
  const success = (chunk, chunks) => ({
    ok: true,
    childSessionId: taskRecord.child_session_id ?? null,
    sha256: expectedSha ?? sha256Bytes(Buffer.from(chunk.content, "utf8")),
    terminalEvent: taskRecord.terminal_at ?? null,
    readEventId: chunk.callEventId,
    resultEventId: chunk.resultEventId,
    childSessionFile: provenance.file,
    readLineIndex: chunk.callLineIndex,
    resultLineIndex: chunk.resultLineIndex,
    readPath: chunk.path,
    readChunks: chunks,
  });

  // A single complete read that hashes to the snapshot is already the whole file;
  // a later partial reread must not invalidate it.
  if (expectedSha) {
    for (const group of groups.values()) {
      for (const chunk of group.chunks) {
        // Only a non-truncated raw result is file content.  A truncated result's
        // raw text includes the host's generated footer and must never be hashed
        // as bytes the reviewer read; it may only contribute through the host's
        // own content/outputLines metadata in a complete chunk chain.
        if (chunk.offset !== 1) continue;
        if (!chunk.truncated
          && variantsFor(chunk.raw).some((text) => sha256Bytes(Buffer.from(text, "utf8")) === expectedSha)) {
          return success(chunk, 1);
        }
        if (!chunk.complete) continue;
        if (variantsFor(chunk.content).some((text) => sha256Bytes(Buffer.from(text, "utf8")) === expectedSha)) {
          return success(chunk, 1);
        }
      }
    }
  }

  // Otherwise find a strictly contiguous, non-overlapping chain covering line 1
  // through EOF whose joined bytes hash to the snapshot; later spot-check
  // rereads in the same group must not invalidate a complete multi-chunk read.
  if (expectedSha) {
    for (const group of groups.values()) {
      const chain = findCoveringReadChain(group.chunks, expectedSha, variantsFor);
      if (chain) return success(chain[0], chain.length);
    }
  }

  const observed = [...groups.values()].map((group) => ({
    path: group.path,
    chunks: group.chunks.length,
    sha256: group.chunks.map((chunk) => sha256Bytes(Buffer.from(chunk.content, "utf8"))),
  }));
  return {
    ok: false,
    reason: groups.has(wanted) || observed.length > 0 ? "CHILD_READ_SHA_MISMATCH" : "CHILD_READ_EVENT_MISSING",
    observedSha256: observed.map((entry) => entry.sha256[0]),
    observed,
    childSessionId: taskRecord.child_session_id ?? null,
    readEventIds: [...groups.values()].flatMap((group) => group.chunks.map((chunk) => chunk.callEventId)),
  };
}

function readChildBundle({ members, agentDir, record, workspaceRoot, expectedReviewedSha }) {
  const evidence = [];
  for (const member of members) {
    const read = readChildSessionRead({
      agentDir, taskRecord: record, planPath: member.path, expectedSha: member.sha256, workspaceRoot, exactPath: true,
    });
    if (!read.ok) return { ok: false, reason: read.reason, member: member.path };
    evidence.push(read);
  }
  return { ...evidence[0], sha256: expectedReviewedSha, members: evidence };
}

function convergenceDir(stateRoot) {
  return join(stateRoot, "convergence");
}

export function convergenceLedgerPath(stateRoot, W) {
  return join(convergenceDir(stateRoot), `${sha256Bytes(Buffer.from(String(W), "utf8")).slice(0, 32)}.json`);
}

export function loadConvergenceLedger({ stateRoot, W }) {
  try {
    const json = JSON.parse(readFileSync(convergenceLedgerPath(stateRoot, W), "utf8"));
    const ledger = ConvergenceLedger.fromJSON(json);
    return ledger && ledger.W === W ? ledger : null;
  } catch {
    return null;
  }
}

export function saveConvergenceLedger({ stateRoot, ledger }) {
  mkdirSync(convergenceDir(stateRoot), { recursive: true });
  const file = convergenceLedgerPath(stateRoot, ledger.W);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(ledger.toJSON())}\n`, "utf8");
  renameSync(temp, file);
}

function snapshotDir(stateRoot) {
  return join(stateRoot, "snapshots");
}

function receiptDir(stateRoot) {
  return join(stateRoot, "receipts");
}

export function receiptPath(stateRoot, launchKey) {
  return join(receiptDir(stateRoot), `${sha256Bytes(Buffer.from(String(launchKey), "utf8"))}.json`);
}

/**
 * Freeze the exact plan bytes admitted at the spawn boundary.  `reviewedBodySha256`
 * is later recomputed from this file, never copied from the live plan digest.
 */
export function captureReviewedSnapshot({ stateRoot, planPath, planBytes }) {
  const bytes = planBytes ?? readFileSync(planPath);
  const sha256 = sha256Bytes(bytes);
  mkdirSync(snapshotDir(stateRoot), { recursive: true });
  const ref = `snapshots/${sha256}.md`;
  const file = join(snapshotDir(stateRoot), `${sha256}.md`);
  if (existsSync(file)) {
    if (sha256Bytes(readFileSync(file)) !== sha256) throw new Error("SNAPSHOT_DRIFT");
  } else {
    writeFileSync(file, bytes, { flag: "wx" });
  }
  const sidecar = join(snapshotDir(stateRoot), `${sha256}.json`);
  if (existsSync(sidecar)) {
    const stored = JSON.parse(readFileSync(sidecar, "utf8"));
    if (stored?.sha256 !== sha256) throw new Error("SNAPSHOT_SIDECAR_DRIFT");
  } else {
    writeFileSync(sidecar, `${JSON.stringify({
      schema: SNAPSHOT_SCHEMA,
      sha256,
      bytes: bytes.length,
      planPath,
      capturedAt: new Date().toISOString(),
    })}\n`, { flag: "wx" });
  }
  return { reviewedBodySha256: sha256, reviewedSnapshotRef: ref, bytes: bytes.length };
}

export function loadReviewedSnapshot({ stateRoot, ref }) {
  if (typeof ref !== "string" || !ref.startsWith("snapshots/") || ref.includes("..")) {
    return { ok: false, reason: "EVIDENCE_UNAVAILABLE" };
  }
  const file = resolve(stateRoot, ref);
  const root = resolve(snapshotDir(stateRoot));
  const pathToFile = relative(root, file);
  if (pathToFile.startsWith("..") || resolve(root, pathToFile) !== file) {
    return { ok: false, reason: "EVIDENCE_UNAVAILABLE" };
  }
  let bytes;
  let sidecar;
  try {
    bytes = readFileSync(file);
    sidecar = JSON.parse(readFileSync(file.replace(/\.md$/u, ".json"), "utf8"));
  } catch {
    return { ok: false, reason: "EVIDENCE_UNAVAILABLE" };
  }
  const sha256 = sha256Bytes(bytes);
  if (sidecar?.schema !== SNAPSHOT_SCHEMA || sidecar?.sha256 !== sha256 || sidecar?.bytes !== bytes.length) {
    return { ok: false, reason: "SNAPSHOT_SIDECAR_MISMATCH" };
  }
  return { ok: true, bytes, sha256, sidecar, ref, text: bytes.toString("utf8") };
}

export function launchParentSessionId(launchKey) {
  if (typeof launchKey !== "string") return null;
  const match = /^([^:]+):\d+:(?:manual:)?[0-9a-f]{64}$/u.exec(launchKey);
  if (!match || match[1] === "host") return null;
  return match[1];
}

/**
 * Turn the reserved round into a receipt bound to the host task record, the
 * child session and the frozen snapshot.  This is the only producer of a
 * review receipt; a verdict string alone never becomes one.
 */
export function resolveReviewRound({
  agentDir,
  stateRoot,
  state,
  planPath,
  currentSha,
  parentSessionId = null,
  parentSessionFile = null,
  workspaceRoot = null,
}) {
  if (!state || !state.launchKey || !state.reviewedSnapshotRef) {
    return { ok: false, reason: "NO_RESERVATION" };
  }
  if (state.status === "consult-closed" || state.consultation === true) {
    return { ok: false, reason: "CONSULT_CLOSED" };
  }
  const expectedParentSessionId = launchParentSessionId(state.launchKey)
    ?? (state.childReceiptId ? null : parentSessionId);
  let record = null;
  if (state.childReceiptId) {
    // The receipt is already bound, but its short task id can repeat in another
    // project; the reservation's own parent is the only allowed selector.
    record = findTaskRecord(agentDir, state.childReceiptId, workspaceRoot, {
      parentSessionId: expectedParentSessionId,
    });
    if (!record) return { ok: false, reason: "NO_RECEIPT" };
  } else {
    // Ordinary linkage requires a real reservation creation cutoff; a missing
    // or malformed timestamp must never disable the record window.
    if (typeof state.reservedAt !== "string" || !Number.isFinite(Date.parse(state.reservedAt))) {
      return { ok: false, reason: "LAUNCH_CUTOFF_INVALID" };
    }
    // The parent transcript's own task call/result is the launch-to-task link.
    const launched = findLaunchedReviewer({
      agentDir,
      sessionFile: parentSessionFile,
      parentSessionId: expectedParentSessionId,
      planPath,
      since: state.reservedAt,
      workspaceRoot,
      launchNonce: typeof state.launchNonce === "string" ? state.launchNonce : null,
      reviewerRole: RESERVED_REVIEWER_ROLE,
    });
    // No verified launch-to-task link means no receipt.  Guessing a completed
    // child from the prompt string or a time window can bind the wrong reviewer.
    if (!launched.ok) {
      return { ok: false, reason: launched.reason, taskIds: launched.taskIds ?? null };
    }
    record = launched.record;
  }
  // A transcript link can arrive after an orphan was stopped. Never let it
  // override a different token; orphan retries require positive nonce proof.
  const tokens = [...String(record.spawn_spec?.prompt ?? "").matchAll(/^PRC-LAUNCH:[ \t]*(\S+)/gmu)];
  if (state.launchNonce && (tokens.length || state.orphanRetry)
    && (tokens.length !== 1 || tokens[0][1] !== state.launchNonce)) {
    return { ok: false, reason: "LAUNCH_NONCE_MISMATCH" };
  }
  // A consultation reads the plan but never owns a review receipt.  Its task
  // record must never be promoted into a verdict, even though the role set
  // admits it at the host boundary.
  if (isConsultationRole(record.agent_type)) {
    return { ok: false, reason: "CONSULTATION_NOT_REVIEW", taskId: record.task_id };
  }
  const snapshot = loadReviewedSnapshot({ stateRoot, ref: state.reviewedSnapshotRef });
  if (!snapshot.ok) return { ok: false, reason: snapshot.reason, taskId: record.task_id };
  const expectedReviewedSha = state.reviewedBodySha256 ?? snapshot.sha256;
  const provenance = verifyChildSessionProvenance({ agentDir, taskRecord: record, workspaceRoot });
  if (!provenance.ok) {
    return { ok: false, reason: "NO_RECEIPT", detail: provenance.reason, taskId: record.task_id };
  }
  let members;
  try {
    members = snapshotMembers(snapshot.bytes, planPath);
  } catch (error) {
    if (error?.code !== "MALFORMED_SNAPSHOT") throw error;
    return { ok: false, reason: "SNAPSHOT_BUNDLE_INVALID", taskId: record.task_id };
  }
  const childRead = members
    ? readChildBundle({ members, agentDir, record, workspaceRoot, expectedReviewedSha })
    : readChildSessionRead({ agentDir, taskRecord: record, planPath, expectedSha: expectedReviewedSha, workspaceRoot });
  // Both bases are verified links (the parent transcript or an earlier state
  // binding); a verified read of the frozen bytes may supersede the prompt path.
  const evidenceReadsSnapshot = childRead.ok === true && childRead.sha256 === expectedReviewedSha;
  const receipt = bindReceipt({
    taskRecord: record,
    expected: {
      W: state.W,
      roundId: state.roundNo,
      launchKey: state.launchKey,
      taskId: record.task_id,
      childSessionId: record.child_session_id,
      parentSessionId: expectedParentSessionId ?? record.parent_session_id,
      reviewerRole: RESERVED_REVIEWER_ROLE,
      planPath,
      reviewedSha: expectedReviewedSha,
      currentSha,
    },
    reviewedSnapshotRef: state.reviewedSnapshotRef,
    reviewedSnapshotBytes: snapshot.bytes,
    safeRead: true,
    hostTrusted: true,
    evidenceReadsSnapshot,
    childRead: childRead.ok ? childRead : null,
    childReadFailure: childRead.ok
      ? null
      : (childRead.reason === "CHILD_READ_EVENT_MISSING" || childRead.reason === "CHILD_SESSION_FILE_MISSING"
        ? "UNSUPPORTED_BY_HOST"
        : childRead.reason),
  });
  // Close the reservation under the state lock before any derived artifact is
  // published.  A stale or competing resolver must not leave a receipt/ledger
  // round behind when the revision no longer matches.
  if (receipt.status === "INCONCLUSIVE" && IDENTITY_FAILURES.has(receipt.reason)) {
    return { ok: false, reason: "NO_RECEIPT", detail: receipt.reason, taskId: record.task_id };
  }
  if (state.childReceiptId && state.childReceiptId !== record.task_id) {
    return { ok: false, reason: "CHILD_RECEIPT_CONFLICT", state };
  }
  // The reservation's own display map is the only reverse mapping allowed.  It
  // was captured from the pre-reservation ledger that built the prompt; a
  // missing or malformed map stays absent so the structured key cannot close.
  const reservationMap = sanitizeDisplayMap(state.displayMap);
  if (reservationMap) receipt.resolvedDisplayMap = reservationMap;
  // Completion and publication share one state-lock section: a receipt conflict,
  // an unreadable receipt, or a newer launch must leave the launch untouched and
  // write no artifacts.
  return withStateLock({ root: stateRoot, key: state.W }, () => {
    const latest = readState(stateRoot, state.W);
    if (!latest || latest.launchKey !== state.launchKey) {
      return { ok: false, reason: "STALE_LAUNCH", state: latest ?? null };
    }
    if (latest.launchNonce !== state.launchNonce || latest.reservedAt !== state.reservedAt
      || latest.reviewedBodySha256 !== snapshot.sha256 || latest.reviewedSnapshotRef !== state.reviewedSnapshotRef) {
      return { ok: false, reason: "STALE_LAUNCH", state: latest };
    }
    if (latest.childReceiptId && latest.childReceiptId !== record.task_id) {
      return { ok: false, reason: "CHILD_RECEIPT_CONFLICT", state: latest };
    }
    // Only a live reservation (or an already completed one) may be closed by a
    // resolver; an owner stop is not silently completed.
    if (latest.status !== "reserved" && latest.status !== "completed") {
      return { ok: false, reason: latest.status === "stopped" ? "STOPPED" : "STATE_NOT_RESERVED", state: latest };
    }
    const receiptFile = receiptPath(stateRoot, state.launchKey);
    let persisted = null;
    if (existsSync(receiptFile)) {
      try {
        persisted = JSON.parse(readFileSync(receiptFile, "utf8"));
      } catch {
        persisted = null;
      }
      const invalid = validatePersistedReceipt(persisted, {
        launchKey: state.launchKey,
        snapshotRef: state.reviewedSnapshotRef,
        snapshotSha256: snapshot.sha256,
        taskId: record.task_id,
      });
      if (invalid) return { ok: false, reason: invalid, taskId: record.task_id, state: latest };
    }
    const completed = completeByKeyLocked({
      root: stateRoot,
      key: state.W,
      launchKey: state.launchKey,
      childReceiptId: record.task_id,
      expectedRevision: latest.revision,
    });
    if (!completed.ok) {
      return { ok: false, reason: completed.reason, state: completed.state ?? latest };
    }
    let ledger = loadConvergenceLedger({ stateRoot, W: state.W });
    if (!ledger) ledger = new ConvergenceLedger({ W: state.W, planSha256: snapshot.sha256 });
    const submission = receipt.status === "CHANGES_REQUESTED" && workspaceRoot
      ? readLeadSubmission({ workspaceRoot, receipt })
      : { ok: false, reason: "LEAD_SUBMISSION_MISSING", path: workspaceRoot ? leadSubmissionPath(workspaceRoot) : null };
    // The reviewer's structured response is the blocker-key source even before a
    // lead submission exists; the submission only controls the owner display.
    const responseFindings = Array.isArray(receipt.findings) ? receipt.findings : [];
    let round = ledger.roundForReceipt(receipt.taskId, receipt.responseSha256);
    let roundIsNew = false;
    if (!round) {
      // The bound reviewer response is the only blocker-key source.  A lead
      // submission is display evidence and must never add or replace ledger keys.
      round = ledger.recordRound({
        receipt,
        snapshot: { text: snapshot.text, sha256: snapshot.sha256 },
        findings: responseFindings,
      });
      roundIsNew = true;
    }
    receipt.responseFindings = responseFindings;
    receipt.findings = submission.ok
      ? round.findings.filter((finding) => finding.receiptRef === receipt.taskId)
      : [];
    receipt.findingsVerified = submission.ok;
    receipt.leadSubmission = submission.ok
      ? { ok: true, path: submission.path }
      : { ok: false, reason: submission.reason, path: submission.path ?? null };
    // Persist the final receipt (including the verified findings) before the
    // ledger and findings artifacts.
    if (typeof record.task_id === "string" && receipt.taskId === record.task_id) {
      mkdirSync(receiptDir(stateRoot), { recursive: true });
      const payload = {
        schema: RECEIPT_SCHEMA,
        launchKey: state.launchKey,
        snapshotRef: state.reviewedSnapshotRef,
        snapshotSha256: snapshot.sha256,
        persistedAt: new Date().toISOString(),
        receipt,
      };
      if (!persisted) {
        try {
          writeFileSync(receiptFile, `${JSON.stringify(payload)}\n`, { flag: "wx" });
          persisted = payload;
        } catch (error) {
          if (error?.code !== "EEXIST") throw error;
          let document = null;
          try {
            document = JSON.parse(readFileSync(receiptFile, "utf8"));
          } catch {
            document = null;
          }
          const invalid = validatePersistedReceipt(document, {
            launchKey: state.launchKey,
            snapshotRef: state.reviewedSnapshotRef,
            snapshotSha256: snapshot.sha256,
            taskId: record.task_id,
          });
          if (invalid) return { ok: false, reason: invalid, taskId: record.task_id, state: latest };
          persisted = document;
        }
      } else {
        // A later verified lead submission refreshes the same receipt while
        // keeping its original persistence time.
        const refreshed = { ...persisted, receipt };
        const temp = `${receiptFile}.${process.pid}.tmp`;
        writeFileSync(temp, `${JSON.stringify(refreshed)}\n`, "utf8");
        renameSync(temp, receiptFile);
        persisted = refreshed;
      }
    }
    if (roundIsNew && (receipt.verdict === "REJECT" || receipt.status === "CHANGES_REQUESTED")) {
      saveConvergenceLedger({ stateRoot, ledger });
    }
    const findingsDir = join(stateRoot, "findings");
    mkdirSync(findingsDir, { recursive: true });
    writeFileSync(join(findingsDir, `${sha256Bytes(Buffer.from(String(state.launchKey), "utf8"))}.json`), `${JSON.stringify({
      schema: "plan-review-convergence/findings/v1",
      launchKey: state.launchKey,
      taskId: receipt.taskId,
      snapshotRef: state.reviewedSnapshotRef,
      snapshotSha256: snapshot.sha256,
      findings: round.findings,
      openKeys: round.openKeys,
    })}\n`, "utf8");
    return { ok: true, receipt: persisted?.receipt ?? receipt, record, stateCompleted: true, ledger, childRead, submission };
  });
}

export function snapshotPathConflict({ stateRoot, sha256, planPath }) {
  if (!sha256 || typeof planPath !== "string" || planPath.length === 0) return null;
  const dir = join(stateRoot, "snapshots");
  const target = normalizePath(planPath);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const sidecar = JSON.parse(readFileSync(join(dir, entry.name), "utf8"));
      if (sidecar?.sha256 !== sha256) continue;
      if (typeof sidecar?.planPath !== "string" || sidecar.planPath.length === 0) continue;
      if (normalizePath(sidecar.planPath) !== target) return sidecar.planPath;
    } catch {
      // A partial sidecar is not evidence of a clone.
    }
  }
  return null;
}

export function persistedReceipt({ stateRoot, launchKey, snapshotRef = null, snapshotSha256 = null, taskId = null }) {
  if (!launchKey) return null;
  let document;
  try {
    document = JSON.parse(readFileSync(receiptPath(stateRoot, launchKey), "utf8"));
  } catch {
    return null;
  }
  // A caller that knows the current binding must validate it; the receipt file
  // alone is not proof that this launch owns it.  No bound child means no
  // receipt can be used, even if the file says APPROVED.
  if (snapshotRef !== null || snapshotSha256 !== null || taskId !== null) {
    if (taskId === null) return null;
    const invalid = validatePersistedReceipt(document, { launchKey, snapshotRef, snapshotSha256, taskId });
    if (invalid) return null;
  }
  return document?.receipt ?? null;
}

function independentRollback({ stateRoot, state }) {
  if (!state || typeof state.W !== "string") return null;
  const keyId = sha256Bytes(Buffer.from(state.W, "utf8")).slice(0, 16);
  let guard;
  try {
    guard = JSON.parse(readFileSync(join(stateRoot, "revisions", `${keyId}.json`), "utf8"));
  } catch {
    return null;
  }
  if (!guard || guard.schema !== "plan-review-convergence/revision-guard/v1") return null;
  if (!Number.isInteger(guard.lastRevision)) return null;
  if (state.revision < guard.lastRevision) return "LEDGER_ROLLBACK";
  if (state.revision === guard.lastRevision && typeof guard.lastStateSha256 === "string") {
    const latest = readState(stateRoot, state.W) ?? state;
    if (sha256Bytes(Buffer.from(JSON.stringify(latest), "utf8")) !== guard.lastStateSha256) {
      return "LEDGER_ROLLBACK";
    }
  }
  return null;
}

/**
 * Read one transcript snapshot so the strict consultation observer passes the
 * exact same bytes to both role lookups and can fail closed if the file changed.
 */
function launchTranscriptSnapshot({ agentDir, sessionFile = null, parentSessionId }) {
  let file = sessionFile ?? null;
  if (file && sessionHeaderId(file) !== parentSessionId) file = null;
  file ??= sessionFileFor(agentDir, parentSessionId);
  if (!file) return { ok: false, reason: "LAUNCH_SESSION_MISSING" };
  let contents;
  try {
    contents = readFileSync(file, "utf8");
  } catch {
    return { ok: false, reason: "LAUNCH_SESSION_MISSING" };
  }
  return { ok: true, file, contents, sha256: sha256Bytes(Buffer.from(contents, "utf8")) };
}

/**
 * Close a legacy reservation that was created before consultations were detached,
 * but only when the host launch record proves a consultation and no reviewer was
 * launched for the same reservation.
 */
export function resolveConsultationReservation({
  agentDir,
  stateRoot,
  state,
  planPath,
  parentSessionFile = null,
  workspaceRoot = null,
}) {
  if (!state || state.status !== "reserved" || state.childReceiptId) {
    return { ok: false, reason: "NO_RESERVATION" };
  }
  const parentSessionId = launchParentSessionId(state.launchKey);
  // One read, one byte snapshot: both role observations see exactly the same
  // transcript contents.  If the file cannot be read, fail closed.
  const snapshot = launchTranscriptSnapshot({ agentDir, sessionFile: parentSessionFile, parentSessionId });
  if (!snapshot.ok) {
    return { ok: false, reason: "REVIEWER_SESSION_MISSING", classification: "session_missing" };
  }
  const reviewer = findLaunchedReviewer({
    agentDir,
    sessionFile: snapshot.file,
    sessionContents: snapshot.contents,
    parentSessionId,
    planPath,
    since: state.reservedAt,
    workspaceRoot,
    roles: REVIEWER_ONLY_ROLES,
  });
  if (reviewer.ok) {
    return { ok: false, reason: "REVIEW_LAUNCH_PRESENT", classification: "reviewer_present" };
  }
  // Only positive absence may proceed.  A missing/unreadable transcript,
  // filtered or pending reviewer links, an unresolved reviewer record, an
  // unreadable nonblank record, or AMBIGUOUS_LAUNCH is not absence and must not
  // credit a consultation.
  if (reviewer.classification !== "absent"
    || (reviewer.observed?.unreadable ?? 0) > 0
    || (reviewer.observed?.uncertainCalls ?? 0) > 0) {
    return {
      ok: false,
      reason: `REVIEWER_${String(reviewer.classification ?? "UNKNOWN").toUpperCase()}`,
      classification: reviewer.classification ?? "unknown",
      observed: reviewer.observed ?? null,
    };
  }
  const consultant = findLaunchedReviewer({
    agentDir,
    sessionFile: snapshot.file,
    sessionContents: snapshot.contents,
    parentSessionId,
    planPath,
    since: state.reservedAt,
    workspaceRoot,
    roles: new Set([CONSULTATION_ROLE]),
  });
  if (!consultant.ok
    || (consultant.observed?.unreadable ?? 0) > 0
    || (consultant.observed?.uncertainCalls ?? 0) > 0) {
    return {
      ok: false,
      reason: consultant.ok ? "TRANSCRIPT_INCOMPLETE" : consultant.reason,
      classification: consultant.ok ? "unreadable" : (consultant.classification ?? "unknown"),
      observed: consultant.observed ?? null,
    };
  }
  // The strict close must rest on the same bytes it observed; a concurrent
  // append or rewrite fails closed instead of closing on a stale snapshot.
  const after = launchTranscriptSnapshot({ agentDir, sessionFile: snapshot.file, parentSessionId });
  if (!after.ok || after.sha256 !== snapshot.sha256) {
    return {
      ok: false,
      reason: "TRANSCRIPT_CHANGED",
      classification: "unreadable",
      observed: { before: snapshot.sha256, after: after.sha256 ?? null },
    };
  }
  // closeConsultation takes the state lock and re-validates revision/launchKey,
  // so it is called directly (calling it under withStateLock would re-lock).
  // The consultation task id is audit evidence, never `childReceiptId`.
  const closed = closeConsultation({
    root: stateRoot,
    key: state.W,
    launchKey: state.launchKey,
    consultTaskId: consultant.record.task_id,
    expectedRevision: state.revision,
    evidence: {
      role: consultant.record.agent_type,
      taskId: consultant.record.task_id,
      childSessionId: consultant.record.child_session_id ?? null,
      terminalAt: consultant.record.terminal_at ?? null,
      transcriptSha256: snapshot.sha256,
      transcriptBytes: Buffer.byteLength(snapshot.contents, "utf8"),
      unreadableRecords: 0,
    },
  });
  if (!closed.ok) return { ok: false, reason: closed.reason, state: closed.state ?? state };
  return {
    ok: true,
    taskId: consultant.record.task_id,
    state: closed.state,
    duplicate: closed.duplicate === true,
    classification: "consult_closed",
  };
}

export function resolveHandoff({
  agentDir,
  stateRoot,
  state,
  planPath,
  currentSha,
  parentSessionId = null,
  workspaceRoot = null,
}) {
  if (!state) return { reviewStatus: "UNVERIFIED", reason: "NO_STATE", findings: [] };
  const round = resolveReviewRound({
    agentDir,
    stateRoot,
    state,
    planPath,
    currentSha,
    parentSessionId,
    workspaceRoot,
  });
  if (!round.ok) {
    return {
      reviewStatus: "UNVERIFIED",
      reason: round.reason,
      receiptId: round.taskId ?? null,
      findings: [],
    };
  }
  const receipt = round.receipt;
  const findings = receipt.findings ?? [];
  if (receipt.status !== "APPROVED") {
    const reason = receipt.reason === "PLAN_CHANGED"
      ? "PLAN_SHA_MISMATCH"
      : receipt.reason ?? (receipt.status === "CHANGES_REQUESTED" ? "NOT_APPROVED" : "NO_APPROVAL");
    return {
      reviewStatus: "UNVERIFIED",
      reason,
      receiptId: receipt.taskId,
      receipt,
      findings,
    };
  }
  if (receipt.reviewedBodySha256 !== currentSha) {
    return {
      reviewStatus: "UNVERIFIED",
      reason: "PLAN_SHA_MISMATCH",
      receiptId: receipt.taskId,
      receipt,
      findings,
    };
  }
  if (!receipt.reviewedSnapshotRef) {
    return {
      reviewStatus: "UNVERIFIED",
      reason: "EVIDENCE_UNAVAILABLE",
      receiptId: receipt.taskId,
      receipt,
      findings,
    };
  }
  if (isConsultationRole(receipt.reviewerRole)) {
    return {
      reviewStatus: "UNVERIFIED",
      reason: "CONSULTATION_NOT_REVIEW",
      receiptId: receipt.taskId,
      receipt,
      findings,
    };
  }
  // The handoff does not run initialize(), so it must compare the independent
  // revision record itself before trusting a completed reservation.
  const rollback = independentRollback({ stateRoot, state });
  if (rollback) {
    return {
      reviewStatus: "UNVERIFIED",
      reason: rollback,
      receiptId: receipt.taskId,
      receipt,
      findings,
    };
  }
  const ledger = round.ledger ?? loadConvergenceLedger({ stateRoot, W: state.W });
  const openKeys = ledger ? ledger.openKeys() : [];
  if (openKeys.length > 0) {
    return {
      reviewStatus: "UNVERIFIED",
      reason: "OPEN_BLOCKERS",
      receiptId: receipt.taskId,
      receipt,
      findings,
      openKeys,
    };
  }
  return {
    reviewStatus: "APPROVED",
    planPath,
    planSha256: receipt.reviewedBodySha256,
    roundId: receipt.roundId,
    receiptId: receipt.taskId,
    receipt,
    findings,
  };
}

export function handoffNotice(status, planPath) {
  const fields = [
    `[PRC_HANDOFF ${status.reviewStatus}`,
    `reason=${status.reason ?? "-"}`,
    `receipt=${status.receiptId ?? "-"}`,
    `plan=${planPath}`,
  ];
  if (status.planSha256) fields.push(`planSha=${status.planSha256}`);
  if (status.roundId) fields.push(`round=${status.roundId}`);
  return `${fields.join(" ")}]`;
}
