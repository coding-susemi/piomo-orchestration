import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, writeFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class PolicyError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "PolicyError";
    this.kind = kind;
  }
}

export const hash = (value) => createHash("sha256").update(value).digest("hex");
export const OLD_TASK = "st_01a1ca43";
export const OLD_SESSION = "01a1ca43-34a1-780e-b22a-cf8f4795e58e";

export function inside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function ownedPath(root, path) {
  if (!inside(root, path)) throw new PolicyError("path", "Path escapes its owned root");
  for (let current = resolve(path); ; current = dirname(current)) {
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || resolve(await realpath(current)) !== resolve(current)) {
        throw new PolicyError("junction", `Redirected owned path: ${current}`);
      }
    } catch (error) {
      if (!(error instanceof Error) || error.code !== "ENOENT") throw error;
    }
    if (current === resolve(root)) break;
    if (dirname(current) === current) throw new PolicyError("path", "Owned root was not reached");
  }
  return resolve(path);
}

export async function createCapsule(spec, parsed) {
  const env = spec.memberEnv ?? {};
  const runRoot = env.F3_RUN_ROOT;
  const trialId = env.F3_TRIAL_ID;
  const expectedResolvedModel = env.F3_EXPECTED_MODEL;
  if (typeof runRoot !== "string" || !isAbsolute(runRoot) ||
      typeof trialId !== "string" || !/^[0-9a-f-]{36}$/i.test(trialId) ||
      typeof expectedResolvedModel !== "string" || !/^[^,\0\s]+\/[^,\0\s]+$/.test(expectedResolvedModel)) {
    throw new PolicyError("binding", "Owned root, fresh trial and resolved model are required");
  }
  if (!spec.task_id || spec.task_id === OLD_TASK || !spec.parent_session_id || !spec.root_session_id) {
    throw new PolicyError("identity", "Fresh task and parent/root identities are required");
  }
  await ownedPath(runRoot, spec.state_dir);
  const policyDir = join(spec.state_dir, "policy");
  await ownedPath(runRoot, policyDir);
  await mkdir(policyDir, { recursive: true });
  await ownedPath(runRoot, policyDir);
  const roleText = `<omo-task-policy role="${parsed.role}">\n${parsed.instructions}\n</omo-task-policy>\n`;
  const rolePath = join(policyDir, "role.md");
  const policyPath = join(policyDir, "policy.json");
  const policy = {
    version: 1, taskId: spec.task_id, trialId, expectedRole: parsed.role,
    expectedResolvedModel, requestedModel: spec.model,
    parentSessionId: spec.parent_session_id, rootSessionId: spec.root_session_id,
    instructions: parsed.instructions,
    instructionsSha256: hash(parsed.instructions),
    allow: parsed.allow, deny: parsed.deny,
    allowSha256: hash(JSON.stringify(parsed.allow)), denySha256: hash(JSON.stringify(parsed.deny)),
    inventorySha256: hash(JSON.stringify(parsed.inventory)),
    excludedNames: parsed.excludedNames,
    owned: {
      runRoot, stateDir: spec.state_dir,
      sessionDir: join(spec.state_dir, "sessions", spec.task_id),
      challengePath: join(runRoot, "input", "CREATE.json"),
      observerDir: join(runRoot, "observer"),
    },
    rolePath, roleSha256: hash(roleText), grantedMonitorCount: 1,
  };
  await writeFile(rolePath, roleText, { flag: "wx" });
  const serialized = JSON.stringify(policy, null, 2) + "\n";
  await writeFile(policyPath, serialized, { flag: "wx" });
  if (hash(await readFile(rolePath)) !== policy.roleSha256 ||
      hash(await readFile(policyPath)) !== hash(serialized)) {
    throw new PolicyError("capsule-drift", "Private policy bytes changed");
  }
  return { policy, policyPath, policySha: hash(serialized), roleText };
}

export async function readCapsule(policyPath) {
  const raw = await readFile(policyPath);
  const policy = JSON.parse(raw.toString("utf8"));
  if (policy.version !== 1 || typeof policy.owned?.runRoot !== "string") {
    throw new PolicyError("capsule", "Unsupported policy capsule");
  }
  await ownedPath(policy.owned.runRoot, policyPath);
  await ownedPath(policy.owned.runRoot, policy.rolePath);
  const roleText = await readFile(policy.rolePath, "utf8");
  if (hash(roleText) !== policy.roleSha256 || hash(policy.instructions) !== policy.instructionsSha256 ||
      hash(JSON.stringify(policy.allow)) !== policy.allowSha256 ||
      hash(JSON.stringify(policy.deny)) !== policy.denySha256) {
    throw new PolicyError("capsule-drift", "Capsule or role bytes differ");
  }
  return { policy, policyPath, policySha: hash(raw), roleText };
}
