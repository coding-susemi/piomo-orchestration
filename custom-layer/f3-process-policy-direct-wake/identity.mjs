import { join, resolve, dirname, basename } from "node:path";
import { PolicyError, ownedPath, OLD_TASK, OLD_SESSION } from "./capsule.mjs";

export function sameProcess(expected, observed) {
  if (!Number.isSafeInteger(expected.pid) || expected.pid <= 0 ||
      !Number.isFinite(expected.birthTimeOriginMs) || !expected.ownerNonce) {
    throw new PolicyError("ownership", "Owned process snapshot is incomplete");
  }
  if (expected.pid !== observed.pid || expected.birthTimeOriginMs !== observed.birthTimeOriginMs ||
      expected.ownerNonce !== observed.ownerNonce) {
    throw new PolicyError("pid-reuse", "PID alone is not process ownership");
  }
  return true;
}

export async function bindIdentity(manifest, evidence) {
  if (manifest.status !== "prepared-only" || manifest.actualTaskId !== null || manifest.actualSessionId !== null) {
    throw new PolicyError("prepare-state", "Prepare is not a native observer allocation");
  }
  const { record, header, receipt, ownership, observedProcess } = evidence;
  const taskId = record.task_id;
  const sessionId = header.id;
  if (!taskId || taskId === OLD_TASK || !sessionId || sessionId === OLD_SESSION ||
      [manifest.parentSessionId, manifest.rootSessionId].includes(sessionId) ||
      taskId !== receipt.taskId || sessionId !== record.child_session_id || sessionId !== receipt.sessionId ||
      receipt.trialId !== manifest.trialId || record.trial_id !== manifest.trialId) {
    throw new PolicyError("binding", "Task, header, receipt and trial identity differ");
  }
  if (record.agent_type !== "omo-native-qa-executor" || record.execution_mode !== "process" ||
      receipt.role !== record.agent_type || receipt.model !== manifest.expectedResolvedModel) {
    throw new PolicyError("role-model", "Role, process mode or resolved model differs");
  }
  sameProcess(ownership, observedProcess);
  if (ownership.pid !== receipt.pid) throw new PolicyError("pid", "Receipt has another process");
  const stateDir = join(manifest.runRoot, "task-state", "children", taskId);
  const sessionDir = join(stateDir, "sessions", taskId);
  const terminalBase = join(sessionDir, "extensions", "terminal");
  const expected = {
    taskRecord: join(manifest.runRoot, "task-state/tasks", `${taskId}.json`),
    eventLog: join(manifest.runRoot, "task-state/logs", `${taskId}.jsonl`),
    stateDir, sessionDir, terminalBase,
    manifest: join(terminalBase, `${encodeURIComponent(sessionId)}.json`),
    lease: join(terminalBase, `${encodeURIComponent(sessionId)}.lease`),
  };
  for (const [key, path] of Object.entries(expected)) {
    if (typeof evidence.paths[key] !== "string" || resolve(evidence.paths[key]) !== resolve(path)) {
      throw new PolicyError("output-path", `Native output path differs: ${key}`);
    }
    await ownedPath(manifest.runRoot, path);
  }
  if (resolve(dirname(evidence.paths.sessionFile)) !== resolve(sessionDir) ||
      !basename(evidence.paths.sessionFile).endsWith(`_${sessionId}.jsonl`)) {
    throw new PolicyError("header-path", "Session file path does not bind the actual header");
  }
  await ownedPath(manifest.runRoot, evidence.paths.sessionFile);
  return {
    status: "bound-identity-only", taskId, sessionId, trialId: manifest.trialId,
    pid: receipt.pid, paths: { ...expected, sessionFile: evidence.paths.sessionFile },
    observedWake: false, oldF3Migration: false,
  };
}
