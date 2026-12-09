import { fileURLToPath } from "node:url";
import { PolicyError, createCapsule, OLD_SESSION, OLD_TASK } from "./capsule.mjs";
export { PolicyError } from "./capsule.mjs";

export const ROLE = "omo-native-qa-executor";
export const BASE_TOOLS = Object.freeze(["read", "find", "grep", "ls", "bash", "write",
  "lsp_diagnostics", "lsp_goto_definition", "lsp_find_references", "lsp_symbols"]);
export const REQUIRED_TOOLS = Object.freeze([...BASE_TOOLS, "monitor", "kill_bash"]);
const literalName = /^[a-z][a-z0-9_]*$/;

function names(value, label) {
  if (!Array.isArray(value) || value.some((name) => typeof name !== "string" || !literalName.test(name)) ||
      new Set(value).size !== value.length) {
    throw new PolicyError("tools", `Invalid ${label} names`);
  }
  return [...value];
}

function denied(pattern, name) {
  if (/^[a-z][a-z0-9_]*\*$/.test(pattern)) return name.startsWith(pattern.slice(0, -1));
  if (literalName.test(pattern)) return name === pattern;
  throw new PolicyError("deny-pattern", "Only literal names or a named prefix wildcard are supported");
}

export function parsePolicy(spec) {
  if (spec.agentType !== ROLE) {
    if (spec.agentType === undefined &&
        ["instructions", "toolAllowlist", "toolDenylist"].some((key) => spec[key] !== undefined)) {
      throw new PolicyError("role", "Policy fields lack their role");
    }
    return undefined;
  }
  if (typeof spec.instructions !== "string" || spec.instructions.length === 0 || spec.instructions.includes("\0")) {
    throw new PolicyError("instructions", "Exact nonempty role instructions required");
  }
  const allow = names(spec.toolAllowlist, "allow");
  if (allow.length !== REQUIRED_TOOLS.length || REQUIRED_TOOLS.some((name) => !allow.includes(name))) {
    throw new PolicyError("ceiling", "QA requires its original ten tools plus monitor and kill_bash");
  }
  if (!Array.isArray(spec.toolDenylist) ||
      spec.toolDenylist.some((pattern) => typeof pattern !== "string")) {
    throw new PolicyError("deny", "Original deny semantics must be explicit");
  }
  let inventory;
  try {
    inventory = names(JSON.parse(spec.memberEnv?.F3_TOOL_INVENTORY ?? "null"), "inventory");
  } catch (error) {
    if (error instanceof SyntaxError) throw new PolicyError("inventory", "Malformed current tool inventory");
    throw error;
  }
  if (REQUIRED_TOOLS.some((name) => !inventory.includes(name))) {
    throw new PolicyError("missing-tool", "A required QA tool is absent; substitution is forbidden");
  }
  const deny = [...spec.toolDenylist];
  const excludedNames = inventory.filter((name) => deny.some((pattern) => denied(pattern, name)));
  for (const pattern of deny) denied(pattern, "read");
  if (allow.some((name) => excludedNames.includes(name))) {
    throw new PolicyError("deny-conflict", "Existing deny conflicts with a required QA tool");
  }
  return { role: ROLE, instructions: spec.instructions, allow, deny, inventory, excludedNames };
}

export async function preparePolicy(spec) {
  const parsed = parsePolicy(spec);
  if (!parsed) return spec;
  const capsule = await createCapsule(spec, parsed);
  const extension = fileURLToPath(new URL("./omo-task-policy.js", import.meta.url));
  const extensions = [...spec.extensions ?? []];
  if (!extensions.includes("builtin:terminal")) extensions.push("builtin:terminal");
  if (!extensions.includes(extension)) extensions.push(extension);
  return { ...spec, extensions, f3Policy: capsule };
}

export function policyArgs(spec, args) {
  if (!spec.f3Policy) return args;
  if (args.some((value) => ["--tools", "-t", "--exclude-tools", "-xt", "--append-system-prompt"].includes(value))) {
    throw new PolicyError("argv-conflict", "Existing policy argv cannot be shadowed");
  }
  const { policy } = spec.f3Policy;
  return [...args, "--tools", policy.allow.join(","),
    ...(policy.excludedNames.length ? ["--exclude-tools", policy.excludedNames.join(",")] : []),
    "--append-system-prompt", policy.rolePath];
}

export function policyEnvironment(spec, environment) {
  if (!spec.f3Policy) return environment;
  const child = { ...environment };
  for (const name of Object.keys(child)) if (name.startsWith("F3_")) delete child[name];
  child.F3_TASK_POLICY_PATH = spec.f3Policy.policyPath;
  return child;
}

export function validateReceipt(receipt, capsule) {
  const { policy, policySha, roleText } = capsule;
  if (!receipt || receipt.version !== 1 || receipt.taskId !== policy.taskId ||
      receipt.trialId !== policy.trialId || receipt.policySha !== policySha ||
      receipt.role !== policy.expectedRole || receipt.model !== policy.expectedResolvedModel ||
      receipt.roleText !== roleText || !receipt.systemPrompt?.includes(roleText)) {
    throw new PolicyError("receipt", "Effective role, instructions, model or digest differs");
  }
  if (receipt.sessionId === OLD_SESSION || receipt.taskId === OLD_TASK ||
      !receipt.sessionId || [policy.parentSessionId, policy.rootSessionId].includes(receipt.sessionId) ||
      receipt.sessionDir !== policy.owned.sessionDir ||
      !Number.isSafeInteger(receipt.pid) || receipt.pid <= 0) {
    throw new PolicyError("identity", "Child identity or output boundary differs");
  }
  for (const field of ["allTools", "activeTools"]) {
    if (!Array.isArray(receipt[field]) || receipt[field].length !== REQUIRED_TOOLS.length ||
        REQUIRED_TOOLS.some((name) => !receipt[field].includes(name))) {
      throw new PolicyError("effective-tools", "Effective tools differ from the exact QA ceiling");
    }
  }
  return receipt;
}

export async function verifyPolicy(client, spec) {
  if (!spec.f3Policy) return undefined;
  // The five-second policy deadline begins after native RPC session binding, not cold boot.
  const bound = await client.send({ type: "get_state" }, { deadlineMs: 30000 });
  if (!bound.success || typeof bound.data?.sessionId !== "string") {
    throw new PolicyError("binding", "Child did not complete native RPC session binding");
  }
  let timer;
  const response = await Promise.race([
    client.send({
      type: "extension_request", name: "omo.task_policy",
      data: { taskId: spec.task_id, trialId: spec.f3Policy.policy.trialId, policySha: spec.f3Policy.policySha },
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new PolicyError("receipt-timeout", "No policy receipt within 5000ms")), 5000);
    }),
  ]).finally(() => clearTimeout(timer));
  if (!response.success) throw new PolicyError("missing-handler", "Child policy RPC refused");
  const receipt = validateReceipt(response.data, spec.f3Policy);
  if (receipt.sessionId !== bound.data.sessionId) {
    throw new PolicyError("identity", "RPC state and policy receipt identify different sessions");
  }
  return receipt;
}
