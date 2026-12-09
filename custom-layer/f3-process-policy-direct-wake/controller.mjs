import { randomBytes } from "node:crypto";
import { writeFile, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { hash, ownedPath, PolicyError } from "./capsule.mjs";
import { sameProcess } from "./identity.mjs";

export async function writeChallenge(state) {
  if (!state.initialCompleted || !state.registrationReceipt || !state.policyReceipt ||
      state.binding.status !== "bound-identity-only") {
    throw new PolicyError("ordering", "Initial completion and bound native registration are required");
  }
  await ownedPath(state.runRoot, state.challengePath);
  const content = randomBytes(32).toString("hex");
  const t0 = process.hrtime.bigint();
  await writeFile(state.challengePath, content, { flag: "wx" });
  return { t0: t0.toString(), path: state.challengePath, content, sha256: hash(content),
    operation: "wx", payloadCreatedAfterInitial: true, relayCount: 0 };
}

export async function settleProcess(child, identity) {
  sameProcess(identity.owned, identity.observed);
  if (child.pid !== identity.owned.pid) throw new PolicyError("ownership", "Foreign child handle");
  if (child.exitCode === null && child.signalCode === null) child.stdin?.end();
  if (child.exitCode === null && child.signalCode === null) {
    let timer;
    await Promise.race([
      new Promise((accept) => child.once("close", accept)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new PolicyError("teardown", "Owned child did not settle within 90000ms")), 90000);
      }),
    ]).finally(() => clearTimeout(timer));
  }
  return { pid: child.pid, exitCode: child.exitCode, signal: child.signalCode,
    pidGone: child.exitCode !== null || child.signalCode !== null, parentRecovery: true, selfSettlement: false };
}

export async function inspectResidue(binding) {
  if (!binding.monitorId?.startsWith("mon_")) throw new PolicyError("monitor-id", "An actual bound monitor id is required");
  const directory = binding.paths.terminalBase;
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (!(error instanceof Error) || error.code !== "ENOENT") throw error;
    return { terminalDirectoryAbsent: true, ownedResidueCount: 0, leaseReleased: true };
  }
  const manifestName = `${encodeURIComponent(binding.sessionId)}.json`;
  const ownManifestFile = names.includes(manifestName);
  const statePath = join(directory, "state", binding.monitorId);
  let ownState = false;
  try { await lstat(statePath); ownState = true; } catch (error) {
    if (!(error instanceof Error) || error.code !== "ENOENT") throw error;
  }
  const leaseExists = names.includes(`${encodeURIComponent(binding.sessionId)}.lease`);
  return { terminalDirectoryAbsent: false, ownedResidueCount: Number(ownManifestFile) + Number(ownState) + Number(leaseExists),
    leaseReleased: !leaseExists, parentInspectionOnly: true };
}
