import { join, resolve } from "node:path";
import { PolicyError, readCapsule, ownedPath } from "./capsule.mjs";
import { validateReceipt } from "./policy.mjs";

export default async function observerPolicy(pi) {
  const policyPath = process.env.F3_TASK_POLICY_PATH;
  delete process.env.F3_TASK_POLICY_PATH;
  if (!policyPath) throw new PolicyError("policy-path", "Explicit task-private policy path required");
  const capsule = await readCapsule(policyPath);
  let context;
  // This state records native results, never a requested or predicted monitor id.
  const state = { attempts: 0, phase: "UNREGISTERED", monitorId: undefined, runtimeId: undefined, ended: undefined };
  const receipt = (ctx) => ({
    version: 1, taskId: capsule.policy.taskId, trialId: capsule.policy.trialId,
    policySha: capsule.policySha, role: capsule.policy.expectedRole,
    roleText: capsule.roleText, systemPrompt: ctx.getSystemPrompt(),
    model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
    sessionId: ctx.sessionManager.getSessionId(),
    sessionDir: ctx.sessionManager.getSessionDir(), pid: process.pid,
    allTools: pi.getAllTools().map((tool) => tool.name), activeTools: pi.getActiveTools(),
    monitor: { ...state },
  });
  pi.on("session_start", (_event, ctx) => { context = ctx; });
  pi.on("model_select", (_event, ctx) => { context = ctx; });
  pi.rpc.handle("omo.task_policy", async (data) => {
    if (!context) throw new PolicyError("context", "Session has not bound its policy context");
    const current = await readCapsule(policyPath);
    if (current.policySha !== capsule.policySha ||
        data?.taskId !== capsule.policy.taskId || data?.trialId !== capsule.policy.trialId ||
        data?.policySha !== capsule.policySha) {
      throw new PolicyError("request", "Policy request does not identify these private bytes");
    }
    return validateReceipt(receipt(context), capsule);
  });

  const stopEnded = pi.events.on("terminal_monitor_ended", (event) => {
    if (event.id !== state.runtimeId && event.id !== state.monitorId) return;
    if (event.reason === "disposed") return;
    state.phase = "ENDED";
    state.ended = { id: event.id, reason: event.reason };
  });
  pi.on("session_shutdown", () => { stopEnded(); });

  pi.on("tool_call", async (event, ctx) => {
    // A returned block is enforced; a hook exception alone is not fail-closed.
    try {
      validateReceipt(receipt(ctx), capsule);
      if (!capsule.policy.allow.includes(event.toolName)) {
        return { block: true, reason: "Tool is outside the task's exact QA ceiling" };
      }
      switch (event.toolName) {
        case "bash":
          return { block: true, reason: "Shell effects are outside this observer task scope" };
        case "monitor": {
          const input = event.input;
          const keys = ["description", "path", "event", "persistent", "timeout_ms"];
          if (state.attempts !== 0 || Object.keys(input).some((key) => !keys.includes(key)) ||
              input.path !== capsule.policy.owned.challengePath || input.event !== "create" ||
              input.persistent !== false || input.timeout_ms !== 120000) {
            return { block: true, reason: "Only one exact owned CREATE subscription is authorized" };
          }
          await ownedPath(capsule.policy.owned.runRoot, input.path);
          state.attempts += 1;
          state.phase = "REGISTERING";
          return undefined;
        }
        case "kill_bash":
          if (event.input.all === true || state.phase !== "LIVE" ||
              ![state.monitorId, state.runtimeId].includes(event.input.bash_id)) {
            return { block: true, reason: "Only a still-live own watch may be cancelled; ended/foreign/all is refused" };
          }
          return undefined;
        case "write": {
          const allowed = ["identity.json", "direct-read.json", "settlement.json"]
            .map((name) => join(capsule.policy.owned.observerDir, name));
          if (!allowed.includes(resolve(event.input.path ?? ""))) {
            return { block: true, reason: "Write escapes the observer evidence allowlist" };
          }
          if (event.input.path.endsWith("settlement.json") && state.phase !== "ENDED") {
            return { block: true, reason: "Settlement requires native termination confirmation" };
          }
          await ownedPath(capsule.policy.owned.runRoot, event.input.path);
          return undefined;
        }
        default:
          return undefined;
      }
    } catch (error) {
      return {
        block: true,
        reason: error instanceof Error ? `Task policy refused: ${error.message}` : "Task policy refused an unknown error",
      };
    }
  });
  pi.on("tool_result", (event) => {
    if (event.toolName !== "monitor" || state.phase !== "REGISTERING") return;
    const details = event.details;
    if (event.isError || typeof details?.monitor_id !== "string" || typeof details?.bash_id !== "string" ||
        !details.monitor_id.startsWith("mon_")) {
      state.phase = "FAILED";
      return;
    }
    state.monitorId = details.monitor_id;
    state.runtimeId = details.bash_id;
    state.phase = "LIVE";
  });
}
