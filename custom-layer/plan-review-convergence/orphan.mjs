import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { findLaunchedReviewer, launchParentSessionId, loadReviewedSnapshot, receiptPath, taskRecordPaths } from "./handoff.mjs";
import { sha256 } from "./plan-bundle.mjs";

const wait = { ok: false, reason: "UNRESOLVED_LAUNCH" };
const operator = { ok: false, reason: "OPERATOR_RECONCILE_REQUIRED" };
const invalid = { ok: false, reason: "LAUNCH_EVIDENCE_UNVERIFIED" };
const failures = new Set(["error", "cancelled", "interrupted", "lost"]);

// Retry exhaustion alone ends one rename, not the producer. Require its exact
// retained terminal write AND a dead writer. A trace deadline is not a fence.
function publicationFence(agentDir, path, record) {
  const pid = record.host_pid;
  if (!agentDir || !Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647
    || !basename(path).startsWith(`${record.task_id}.json.${pid}.`)) return operator;
  try {
    process.kill(pid, 0);
    return wait;
  } catch (error) {
    if (error.code !== "ESRCH") return wait;
  }
  const log = join(agentDir, "logs", "task-record-publish-retry.log");
  if (!existsSync(log)) return operator;
  const rows = readFileSync(log, "utf8").split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
  const matches = rows.filter(row => row.event === "publish_retry_exhausted"
    && typeof row.src === "string" && resolve(row.src) === resolve(path)
    && ["EPERM", "EBUSY", "EACCES"].includes(row.code)
    && Number.isSafeInteger(row.attempts) && row.attempts > 0
    && Date.parse(row.ts) >= Date.parse(record.terminal_at) && Date.parse(row.ts) <= Date.now());
  if (matches.length !== 1) return operator;
  return { ok: true, digest: sha256(JSON.stringify(matches[0])) };
}

function inspect(state, context) {
  const { agentDir, workspaceRoot, planPath, parentSessionFile, root } = context;
  const parentSessionId = launchParentSessionId(state.launchKey);
  const revision = state.status === "stopped" ? state.revision - 1 : state.revision;
  const manual = state.lastKind === "manual" ? "manual:" : "";
  const since = state.reservedAt;
  if (!parentSessionId || !["manual", "auto"].includes(state.lastKind)
    || state.launchKey !== `${parentSessionId}:${revision - 1}:${manual}${state.planSha256}`
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(state.launchNonce)
    || typeof since !== "string"
    || !(Date.parse(since) <= Date.now()) || state.childReceiptId !== null
    || state.reviewedSnapshotRef !== `snapshots/${state.planSha256}.md`
    || state.reviewedBodySha256 !== state.planSha256 || existsSync(receiptPath(root, state.launchKey))) return invalid;
  const snapshot = loadReviewedSnapshot({ stateRoot: root, ref: state.reviewedSnapshotRef });
  if (!snapshot.ok || snapshot.sha256 !== state.planSha256 || typeof snapshot.sidecar.planPath !== "string"
    || resolve(snapshot.sidecar.planPath) !== resolve(planPath)) return invalid;
  const direct = findLaunchedReviewer({
    agentDir, workspaceRoot, planPath, parentSessionId, sessionFile: parentSessionFile,
    since, reviewerRole: "plan-reviewer",
  });
  if (direct.ok) return wait; // Only the normal receipt resolver can close a completed task.
  const linked = direct.observed?.records ?? [];
  if (direct.classification !== "absent" && !(linked.length === 1
    && ["LAUNCH_TASK_NOT_FOUND", "LAUNCH_TASK_NOT_TERMINAL"].includes(direct.reason)
    && direct.observed.pendingCalls === 0 && direct.observed.uncertainCalls === 0
    && direct.observed.incompleteCalls === 0 && direct.observed.unreadable === 0
    && direct.observed.recordFailures.foreign === 0)) return { ok: false, reason: direct.reason };

  const candidates = [];
  const token = new RegExp(`^PRC-LAUNCH:[ \\t]*${state.launchNonce}(?=\\s|$)`, "mu");
  for (const path of taskRecordPaths(agentDir, workspaceRoot, true)) {
    const bytes = readFileSync(path);
    const record = JSON.parse(bytes.toString("utf8"));
    if (!record || typeof record !== "object" || Array.isArray(record)) return invalid;
    const prompt = record.spawn_spec?.prompt;
    if (typeof prompt !== "string" || !token.test(prompt)) {
      if (linked[0]?.taskId === record.task_id) return invalid;
      continue;
    }
    if ((prompt.match(/^PRC-LAUNCH:/gmu) ?? []).length !== 1) return invalid;
    candidates.push({ record, path, digest: sha256(bytes) });
  }
  if (candidates.length > 1) return { ok: false, reason: "AMBIGUOUS_LAUNCH" };
  if (!candidates.length) return Date.now() - Date.parse(since) < 60000 ? wait : operator;
  const [{ record, path, digest }] = candidates;
  if (record.agent_type !== "plan-reviewer" || record.parent_session_id !== parentSessionId
    || !/^st_[a-z0-9]+$/iu.test(record.task_id) || !basename(path).startsWith(`${record.task_id}.json`)
    || (linked.length && linked[0].taskId !== record.task_id)
    || typeof record.created_at !== "string" || !(Date.parse(record.created_at) >= Date.parse(since))) return invalid;
  if (!failures.has(record.status)) return wait;
  if (typeof record.terminal_at !== "string" || !(Date.parse(record.terminal_at) >= Date.parse(record.created_at))
    || !(Date.parse(record.terminal_at) <= Date.now())) return invalid;
  const proof = { taskId: record.task_id, status: record.status, digest };
  if (path.endsWith(".json")) return { ok: true, proof };
  if (Date.now() - Date.parse(since) < 60000) return wait;
  const fence = publicationFence(agentDir, path, record);
  if (!fence.ok) return fence;
  const scanPath = join(root, sha256(state.W).slice(0, 16), `missing-${revision}.json`);
  const identity = sha256(JSON.stringify([state.launchKey, state.launchNonce, since, digest, fence.digest]));
  const now = Date.now();
  if (!existsSync(scanPath)) {
    writeFileSync(scanPath, JSON.stringify({ identity, at: now }), { flag: "wx" });
    return wait;
  }
  const first = JSON.parse(readFileSync(scanPath, "utf8"));
  if (first.identity !== identity || !Number.isSafeInteger(first.at)
    || first.at < Date.parse(since) + 60000) return invalid;
  if (now - first.at < 5000) return wait;
  return { ok: true, proof: { ...proof, fence: fence.digest, firstScan: first.at } };
}

// Caller holds the plan lock. Reobserve after the fence so a concurrent
// publication cannot be mistaken for the still-missing destination.
export function orphanEvidence(state, context) {
  try {
    const result = inspect(state, context);
    if (!result.ok) return result;
    const again = inspect(state, context);
    if (!again.ok || JSON.stringify(again.proof) !== JSON.stringify(result.proof)) return invalid;
    return result;
  } catch (error) {
    if (error instanceof SyntaxError || error.code) return invalid;
    throw error;
  }
}
